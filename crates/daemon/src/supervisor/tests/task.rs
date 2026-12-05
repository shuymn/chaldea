//! Agent tokens and `task_set` (`docs/design/o1-orchestration.md` D1, D2; O1-C1, O1-C2).

use chaldea_core::ids::{LaunchId, ThreadId};
use chaldea_pty_runtime::ChildExit;
use serde_json::json;

use super::restart::restart_all;
use super::{Rig, cid, json};
use crate::supervisor::Pause;

/// The `(kind, revoked)` of every token row of thread `t`, read from the store's file.
fn tokens_of(rig: &Rig, t: ThreadId) -> Vec<(String, Option<String>, bool)> {
    tokens_in(&rig.srv.store.path(), t)
}

fn tokens_in(path: &std::path::Path, t: ThreadId) -> Vec<(String, Option<String>, bool)> {
    let c = rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .unwrap();
    let mut s = c
        .prepare(
            "SELECT kind, launch_id, revoked_at IS NOT NULL FROM tokens WHERE thread_id = ?1
             ORDER BY created_at, token_id",
        )
        .unwrap();
    s.query_map([t.to_string()], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

/// The agent tokens of thread `t` as `(launch, revoked)`.
fn agent_tokens(rig: &Rig, t: ThreadId) -> Vec<(Option<String>, bool)> {
    tokens_of(rig, t)
        .into_iter()
        .filter(|(k, _, _)| k == "agent")
        .map(|(_, l, r)| (l, r))
        .collect()
}

/// The `CHALDEA_AGENT_TOKEN` of the `i`-th recorded spawn.
fn agent_secret(rig: &Rig, i: usize) -> String {
    let spawns = rig.pty.spawns();
    let v: Vec<_> = spawns[i]
        .env
        .iter()
        .filter(|(k, _)| k == "CHALDEA_AGENT_TOKEN")
        .map(|(_, v)| v.to_string_lossy().into_owned())
        .collect();
    assert_eq!(v.len(), 1, "one agent token in the launch env");
    v[0].clone()
}

async fn task_set(rig: &Rig, secret: &str, t: ThreadId, to: &str) -> u16 {
    rig.cmd_as(
        secret,
        "task_set",
        cid(),
        &json!({ "thread_id": t, "to": to, "summary": format!("{to} report") }),
    )
    .await
    .status
}

fn ids(v: &serde_json::Value) -> (ThreadId, LaunchId) {
    (
        serde_json::from_value(v["thread_id"].clone()).unwrap(),
        serde_json::from_value(v["launch_id"].clone()).unwrap(),
    )
}

/// O1-C1 `agent_token_lifetime`: an agent token is persisted by its launch's reservation
/// commit, works only while its launch is the thread's live current one, and is revoked at
/// `close` and at a restart; a refused resume adds no token.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agent_token_lifetime() {
    let rig = Rig::new().await;
    let cwd = rig.cwd.path().to_string_lossy().into_owned();
    // The reservation committed, the PTY not yet created: the agent token's row is there.
    let held = rig.pauses.arm(Pause::AfterReserve);
    let reply = super::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command(
            "spawn",
            &rig.owner,
            cid(),
            &json!({ "agent": "codex", "cwd": cwd }).to_string(),
        ),
    );
    held.wait();
    let (t, l1) = rig.srv.store.read(|r| {
        let t = r.threads()?.pop().unwrap();
        Ok((t.thread_id, t.current_launch_id.unwrap()))
    });
    assert!(rig.pty.spawns().is_empty(), "no PTY yet");
    assert_eq!(agent_tokens(&rig, t), vec![(Some(l1.to_string()), false)]);
    held.go();
    let r = reply.await.unwrap();
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let a1 = agent_secret(&rig, 0);
    let row = rig.srv.token_row(&a1).expect("the agent token's row");
    assert_eq!(row.kind, crate::store::TokenKind::Agent);
    assert_eq!((row.thread_id, row.launch_id), (Some(t), Some(l1)));
    assert_eq!(task_set(&rig, &a1, t, "active").await, 200);

    // The launch exits by itself: the token no longer works, before any close.
    rig.bind(t, l1, "the-session").await;
    rig.pty.take_child().unwrap().exit(ChildExit {
        code: Some(0),
        signal: None,
    });
    rig.until("the exit is recorded with its death", || {
        let row = rig.launch(l1);
        row.exit_reason.is_some() && row.death_confirmed
    })
    .await;
    assert_eq!(task_set(&rig, &a1, t, "blocked").await, 401);

    // A resume makes a new launch current: the old token stays refused, the new one works.
    let r = rig
        .cmd(
            "resume",
            &json!({ "thread_id": t, "expected_launch_id": l1 }),
        )
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let l2: LaunchId = serde_json::from_value(json(&r)["launch_id"].clone()).unwrap();
    let a2 = agent_secret(&rig, 1);
    assert_ne!(a1, a2);
    assert_eq!(task_set(&rig, &a1, t, "blocked").await, 401);
    assert_eq!(task_set(&rig, &a2, t, "blocked").await, 200);

    // A refused resume (`launch_changed`) mints nothing.
    let before = tokens_of(&rig, t).len();
    let r = rig
        .cmd(
            "resume",
            &json!({ "thread_id": t, "expected_launch_id": l1 }),
        )
        .await;
    assert_eq!(
        (r.status, json(&r)["code"].clone()),
        (409, json!("launch_changed"))
    );
    assert_eq!(tokens_of(&rig, t).len(), before);

    // `close` revokes every token of the thread; a closed thread refuses `task_set`.
    let r = rig
        .cmd("stop", &json!({ "thread_id": t, "expected_launch_id": l2 }))
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let r = rig
        .cmd(
            "close",
            &json!({ "thread_id": t, "expected_launch_id": l2 }),
        )
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    assert!(tokens_of(&rig, t).iter().all(|(_, _, revoked)| *revoked));
    assert_eq!(agent_tokens(&rig, t).len(), 2);
    let r = rig
        .cmd("task_set", &json!({ "thread_id": t, "to": "completed" }))
        .await;
    assert_eq!(
        (r.status, json(&r)["code"].clone()),
        (409, json!("thread_closed"))
    );

    // A restart revokes a live launch's agent token.
    let r = rig
        .cmd("spawn", &json!({ "agent": "codex", "cwd": cwd }))
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let (u, _) = ids(&json(&r));
    let child = rig.pty.take_child().unwrap();
    assert_eq!(agent_tokens(&rig, u).len(), 1);
    assert!(!agent_tokens(&rig, u)[0].1);
    let (_, store) = rig.srv.into_store(std::time::Duration::from_secs(10)).await;
    drop(rig.sup);
    drop(child);
    assert!(restart_all(&store) > 0);
    let after = tokens_in(&store.path(), u);
    assert!(
        after.iter().all(|(_, _, revoked)| *revoked),
        "every token of the live launch revoked: {after:?}"
    );
}

/// O1-C2 `task_set_scope`: `task_set` by the thread itself or its direct parent is accepted;
/// a grandparent gets 403, an unrelated thread's token 404, and a refusal appends nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn task_set_scope() {
    let rig = Rig::new().await;
    let cwd = rig.cwd.path().to_string_lossy().into_owned();
    let spawn = |secret: String| {
        let cwd = cwd.clone();
        let rig = &rig;
        async move {
            let r = rig
                .cmd_as(
                    &secret,
                    "spawn",
                    cid(),
                    &json!({ "agent": "codex", "cwd": cwd }),
                )
                .await;
            assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
            let (t, _) = ids(&json(&r));
            (t, agent_secret(rig, rig.pty.spawns().len() - 1))
        }
    };
    let (_a, a_tok) = spawn(rig.owner.clone()).await;
    let (b, b_tok) = spawn(a_tok.clone()).await;
    let (c, c_tok) = spawn(b_tok.clone()).await;
    let (_d, d_tok) = spawn(rig.owner.clone()).await;
    assert_eq!(rig.thread(c).parent_thread_id, Some(b));

    let mut events = rig.events(c).len();
    for (who, secret, to, status) in [
        ("self", &c_tok, "blocked", 200),
        ("direct parent", &b_tok, "completed", 200),
        ("grandparent", &a_tok, "failed", 403),
        ("unrelated", &d_tok, "failed", 404),
        // A set to the current state appends `task_set` only.
        ("self again", &c_tok, "completed", 200),
    ] {
        let r = rig
            .cmd_as(
                secret,
                "task_set",
                cid(),
                &json!({ "thread_id": c, "to": to, "summary": who }),
            )
            .await;
        assert_eq!(
            r.status,
            status,
            "{who}: {}",
            String::from_utf8_lossy(&r.body)
        );
        let now = rig.events(c);
        if status == 200 {
            assert_eq!(
                json(&r),
                json!({ "thread_id": c, "task_state": to }),
                "{who}"
            );
            let (k, p) = &now[events];
            assert_eq!(k, "task_set", "{who}");
            assert_eq!(p["summary"], who, "{who}");
            let task = serde_json::to_value(rig.thread(c).state.task).unwrap();
            assert_eq!(task, json!(to), "{who}");
            let kinds: Vec<_> = now[events..].iter().map(|(k, _)| k.as_str()).collect();
            if who == "self again" {
                assert_eq!(kinds, ["task_set"], "{who}");
            } else {
                assert_eq!(kinds, ["task_set", "status_changed"], "{who}");
            }
        } else {
            assert_eq!(now.len(), events, "{who}: nothing appended");
        }
        events = now.len();
    }
    assert_eq!(
        rig.thread(c).state.task,
        chaldea_core::state::TaskState::Completed
    );
}
