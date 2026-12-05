//! `wait --until task` (`docs/design/o1-orchestration.md` D4; O1-C10 `wait_conditions`)
//! against a stub that answers the summary polls, the thread snapshot, and backward pages
//! from a script.

use std::time::Duration;

use chaldea_core::ids::{Actor, Agent, Epoch, Open, StreamId, WorkspaceId};
use chaldea_core::payload::{ExitReason, TaskSet, ThreadRole};
use chaldea_core::state::{AttentionCause, ProcessState, TaskState, TurnState};
use chaldea_core::sync::{
    EventsResponse, GateEvidence, LaunchInfo, SnapshotReason, StreamSnapshot, ThreadInfo,
    ThreadSnapshot, ThreadSummary,
};
use chaldea_daemon::lifecycle::ExitCode;
use serde_json::{Value, json};

use super::{Client, L, LONG, Reply, Stub, T, error, ok, run};

const EPOCH: &str = "ep-1";

fn summary(process: ProcessState, turn: TurnState, task: TaskState, attention: u32) -> Reply {
    ok(serde_json::to_string(&ThreadSummary {
        thread_id: T,
        closed: false,
        process_state: process,
        turn_state: turn,
        task_state: task,
        attention_count: attention,
        launch: Some(LaunchInfo {
            launch_id: L,
            pid: None,
            manual: false,
            exit_reason: (process == ProcessState::Exited).then_some(ExitReason::Exit),
            death_confirmed: process == ProcessState::Exited,
        }),
    })
    .unwrap())
}

fn task(t: TaskState) -> Reply {
    summary(ProcessState::Running, TurnState::Idle, t, 0)
}

/// An event envelope of thread `T` at `seq`.
fn env(seq: u64, kind: &str, payload: Value) -> Value {
    let mut e = json!({
        "stream_id": format!("thread:{T}"),
        "seq": seq,
        "event_id": uuid::Uuid::from_u128(u128::from(seq)),
        "schema_version": 1,
        "idempotency_key": format!("k:{seq}"),
        "kind": kind,
        "thread_id": T,
        "launch_id": L,
        "command_id": null,
        "source": { "kind": "command", "agent": null, "cli_version": null, "transcript": null },
        "occurred_at": "2026-12-01T00:00:00.000Z",
        "recorded_at": "2026-12-01T00:00:00.000Z",
    });
    e["payload"] = payload;
    e
}

fn task_set(seq: u64, to: TaskState, text: Option<&str>) -> Value {
    let p = serde_json::to_value(TaskSet {
        to,
        by: Actor::Human,
        summary: text.map(str::to_owned),
    })
    .unwrap();
    env(seq, "task_set", p)
}

fn pad(seq: u64) -> Value {
    env(seq, "user_message", json!({ "text": "x" }))
}

/// The thread snapshot with `task` and `recent` events, at `as_of_seq`.
fn snapshot(task: TaskState, recent: Vec<Value>, as_of_seq: u64) -> Reply {
    snapshot_with(task, TurnState::Idle, Vec::new(), recent, as_of_seq)
}

/// [`snapshot`] with the turn and the attention causes.
fn snapshot_with(
    task: TaskState,
    turn: TurnState,
    attention: Vec<AttentionCause>,
    recent: Vec<Value>,
    as_of_seq: u64,
) -> Reply {
    let s = ThreadSnapshot {
        thread: ThreadInfo {
            thread_id: T,
            agent: Open::Known(Agent::Claude),
            cwd: "/work/repo".into(),
            workspace_id: WorkspaceId("ws".into()),
            parent_thread_id: None,
            role: ThreadRole::Standard,
            closed: false,
            process_state: ProcessState::Running,
            turn_state: turn,
            task_state: task,
            attention,
        },
        launch: Some(LaunchInfo {
            launch_id: L,
            pid: Some(4242),
            manual: false,
            exit_reason: None,
            death_confirmed: false,
        }),
        session: None,
        gate: GateEvidence {
            readiness_seq: None,
            readiness_evidence: None,
            last_write_seq: None,
            last_human_write_seq: None,
            last_turn_start_seq: None,
        },
        inputs: Vec::new(),
        open_approvals: Vec::new(),
        worktree: None,
        surfaces: Vec::new(),
        vt_snapshot: None,
        recent_events: Vec::new(),
        raw_unknown_count: 0,
    };
    let mut v = serde_json::to_value(EventsResponse::Snapshot {
        stream_id: StreamId::Thread(T),
        epoch: Epoch(EPOCH.into()),
        snapshot: StreamSnapshot::Thread(Box::new(s)),
        as_of_seq,
        reason: SnapshotReason::CursorAhead,
    })
    .unwrap();
    v["snapshot"]["recent_events"] = Value::Array(recent);
    ok(v.to_string())
}

/// A backward page of `events`, in `epoch`.
fn page(events: Vec<Value>, epoch: &str, more: bool) -> Reply {
    ok(json!({
        "mode": "replay",
        "stream_id": format!("thread:{T}"),
        "epoch": epoch,
        "events": Value::Array(events),
        "head_seq": 100,
        "has_more": false,
        "has_more_before": more,
    })
    .to_string())
}

fn wait(timeout: Duration) -> impl FnOnce(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode {
    move |c, o, e| c.wait(T, super::Until::Task, None, timeout, o, e)
}

fn out_json(out: &str) -> Value {
    serde_json::from_str(out.trim()).unwrap()
}

/// O1-C10 `wait_conditions` (`--until task`): each of the four task outcomes matches and
/// prints its report from the snapshot; an open card alone and attention alone match without
/// a report and without a snapshot read; `active` with an idle turn does not match (the
/// timeout says so); an exit before a match is exit 1; a kept outcome after the exit matches.
#[test]
fn wait_conditions() {
    for to in [
        TaskState::Blocked,
        TaskState::Completed,
        TaskState::Failed,
        TaskState::Cancelled,
    ] {
        let stub = Stub::start(vec![
            task(TaskState::Active),
            task(to),
            snapshot(
                to,
                vec![pad(1), task_set(2, to, Some("the report")), pad(3)],
                3,
            ),
        ]);
        let (code, out, err) = run(&stub, wait(LONG));
        assert_eq!(code, ExitCode::Ok, "{to:?}: {err}");
        let v = out_json(&out);
        assert_eq!(v["task_state"], json!(to), "{out}");
        assert_eq!(v["task_summary"], "the report", "{out}");
        assert_eq!(v["thread_id"], json!(T), "{out}");
        assert_eq!(stub.gets(), 3);
    }
    // `needs-owner`: an open card alone, attention alone; no report read.
    for holds in [
        summary(
            ProcessState::Running,
            TurnState::AwaitingApproval,
            TaskState::Active,
            0,
        ),
        summary(
            ProcessState::Running,
            TurnState::Running,
            TaskState::Active,
            1,
        ),
    ] {
        let stub = Stub::start(vec![holds]);
        let (code, out, err) = run(&stub, wait(LONG));
        assert_eq!(code, ExitCode::Ok, "{err}");
        let v = out_json(&out);
        assert!(v.get("task_summary").is_none(), "{out}");
        assert_eq!(stub.gets(), 1);
    }
    // `active` with the turn idle: no match, then the cutoff.
    let stub = Stub::start(vec![
        task(TaskState::Active),
        Reply::After(60_000, Box::new(task(TaskState::Active))),
    ]);
    let (code, out, err) = run(&stub, wait(Duration::from_secs(30)));
    assert_eq!(code, ExitCode::Timeout, "{err}");
    assert!(out.is_empty());
    assert!(
        err.contains("the wait's condition (task) was not reached within 30s"),
        "{err}"
    );
    // The launch exits before a match: exit 1.
    let stub = Stub::start(vec![summary(
        ProcessState::Exited,
        TurnState::Idle,
        TaskState::Active,
        0,
    )]);
    let (code, out, err) = run(&stub, wait(LONG));
    assert_eq!(code, ExitCode::Failed);
    assert!(out.is_empty());
    assert!(err.contains("the launch exited"), "{err}");
    // An outcome kept after the exit matches at once.
    let stub = Stub::start(vec![
        summary(
            ProcessState::Exited,
            TurnState::Idle,
            TaskState::Completed,
            0,
        ),
        snapshot(
            TaskState::Completed,
            vec![task_set(5, TaskState::Completed, None)],
            5,
        ),
    ]);
    let (code, out, err) = run(&stub, wait(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(out_json(&out)["task_summary"], Value::Null, "{out}");
}

/// O1-C10 (report read): the summary pushed out of the recent events is paged backward from
/// `as_of_seq + 1` (halving after a body-limit error); the snapshot's state comes with its
/// own report, never the poll's; a stored `null` summary prints `null`; a snapshot without the
/// outcome polls on; and a report that cannot be read (an error, an epoch change, the report
/// cutoff) is exit 1 with the stderr line and nothing on stdout.
#[test]
fn task_report() {
    // Pushed out of the recent events: the backward pages find it.
    let recent: Vec<Value> = (11..=60).map(pad).collect();
    let stub = Stub::start(vec![
        task(TaskState::Completed),
        snapshot(TaskState::Completed, recent, 60),
        Reply::Head(200, 2 * 1024 * 1024),
        page((3..=10).map(pad).collect(), EPOCH, true),
        page(
            vec![pad(1), task_set(2, TaskState::Completed, Some("deep"))],
            EPOCH,
            false,
        ),
    ]);
    let (code, out, err) = run(&stub, wait(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(out_json(&out)["task_summary"], "deep", "{out}");
    let pages: Vec<String> = stub
        .seen()
        .iter()
        .filter(|s| s.path.contains("before_seq"))
        .map(|s| s.path.clone())
        .collect();
    assert_eq!(pages.len(), 3, "{pages:?}");
    assert!(pages[0].contains("before_seq=61&limit=16"), "{pages:?}");
    assert!(pages[1].contains("before_seq=61&limit=8"), "{pages:?}");
    assert!(pages[2].contains("before_seq=3&limit=8"), "{pages:?}");

    // A second `task set` between the poll and the report read: the snapshot's pair.
    let stub = Stub::start(vec![
        task(TaskState::Completed),
        snapshot(
            TaskState::Failed,
            vec![
                task_set(4, TaskState::Completed, Some("first")),
                task_set(5, TaskState::Failed, Some("second")),
            ],
            5,
        ),
    ]);
    let (code, out, err) = run(&stub, wait(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    let v = out_json(&out);
    assert_eq!(
        (v["task_state"].clone(), v["task_summary"].clone()),
        (json!("failed"), json!("second")),
        "{out}"
    );

    // A task_set above `as_of_seq` is not the report.
    let stub = Stub::start(vec![
        task(TaskState::Blocked),
        snapshot(
            TaskState::Blocked,
            vec![
                task_set(4, TaskState::Blocked, Some("at")),
                task_set(9, TaskState::Blocked, Some("above")),
            ],
            5,
        ),
    ]);
    let (code, out, err) = run(&stub, wait(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(out_json(&out)["task_summary"], "at", "{out}");

    // The snapshot no longer shows the outcome: the wait polls on.
    let stub = Stub::start(vec![
        task(TaskState::Completed),
        snapshot(TaskState::Active, vec![], 5),
        task(TaskState::Blocked),
        snapshot(
            TaskState::Blocked,
            vec![task_set(6, TaskState::Blocked, Some("stuck"))],
            6,
        ),
    ]);
    let (code, out, err) = run(&stub, wait(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(out_json(&out)["task_summary"], "stuck", "{out}");
    assert_eq!(stub.gets(), 4);

    // The snapshot no longer shows the outcome but `needs-owner` holds on it (an open card, or
    // attention): that match, without a report and without another poll.
    for (turn, attention) in [
        (TurnState::AwaitingApproval, Vec::new()),
        (TurnState::Running, vec![AttentionCause::ResumeBlocked]),
    ] {
        let stub = Stub::start(vec![
            task(TaskState::Completed),
            snapshot_with(TaskState::Active, turn, attention.clone(), vec![], 5),
        ]);
        let (code, out, err) = run(&stub, wait(LONG));
        assert_eq!(code, ExitCode::Ok, "{err}");
        let v = out_json(&out);
        assert!(v.get("task_summary").is_none(), "{out}");
        assert_eq!(v["task_state"], "active", "{out}");
        assert_eq!(v["turn_state"], json!(turn), "{out}");
        assert_eq!(v["attention_count"], attention.len(), "{out}");
        assert_eq!(stub.gets(), 2);
    }

    // The report read has its own cutoff: a snapshot answered past the wait's `--timeout`
    // still counts.
    let stub = Stub::start(vec![
        task(TaskState::Completed),
        Reply::After(
            2_000,
            Box::new(snapshot(
                TaskState::Completed,
                vec![task_set(2, TaskState::Completed, Some("late"))],
                2,
            )),
        ),
    ]);
    let (code, out, err) = run(&stub, wait(Duration::from_secs(1)));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(out_json(&out)["task_summary"], "late", "{out}");

    // A report that cannot be read.
    for (name, script, why) in [
        (
            "error",
            vec![
                task(TaskState::Completed),
                Reply::Json(500, error("internal")),
            ],
            "the daemon answered the snapshot read with 500 internal",
        ),
        (
            "epoch",
            vec![
                task(TaskState::Completed),
                snapshot(TaskState::Completed, vec![pad(5)], 5),
                page(vec![pad(4)], "ep-2", true),
            ],
            "the history was reset (its epoch changed)",
        ),
        (
            "none",
            vec![
                task(TaskState::Completed),
                snapshot(TaskState::Completed, vec![pad(2)], 2),
                page(vec![pad(1)], EPOCH, false),
            ],
            "the history holds no task_set",
        ),
        (
            "cutoff",
            vec![
                task(TaskState::Completed),
                Reply::After(
                    11_000,
                    Box::new(snapshot(
                        TaskState::Completed,
                        vec![task_set(2, TaskState::Completed, Some("x"))],
                        2,
                    )),
                ),
            ],
            "the read did not finish within 10s",
        ),
    ] {
        let stub = Stub::start(script);
        let (code, out, err) = run(&stub, wait(LONG));
        assert_eq!(code, ExitCode::Failed, "{name}: {err}");
        assert!(out.is_empty(), "{name}: {out}");
        assert!(
            err.contains(&format!(
                "chaldea: state observed, report unavailable: {why}"
            )),
            "{name}: {err}"
        );
    }
}
