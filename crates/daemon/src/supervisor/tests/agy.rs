//! The agy launch's admission and plan (`docs/design/a1-agy-adapter.md` D3, D10): Windows
//! refuses agy `spawn` and `resume` `agent_unsupported` before any reservation (resume's
//! target check first), a fresh agy `spawn` without a prompt is `bad_args`, and a macOS agy
//! launch gets its argv and its gate.

use chaldea_core::adapter::HostOs;
use chaldea_core::auth::TokenKind;
use chaldea_core::event::TypedEvent;
use chaldea_core::ids::{Agent, ThreadId};
use serde_json::json;

use super::support::{bound, exited, registered, reserved, started};
use super::{Rig, argv, json as body};

fn threads(
    r: &crate::store::ReadTx<'_>,
) -> Result<Vec<crate::store::ThreadRow>, crate::store::StoreError> {
    r.threads()
}

fn reservations(rig: &Rig, t: ThreadId) -> usize {
    rig.kinds(t)
        .iter()
        .filter(|k| *k == "launch_reserved")
        .count()
}

fn all_reservations(rig: &Rig) -> usize {
    rig.srv
        .store
        .read(threads)
        .iter()
        .map(|t| reservations(rig, t.thread_id))
        .sum()
}

/// An agy thread with one exited, death-confirmed, bound launch, written as events.
async fn stopped_agy(rig: &Rig, n: u128) -> ThreadId {
    let t = super::support::thread(n);
    let l = super::support::launch(n);
    let mut reg = registered(t, false);
    if let TypedEvent::ThreadRegistered(r) = &mut reg.event {
        r.agent = Agent::Agy;
        r.cwd = rig.cwd.path().to_string_lossy().into_owned();
    }
    let mut res = reserved(t, l);
    if let TypedEvent::LaunchReserved(r) = &mut res.event {
        r.agent = Agent::Agy;
    }
    rig.srv.append(vec![reg]).await;
    rig.srv
        .append(vec![
            res,
            started(t, l),
            bound(t, l, "conv-1", None),
            exited(t, l),
        ])
        .await;
    t
}

/// D10: on a Windows-mapped daemon, an agy `spawn` (with or without a prompt) and an agy
/// `resume` are 400 `agent_unsupported` with nothing reserved or spawned; resume's target
/// check still answers first.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn windows_refuses_agy() {
    let rig = Rig::with(HostOs::Windows, |_| {}).await;
    let cwd = rig.cwd.path().to_string_lossy().into_owned();
    for args in [
        json!({ "agent": "agy", "cwd": cwd, "prompt": "hi" }),
        json!({ "agent": "agy", "cwd": cwd }),
    ] {
        let r = rig.cmd("spawn", &args).await;
        assert_eq!(
            (r.status, body(&r)),
            (400, json!({ "code": "agent_unsupported" })),
            "{args}"
        );
    }
    assert!(rig.pty.spawns().is_empty());
    let t = stopped_agy(&rig, 41).await;
    let other = stopped_agy(&rig, 42).await;
    let before = all_reservations(&rig);
    let l = super::support::launch(41);
    let r = rig
        .cmd(
            "resume",
            &json!({ "thread_id": t, "expected_launch_id": l, "prompt": "hi" }),
        )
        .await;
    assert_eq!(
        (r.status, body(&r)),
        (400, json!({ "code": "agent_unsupported" }))
    );
    let r = rig
        .cmd(
            "resume",
            &json!({ "thread_id": t, "expected_launch_id": l }),
        )
        .await;
    assert_eq!(
        (r.status, body(&r)),
        (400, json!({ "code": "agent_unsupported" }))
    );
    // Target first: another thread's agent token is refused before the agent is read.
    let token = rig.srv.token(TokenKind::Agent, Some(other), None).await;
    let r = rig
        .cmd_as(
            &token,
            "resume",
            super::cid(),
            &json!({ "thread_id": t, "expected_launch_id": l }),
        )
        .await;
    assert_ne!(r.status, 400, "{}", String::from_utf8_lossy(&r.body));
    assert_eq!(all_reservations(&rig), before);
    assert!(rig.pty.spawns().is_empty());
    // A Codex spawn on the same daemon is admitted.
    rig.spawn_codex(None).await;
    rig.srv.stop().await;
}

/// D3: a fresh agy `spawn` without a prompt is `bad_args`, nothing reserved; a promptless
/// agy `resume` is admitted and manual.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn spawn_needs_a_prompt() {
    let rig = Rig::new().await;
    let cwd = rig.cwd.path().to_string_lossy().into_owned();
    let r = rig
        .cmd("spawn", &json!({ "agent": "agy", "cwd": cwd }))
        .await;
    assert_eq!((r.status, body(&r)), (400, json!({ "code": "bad_args" })));
    assert_eq!(all_reservations(&rig), 0);
    assert!(rig.pty.spawns().is_empty());
    let t = stopped_agy(&rig, 43).await;
    let l = super::support::launch(43);
    let r = rig
        .cmd(
            "resume",
            &json!({ "thread_id": t, "expected_launch_id": l }),
        )
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let l2 = serde_json::from_value(body(&r)["launch_id"].clone()).unwrap();
    assert!(rig.launch(l2).manual);
    assert_eq!(
        argv(&rig.pty.spawns()[0])[1..],
        ["--conversation", "conv-1"]
    );
    rig.srv.stop().await;
}

/// D2, D3: a macOS agy launch runs `agy -i <prompt>` with the daemon's gate, and its other
/// launch variables; a Claude launch gets no gate.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agy_plan_and_gate() {
    let rig = Rig::new().await;
    let cwd = rig.cwd.path().to_string_lossy().into_owned();
    let r = rig
        .cmd(
            "spawn",
            &json!({ "agent": "agy", "cwd": cwd, "prompt": "--version 日本語" }),
        )
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let spec = rig.pty.spawns().pop().unwrap();
    assert_eq!(argv(&spec)[1..], ["-i", "--version 日本語"]);
    let me = chaldea_pty_runtime::host::current_identity().unwrap();
    let gate = chaldea_core::launch::agy_gate(me.pid, &me.start_time);
    let of = |k: &str| -> Vec<String> {
        spec.env
            .iter()
            .filter(|(key, _)| key == k)
            .map(|(_, v)| v.to_string_lossy().into_owned())
            .collect()
    };
    assert_eq!(of("CHALDEA_AGY_GATE"), [gate]);
    assert_eq!(of("CHALDEA_THREAD_ID").len(), 1);
    rig.cmd("spawn", &json!({ "agent": "claude", "cwd": cwd }))
        .await;
    let spec = rig.pty.spawns().pop().unwrap();
    assert!(spec.env.iter().all(|(k, _)| k != "CHALDEA_AGY_GATE"));
    rig.srv.stop().await;
}

/// D3: on a database upgraded from v5 with Claude and Codex threads, an agy `spawn` is
/// reserved and started like any other, and the older threads read unchanged.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn spawn_on_an_upgraded_database() {
    use super::support::{TestStore, V6_DOWN, bound_thread, launch, thread};

    let store = tokio::task::block_in_place(|| {
        let mut store = TestStore::new();
        bound_thread(&store, thread(1), launch(1), None);
        let mut codex = registered(thread(2), false);
        if let TypedEvent::ThreadRegistered(r) = &mut codex.event {
            r.agent = Agent::Codex;
        }
        store.append(vec![codex]).unwrap();
        store.shutdown();
        rusqlite::Connection::open(store.path())
            .unwrap()
            .execute_batch(V6_DOWN)
            .unwrap();
        store.reopen();
        store
    });
    let rig = Rig::on(store, HostOs::Macos, |_| {}).await;
    let cwd = rig.cwd.path().to_string_lossy().into_owned();
    let r = rig
        .cmd(
            "spawn",
            &json!({ "agent": "agy", "cwd": cwd, "prompt": "hi" }),
        )
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    assert_eq!(body(&r)["outcome"], "started");
    let t: ThreadId = serde_json::from_value(body(&r)["thread_id"].clone()).unwrap();
    assert_eq!(rig.thread(t).agent, Agent::Agy);
    assert_eq!(reservations(&rig, t), 1);
    let agents: Vec<Agent> = rig
        .srv
        .store
        .read(threads)
        .iter()
        .map(|t| t.agent)
        .collect();
    assert_eq!(agents, [Agent::Claude, Agent::Codex, Agent::Agy]);
    rig.srv.stop().await;
}
