//! Named threads (`docs/design/r2-role-tag.md` D1 to D3; R2-C3 to R2-C6, R2-C8): the one
//! live thread per name that `reservation_job` keeps for a named spawn and a resume, the
//! refusals and what each leaves, naming by an agent, and a launch plan the name does not
//! change.

use std::collections::BTreeMap;
use std::path::Path;

use chaldea_core::adapter::HostOs;
use chaldea_core::command::ReceiptStatus;
use chaldea_core::event::TypedEvent;
use chaldea_core::ids::{CommandId, LaunchId, StreamId, ThreadId, WorkspaceId};
use chaldea_core::payload::{ThreadRegistered, ThreadRole, WorktreeState};
use chaldea_core::state::ProcessState;
use chaldea_pty_runtime::fake::{FakeScript, KillBehavior};
use serde_json::{Value, json};

use super::gitfix::GitFixture;
use super::support::event;
use super::support::http::{Reply, spawn_send};
use super::{Pause, Rig, argv, cid, json as body};
use crate::store::TokenKind;

fn what(r: &Reply) -> String {
    format!("{} {}", r.status, String::from_utf8_lossy(&r.body))
}

fn head(rig: &Rig, s: StreamId) -> u64 {
    rig.srv.store.read(move |r| Ok(r.head(s, 0)?.head_seq))
}

fn cwd(rig: &Rig) -> String {
    rig.cwd.path().to_string_lossy().into_owned()
}

fn named(rig: &Rig, name: &str) -> Value {
    json!({ "agent": "codex", "cwd": cwd(rig), "name": name })
}

fn ids(r: &Reply) -> (ThreadId, LaunchId) {
    let v = body(r);
    (
        serde_json::from_value(v["thread_id"].clone()).unwrap(),
        serde_json::from_value(v["launch_id"].clone()).unwrap(),
    )
}

/// A named Codex spawn as the owner that starts: its ids.
async fn spawn_named(rig: &Rig, name: &str) -> (ThreadId, LaunchId) {
    let r = rig.cmd("spawn", &named(rig, name)).await;
    assert_eq!(r.status, 200, "{}", what(&r));
    ids(&r)
}

/// Binds `t`'s launch `l` to a session and stops it, its death confirmed.
async fn bound_and_stopped(rig: &Rig, t: ThreadId, l: LaunchId) {
    rig.bind(t, l, &format!("session-{l}")).await;
    stop(rig, t).await;
}

async fn stop(rig: &Rig, t: ThreadId) {
    let r = rig.cmd("stop", &json!({ "thread_id": t })).await;
    assert_eq!(r.status, 200, "{}", what(&r));
    assert_eq!(body(&r)["death_confirmed"], json!(true), "{}", what(&r));
}

fn resume_args(rig: &Rig, t: ThreadId) -> Value {
    json!({ "thread_id": t, "expected_launch_id": rig.thread(t).current_launch_id.unwrap() })
}

/// The `thread_registered` events of the host stream.
fn registrations(rig: &Rig) -> usize {
    rig.srv.store.read(|r| {
        Ok(r.events_after(StreamId::Host, 0, 10_000)?
            .events
            .into_iter()
            .filter(|e| e.kind.as_str() == "thread_registered")
            .count())
    })
}

/// `GET /api/threads`' `live_named` for the owner.
async fn live_named(rig: &Rig) -> Vec<ThreadId> {
    let r = rig
        .srv
        .send(&rig.srv.req("GET", "/api/threads").bearer(&rig.owner))
        .await;
    assert_eq!(r.status, 200, "{}", what(&r));
    serde_json::from_value(body(&r)["live_named"].clone()).unwrap()
}

/// A late refusal: 409 `name_active` without `retry_after`, its receipt completed with it.
fn late_refusal(rig: &Rig, r: &Reply, id: CommandId) {
    assert_eq!(
        r.outcome(),
        (409, Some("name_active".to_owned())),
        "{}",
        what(r)
    );
    assert_eq!(body(r).get("retry_after"), None);
    match rig.srv.receipt(id).map(|r| r.status) {
        Some(ReceiptStatus::Completed(c)) => assert_eq!(c.http_status, 409),
        other => panic!("the loser's receipt: {other:?}"),
    }
}

/// Two named spawns held at `BeforeReserve`, past their intents; the first reserved, then
/// the second released: its reply and `command_id`, and the first's reply.
async fn race(rig: &Rig, args: &Value) -> ((Reply, CommandId), Reply) {
    let send = |id: CommandId| {
        spawn_send(
            &rig.srv,
            &rig.srv.command("spawn", &rig.owner, id, &args.to_string()),
        )
    };
    let a_held = rig.pauses.arm(Pause::BeforeReserve);
    let a = send(cid());
    a_held.wait();
    let b_held = rig.pauses.arm(Pause::BeforeReserve);
    let b_id = cid();
    let b = send(b_id);
    b_held.wait();
    a_held.go();
    let a = a.await.unwrap();
    assert_eq!(a.status, 200, "{}", what(&a));
    // The first's reservation is in the store before the second goes on.
    let (t, _) = ids(&a);
    assert!(rig.srv.store.read(move |r| r.thread(t)).is_some());
    b_held.go();
    ((b.await.unwrap(), b_id), a)
}

/// R2-C3 `named_spawn_concurrent`: two named spawns past the intent check register one
/// thread; the second's reservation is refused 409 `name_active` with its receipt completed,
/// and the daemon keeps serving.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_spawn_concurrent() {
    let rig = Rig::new().await;
    let ((b, b_id), _) = race(&rig, &named(&rig, "c")).await;
    late_refusal(&rig, &b, b_id);
    assert_eq!(registrations(&rig), 1);
    assert_eq!(rig.pty.spawns().len(), 1);
    // Still serving: another name starts.
    spawn_named(&rig, "d").await;
    rig.srv.stop().await;
}

/// R2-C3 `named_spawn_concurrent` with `--worktree` in a real repository: the loser's
/// worktree record turns `uncertain` and its checkout stays; no second thread or launch.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_spawn_concurrent_worktree() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let tune = fx.tune();
    let base = fx.root().join("wt");
    let rig = Rig::with(HostOs::Macos, move |c| {
        tune(c);
        c.worktree_base = Some(base);
    })
    .await;
    let args = json!({
        "agent": "codex", "cwd": repo.to_string_lossy(), "worktree": {}, "name": "w",
    });
    let ((b, b_id), a) = race(&rig, &args).await;
    late_refusal(&rig, &b, b_id);
    assert_eq!(registrations(&rig), 1);
    assert_eq!(rig.pty.spawns().len(), 1);
    let winner: String =
        serde_json::from_value(body(&a)["worktree"]["worktree_id"].clone()).unwrap();
    let records = rig.srv.store.read(|r| {
        Ok(r.worktrees()?
            .into_iter()
            .map(|w| w.record)
            .collect::<Vec<_>>())
    });
    assert_eq!(records.len(), 2, "{records:?}");
    let loser = records.iter().find(|w| w.worktree_id.0 != winner).unwrap();
    assert_eq!(loser.state, WorktreeState::Uncertain, "{loser:?}");
    assert_eq!(loser.owner_thread_id, None);
    assert!(
        Path::new(&loser.path).is_dir(),
        "the loser's checkout stays"
    );
    rig.srv.stop().await;
}

/// R2-C4 `named_resume_one_live`: `X` then `Y` named alike. While `Y` runs, resuming `X` is
/// 409 `name_active` with nothing appended to `X`; once `Y` exited with its death confirmed,
/// `X` resumes and is the name's live thread.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_resume_one_live() {
    let rig = Rig::new().await;
    let (x, xl) = spawn_named(&rig, "n").await;
    bound_and_stopped(&rig, x, xl).await;
    let (y, _) = spawn_named(&rig, "n").await;
    let before = head(&rig, StreamId::Thread(x));
    let r = rig.cmd("resume", &resume_args(&rig, x)).await;
    assert_eq!(
        r.outcome(),
        (409, Some("name_active".to_owned())),
        "{}",
        what(&r)
    );
    assert_eq!(body(&r).get("retry_after"), None);
    assert_eq!(head(&rig, StreamId::Thread(x)), before, "appended to X");
    assert_eq!(live_named(&rig).await, vec![y]);
    stop(&rig, y).await;
    let r = rig.cmd("resume", &resume_args(&rig, x)).await;
    assert_eq!(r.status, 200, "{}", what(&r));
    assert_eq!(live_named(&rig).await, vec![x]);
    rig.srv.stop().await;
}

/// R2-C4 `named_spawn_resume_race`: with a named `X` exited and confirmed, a resume of `X` and
/// a named spawn of its name, both held at `BeforeReserve` and released in each order, reserve
/// exactly one launch; the other is 409 `name_active`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_spawn_resume_race() {
    let rig = Rig::new().await;
    let (x, xl) = spawn_named(&rig, "r").await;
    bound_and_stopped(&rig, x, xl).await;
    for resume_first in [true, false] {
        let spawns = rig.pty.spawns().len();
        let registered = registrations(&rig);
        let resume = rig.srv.command(
            "resume",
            &rig.owner,
            cid(),
            &resume_args(&rig, x).to_string(),
        );
        let spawn = rig
            .srv
            .command("spawn", &rig.owner, cid(), &named(&rig, "r").to_string());
        let first_held = rig.pauses.arm(Pause::BeforeReserve);
        let first = spawn_send(&rig.srv, if resume_first { &resume } else { &spawn });
        first_held.wait();
        let second_held = rig.pauses.arm(Pause::BeforeReserve);
        let second = spawn_send(&rig.srv, if resume_first { &spawn } else { &resume });
        second_held.wait();
        first_held.go();
        let first = first.await.unwrap();
        assert_eq!(first.status, 200, "{resume_first}: {}", what(&first));
        second_held.go();
        let second = second.await.unwrap();
        assert_eq!(
            second.outcome(),
            (409, Some("name_active".to_owned())),
            "{resume_first}: {}",
            what(&second)
        );
        assert_eq!(rig.pty.spawns().len(), spawns + 1, "{resume_first}");
        assert_eq!(
            registrations(&rig),
            registered + usize::from(!resume_first),
            "{resume_first}"
        );
        // Ends the winner for the next order.
        let winner = if resume_first { x } else { ids(&first).0 };
        assert_eq!(live_named(&rig).await, vec![winner], "{resume_first}");
        stop(&rig, winner).await;
    }
    rig.srv.stop().await;
}

/// The state of the host and of every thread stream, and the launch count.
fn heads(rig: &Rig, threads: &[ThreadId]) -> (u64, Vec<u64>, usize) {
    (
        head(rig, StreamId::Host),
        threads
            .iter()
            .map(|t| head(rig, StreamId::Thread(*t)))
            .collect(),
        rig.pty.spawns().len(),
    )
}

/// An intent-time refusal of a spawn with `args` under `token`: `want`, no receipt, and every stream head
/// and the launch count unchanged.
async fn refused_at_intent(
    rig: &Rig,
    token: &str,
    args: &Value,
    threads: &[ThreadId],
    want: (u16, &str),
) {
    let before = heads(rig, threads);
    let id = cid();
    let r = rig.cmd_as(token, "spawn", id, args).await;
    assert_eq!(
        r.outcome(),
        (want.0, Some(want.1.to_owned())),
        "{args}: {}",
        what(&r)
    );
    assert_eq!(body(&r).get("retry_after"), None, "{args}");
    assert!(rig.srv.receipt(id).is_none(), "{args}: a receipt");
    assert_eq!(heads(rig, threads), before, "{args}: an event or a launch");
}

/// R2-C5 `named_refusal_effects`: a bad name is 400 `bad_args`; a named spawn while the
/// name's thread is running, stopping, exited without confirmed death, or registered with
/// no launch is 409 `name_active` at the intent; each leaves no receipt and every stream head
/// unchanged. (The late refusals' effects are `named_spawn_concurrent`'s.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_refusal_effects() {
    let rig = Rig::new().await;
    let long = "a".repeat(65);
    for bad in ["Orchestrator", "", long.as_str(), "-x", "a b"] {
        refused_at_intent(&rig, &rig.owner, &named(&rig, bad), &[], (400, "bad_args")).await;
    }
    // Running.
    let (t, _) = spawn_named(&rig, "running").await;
    refused_at_intent(
        &rig,
        &rig.owner,
        &named(&rig, "running"),
        &[t],
        (409, "name_active"),
    )
    .await;
    // Stopping: held after its `StopRequested` write.
    let (s, _) = spawn_named(&rig, "stopping").await;
    let written = rig.pauses.arm(Pause::StopWritten);
    let stopping = spawn_send(
        &rig.srv,
        &rig.srv.command(
            "stop",
            &rig.owner,
            cid(),
            &json!({ "thread_id": s }).to_string(),
        ),
    );
    written.wait();
    assert_eq!(rig.thread(s).state.process, ProcessState::Stopping);
    refused_at_intent(
        &rig,
        &rig.owner,
        &named(&rig, "stopping"),
        &[s],
        (409, "name_active"),
    )
    .await;
    written.go();
    assert_eq!(stopping.await.unwrap().status, 200);
    // Exited without confirmed death.
    rig.pty.script_next(FakeScript {
        kill: KillBehavior::Unconfirmed,
        ..FakeScript::default()
    });
    let (u, ul) = spawn_named(&rig, "unconfirmed").await;
    let r = rig.cmd("stop", &json!({ "thread_id": u })).await;
    assert_eq!(body(&r)["death_confirmed"], json!(false), "{}", what(&r));
    assert!(!rig.launch(ul).death_confirmed);
    refused_at_intent(
        &rig,
        &rig.owner,
        &named(&rig, "unconfirmed"),
        &[u],
        (409, "name_active"),
    )
    .await;
    // A registration with no launch.
    let bare = ThreadId(uuid::Uuid::new_v4());
    rig.srv
        .append(vec![event(
            StreamId::Host,
            &format!("register:{bare}"),
            TypedEvent::ThreadRegistered(ThreadRegistered {
                thread_id: bare,
                agent: chaldea_core::ids::Agent::Codex,
                cwd: cwd(&rig),
                workspace_id: WorkspaceId("ws".into()),
                parent_thread_id: None,
                role: ThreadRole::Standard,
                task: None,
                name: Some("bare".parse().unwrap()),
            }),
        )])
        .await;
    assert_eq!(rig.thread(bare).current_launch_id, None);
    refused_at_intent(
        &rig,
        &rig.owner,
        &named(&rig, "bare"),
        &[bare],
        (409, "name_active"),
    )
    .await;
    // A closed thread gives way.
    rig.srv
        .append(vec![event(
            StreamId::Host,
            &format!("close:{bare}"),
            TypedEvent::ThreadClosed(chaldea_core::payload::ThreadClosed {
                thread_id: bare,
                by: chaldea_core::ids::Actor::Human,
            }),
        )])
        .await;
    spawn_named(&rig, "bare").await;
    rig.srv.stop().await;
}

/// R2-C6 `named_spawn_by_agent`: through the production router, an `agent` token's named
/// spawn starts as its child with the name; while that child is live, a named spawn of the
/// same name by the owner or by the agent is 409 `name_active` at the intent, as is the
/// agent's spawn of a name an owner's thread holds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_spawn_by_agent() {
    let rig = Rig::new().await;
    let (p, pl) = rig.spawn_codex(None).await;
    let (held, _) = spawn_named(&rig, "held").await;
    let agent = rig.srv.token(TokenKind::Agent, Some(p), Some(pl)).await;
    let r = rig
        .cmd_as(&agent, "spawn", cid(), &named(&rig, "role"))
        .await;
    assert_eq!(r.status, 200, "{}", what(&r));
    let (c, _) = ids(&r);
    let child = rig.thread(c);
    assert_eq!(child.parent_thread_id, Some(p));
    assert_eq!(child.name, Some("role".parse().unwrap()));
    let mut live = live_named(&rig).await;
    live.sort();
    let mut want = vec![held, c];
    want.sort();
    assert_eq!(live, want);
    let threads = [p, held, c];
    for token in [&rig.owner, &agent] {
        refused_at_intent(
            &rig,
            token,
            &named(&rig, "role"),
            &threads,
            (409, "name_active"),
        )
        .await;
    }
    refused_at_intent(
        &rig,
        &agent,
        &named(&rig, "held"),
        &threads,
        (409, "name_active"),
    )
    .await;
    rig.srv.stop().await;
}

/// R2-C6 `named_resume_by_agent`: an `agent` token resumes its named child as it resumes an
/// unnamed one. While another thread of the name is live, the resume is 409 `name_active`
/// with nothing appended to the child; once that thread exited with its death confirmed, the
/// resume starts and the child is the name's live thread.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_resume_by_agent() {
    let rig = Rig::new().await;
    let (p, pl) = rig.spawn_codex(None).await;
    let agent = rig.srv.token(TokenKind::Agent, Some(p), Some(pl)).await;
    let r = rig
        .cmd_as(&agent, "spawn", cid(), &named(&rig, "kid"))
        .await;
    assert_eq!(r.status, 200, "{}", what(&r));
    let (c, cl) = ids(&r);
    bound_and_stopped(&rig, c, cl).await;
    let (y, _) = spawn_named(&rig, "kid").await;
    let before = head(&rig, StreamId::Thread(c));
    let r = rig
        .cmd_as(&agent, "resume", cid(), &resume_args(&rig, c))
        .await;
    assert_eq!(
        r.outcome(),
        (409, Some("name_active".to_owned())),
        "{}",
        what(&r)
    );
    assert_eq!(
        head(&rig, StreamId::Thread(c)),
        before,
        "appended to the child"
    );
    assert_eq!(live_named(&rig).await, vec![y]);
    stop(&rig, y).await;
    let r = rig
        .cmd_as(&agent, "resume", cid(), &resume_args(&rig, c))
        .await;
    assert_eq!(r.status, 200, "{}", what(&r));
    assert_eq!(live_named(&rig).await, vec![c]);
    rig.srv.stop().await;
}

/// R2-C6: an `agent` token resumes a named thread the owner spawned, whose earlier launch
/// it did not start; the thread is then the name's live thread.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_resume_of_owner_thread_by_agent() {
    let rig = Rig::new().await;
    let (p, pl) = rig.spawn_codex(None).await;
    let agent = rig.srv.token(TokenKind::Agent, Some(p), Some(pl)).await;
    let (c, cl) = spawn_named(&rig, "role").await;
    bound_and_stopped(&rig, c, cl).await;
    let r = rig
        .cmd_as(&agent, "resume", cid(), &resume_args(&rig, c))
        .await;
    assert_eq!(r.status, 200, "{}", what(&r));
    let v: serde_json::Value = serde_json::from_slice(&r.body).unwrap();
    assert_eq!(v["outcome"], "started", "{v}");
    assert_ne!(rig.thread(c).current_launch_id, Some(cl));
    assert_eq!(live_named(&rig).await, vec![c]);
    rig.srv.stop().await;
}

/// The spawn spec with its per-launch ids and tokens replaced.
fn normalized(
    spec: &chaldea_pty_runtime::SpawnSpec,
    t: ThreadId,
    l: LaunchId,
) -> (Vec<String>, String, BTreeMap<String, String>) {
    let ids = |s: &str| {
        s.replace(&t.to_string(), "<thread>")
            .replace(&l.to_string(), "<launch>")
    };
    let env = spec
        .env
        .iter()
        .map(|(k, v)| {
            let (k, v) = (k.to_string_lossy().into_owned(), v.to_string_lossy());
            let v = if k.ends_with("_TOKEN") {
                assert!(!v.is_empty(), "{k}");
                "<token>".to_owned()
            } else {
                ids(&v)
            };
            (k, v)
        })
        .collect();
    (
        argv(spec).iter().map(|a| ids(a)).collect(),
        spec.cwd.to_string_lossy().into_owned(),
        env,
    )
}

/// R2-C8 `named_launch_plan_matches`: for each agent, a spawn with and without `name` (same
/// agent, path, and prompt) runs the same argv, cwd, and environment but for its own ids and
/// tokens.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_launch_plan_matches() {
    let rig = Rig::new().await;
    for (n, agent) in ["codex", "claude"].into_iter().enumerate() {
        let plain = json!({ "agent": agent, "cwd": cwd(&rig), "prompt": "go on" });
        let mut with_name = plain.clone();
        with_name["name"] = json!(format!("plan-{n}"));
        let r = rig.cmd("spawn", &plain).await;
        assert_eq!(r.status, 200, "{}", what(&r));
        let (pt, pl) = ids(&r);
        let r = rig.cmd("spawn", &with_name).await;
        assert_eq!(r.status, 200, "{}", what(&r));
        let (nt, nl) = ids(&r);
        let spawns = rig.pty.spawns();
        let (a, b) = (&spawns[2 * n], &spawns[2 * n + 1]);
        assert_eq!(normalized(a, pt, pl), normalized(b, nt, nl), "{agent}");
    }
    rig.srv.stop().await;
}
