//! `wait --until task` (`docs/design/o1-orchestration.md` D4; O1-C10 `wait_conditions`)
//! against a stub that answers the summary polls, the thread snapshot, and backward pages
//! from a script.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chaldea_core::ids::{Actor, Agent, Epoch, InputId, Open, StreamId, WorkspaceId};
use chaldea_core::input::{InputReason, InputState};
use chaldea_core::payload::{
    Content, ExitReason, InputCreated, InputEncoding, InputInitialState, InputOrigin,
    InputStateChanged, TaskSet, ThreadRole,
};
use chaldea_core::state::{AttentionCause, ProcessState, TaskState, TurnState};
use chaldea_core::sync::{
    EventsResponse, GateEvidence, InputInfo, LaunchInfo, SNAPSHOT_RECENT_EVENTS, SnapshotReason,
    StreamSnapshot, ThreadInfo, ThreadSnapshot, ThreadSummary,
};
use chaldea_daemon::lifecycle::ExitCode;
use serde_json::{Value, json};

use super::{Client, L, LONG, Reply, Stub, T, error, ok, run, run_every};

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
            name: None,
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

// ---- R2 D5: `wait --until task --input` -------------------------------------------------------

/// The input the waits below name.
const INPUT: InputId = InputId::from_u128(0x10);

fn input_created(seq: u64, id: InputId) -> Value {
    let p = serde_json::to_value(InputCreated {
        input_id: id,
        launch_id: Some(L),
        initial_state: InputInitialState::Queued,
        text: Content::text("D-1: alpha"),
        encoding: InputEncoding::BracketedPaste,
        origin: InputOrigin::Cli,
        created_by: Actor::Human,
    })
    .unwrap();
    env(seq, "input_created", p)
}

/// [`INPUT`]'s move from `from` to `to`.
fn input_moved(seq: u64, from: InputState, to: InputState, reason: InputReason) -> Value {
    let p = serde_json::to_value(InputStateChanged {
        input_id: INPUT,
        from,
        to,
        reason,
        sent_after_seq: (to == InputState::Sending).then_some(seq - 1),
        by: None,
    })
    .unwrap();
    env(seq, "input_state_changed", p)
}

/// What the daemon shows from one summary poll on: the thread's state and its history.
#[derive(Clone)]
struct Phase {
    process: ProcessState,
    turn: TurnState,
    task: TaskState,
    /// The thread stream, ascending from seq 1; `as_of_seq` is its last seq.
    history: Vec<Value>,
    /// The snapshot lists [`INPUT`] as waiting, `sent` (not acked yet).
    sent: bool,
}

fn phase(task: TaskState, history: Vec<Value>) -> Phase {
    Phase {
        process: ProcessState::Running,
        turn: TurnState::Running,
        task,
        history,
        sent: false,
    }
}

fn seq_of(e: &Value) -> u64 {
    e["seq"].as_u64().unwrap()
}

/// The query parameter `name` of `path`.
fn param(path: &str, name: &str) -> Option<u64> {
    path.split(['?', '&'])
        .find_map(|kv| kv.strip_prefix(&format!("{name}=")))
        .and_then(|v| v.parse().ok())
}

/// How `p` answers `path`: the summary, the snapshot, or a backward page of its history
/// (`before_seq` exclusive, the newest `limit` below it, ascending).
fn answer(p: &Phase, path: &str) -> Reply {
    if path == format!("/api/threads/{T}") {
        return summary(p.process, p.turn, p.task, 0);
    }
    let as_of = p.history.last().map_or(0, seq_of);
    if let Some(before) = param(path, "before_seq") {
        let limit = usize::try_from(param(path, "limit").unwrap()).unwrap();
        let below: Vec<Value> = p
            .history
            .iter()
            .filter(|e| seq_of(e) < before)
            .cloned()
            .collect();
        let from = below.len().saturating_sub(limit);
        return page(below[from..].to_vec(), EPOCH, from > 0);
    }
    let from = p.history.len().saturating_sub(SNAPSHOT_RECENT_EVENTS);
    let Reply::Json(200, body) = snapshot_with(
        p.task,
        p.turn,
        Vec::new(),
        p.history[from..].to_vec(),
        as_of,
    ) else {
        unreachable!()
    };
    let mut v: Value = serde_json::from_str(&body).unwrap();
    if p.sent {
        let listed = InputInfo {
            input_id: INPUT,
            launch_id: Some(L),
            state: InputState::Sent,
            text: Content::text("D-1: alpha"),
            encoding: InputEncoding::BracketedPaste,
            created_by: Actor::Human,
            sent_after_seq: Some(3),
        };
        v["snapshot"]["inputs"] = json!([listed]);
    }
    if p.process == ProcessState::Exited {
        v["snapshot"]["thread"]["process_state"] = json!("exited");
        v["snapshot"]["launch"]["exit_reason"] = json!("exit");
        v["snapshot"]["launch"]["death_confirmed"] = json!(true);
    }
    ok(v.to_string())
}

/// A stub daemon whose state is `phases[i]` from its `i + 1`th summary poll on (the last one
/// staying), recording when each summary poll arrived.
fn daemon_of(phases: Vec<Phase>) -> (Stub, Arc<Mutex<Vec<Instant>>>) {
    let polls = Arc::new(Mutex::new(Vec::<Instant>::new()));
    let seen = polls.clone();
    let stub = Stub::serve(10_000, move |req| {
        let mut polls = seen.lock().unwrap();
        if req.path == format!("/api/threads/{T}") {
            polls.push(Instant::now());
        }
        let i = polls.len().saturating_sub(1).min(phases.len() - 1);
        answer(&phases[i], &req.path)
    });
    (stub, polls)
}

fn wait_after(
    id: InputId,
    timeout: Duration,
) -> impl FnOnce(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode {
    move |c, o, e| c.wait(T, super::Until::Task, Some(id), timeout, o, e)
}

/// The history up to the input: an earlier `blocked` report, then the input, sent and acked.
fn stale_history() -> Vec<Value> {
    vec![
        pad(1),
        task_set(2, TaskState::Blocked, Some("D-1: alpha or beta?")),
        input_created(3, INPUT),
        input_moved(
            4,
            InputState::Queued,
            InputState::Sending,
            InputReason::GateOpened,
        ),
        input_moved(
            5,
            InputState::Sending,
            InputState::Sent,
            InputReason::WriteCompleted,
        ),
        input_moved(
            6,
            InputState::Sent,
            InputState::Acked,
            InputReason::AckAttributed,
        ),
    ]
}

/// R2-C8 `wait_task_after_input` (unit): the wait passes over a report made before its input
/// and returns on a later one, whether that later one is `blocked` with another summary or
/// `completed`.
#[test]
fn wait_task_after_input() {
    for (to, text) in [
        (TaskState::Blocked, "D-2: gamma or delta?"),
        (TaskState::Completed, "done"),
    ] {
        let mut later = stale_history();
        later.push(pad(7));
        later.push(task_set(8, to, Some(text)));
        let (stub, polls) = daemon_of(vec![
            phase(TaskState::Blocked, stale_history()),
            phase(TaskState::Blocked, stale_history()),
            phase(to, later),
        ]);
        let (code, out, err) = run(&stub, wait_after(INPUT, LONG));
        assert_eq!(code, ExitCode::Ok, "{to:?}: {err}");
        let v = out_json(&out);
        assert_eq!(v["task_state"], json!(to), "{out}");
        assert_eq!(v["task_summary"], text, "{out}");
        assert_eq!(v["turn_state"], "running", "{out}");
        assert_eq!(polls.lock().unwrap().len(), 3);
    }
}

/// R2-C8: the fresh report exactly at the snapshot's `as_of_seq`, in the same ascending page as
/// the input, matches at the first read.
#[test]
fn wait_task_after_input_same_page() {
    let mut h = stale_history();
    h.push(task_set(7, TaskState::Blocked, Some("D-2: fresh")));
    let (stub, polls) = daemon_of(vec![phase(TaskState::Blocked, h)]);
    let (code, out, err) = run(&stub, wait_after(INPUT, Duration::from_secs(2)));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(out_json(&out)["task_summary"], "D-2: fresh", "{out}");
    assert_eq!(polls.lock().unwrap().len(), 1);
    let pages: Vec<String> = stub
        .seen()
        .iter()
        .filter(|s| s.path.contains("before_seq"))
        .map(|s| s.path.clone())
        .collect();
    assert_eq!(pages.len(), 1, "{pages:?}");
    assert!(pages[0].contains("before_seq=8&"), "{pages:?}");
}

/// R2-C8: a report committed after the input was written, while it is still listed as `sent`
/// and its history holds no ack, matches: the wait does not require the ack.
#[test]
fn wait_task_after_input_before_ack() {
    let h = vec![
        pad(1),
        task_set(2, TaskState::Blocked, Some("D-1: old")),
        input_created(3, INPUT),
        input_moved(
            4,
            InputState::Queued,
            InputState::Sending,
            InputReason::GateOpened,
        ),
        input_moved(
            5,
            InputState::Sending,
            InputState::Sent,
            InputReason::WriteCompleted,
        ),
        task_set(6, TaskState::Blocked, Some("D-2: before the ack")),
    ];
    let mut p = phase(TaskState::Blocked, h);
    p.sent = true;
    let (stub, _) = daemon_of(vec![p]);
    let (code, out, err) = run(&stub, wait_after(INPUT, Duration::from_secs(2)));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(
        out_json(&out)["task_summary"],
        "D-2: before the ack",
        "{out}"
    );
}

/// R2-C8: an input below the snapshot's recent events, with a `task_set` inside them, is
/// paged down to (the report matches); an input the thread never had is exit 1 even with a
/// `task_set` in the recent events.
#[test]
fn wait_task_after_input_paged() {
    let mut h = vec![input_created(1, INPUT)];
    let deep = u64::try_from(SNAPSHOT_RECENT_EVENTS).unwrap() + 10;
    h.extend((2..deep).map(pad));
    h.push(task_set(deep, TaskState::Completed, Some("deep input")));
    let p = phase(TaskState::Completed, h);
    let (stub, _) = daemon_of(vec![p.clone()]);
    let (code, out, err) = run(&stub, wait_after(INPUT, Duration::from_secs(2)));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(out_json(&out)["task_summary"], "deep input", "{out}");
    let pages = stub
        .seen()
        .iter()
        .filter(|s| s.path.contains("before_seq"))
        .count();
    assert!(pages >= 3, "{pages}");

    let unknown = InputId::from_u128(0x99);
    let (stub, _) = daemon_of(vec![p]);
    let (code, out, err) = run(&stub, wait_after(unknown, Duration::from_secs(2)));
    assert_eq!(code, ExitCode::Failed, "{err}");
    assert!(out.is_empty(), "{out}");
    assert!(
        err.contains(&format!("input {unknown} not found on this thread")),
        "{err}"
    );
}

/// R2-C8: with only the stale report, the launch's exit is exit 1; `needs-owner` on the
/// stale snapshot matches (W4) without a report; a stale report until the timeout is exit 4
/// naming the input.
#[test]
fn wait_task_after_input_stale_ends() {
    let mut exited = phase(TaskState::Blocked, stale_history());
    exited.process = ProcessState::Exited;
    exited.turn = TurnState::Unknown;
    let (stub, _) = daemon_of(vec![phase(TaskState::Blocked, stale_history()), exited]);
    let (code, out, err) = run(&stub, wait_after(INPUT, LONG));
    assert_eq!(code, ExitCode::Failed, "{err}");
    assert!(out.is_empty(), "{out}");
    assert!(err.contains("the launch exited"), "{err}");

    let mut card = phase(TaskState::Blocked, stale_history());
    card.turn = TurnState::AwaitingApproval;
    let (stub, _) = daemon_of(vec![card]);
    let (code, out, err) = run(&stub, wait_after(INPUT, LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    let v = out_json(&out);
    assert_eq!(v["turn_state"], "awaiting_approval", "{out}");
    assert!(v.get("task_summary").is_none(), "{out}");

    let (stub, _) = daemon_of(vec![phase(TaskState::Blocked, stale_history())]);
    let (code, out, err) = run(&stub, wait_after(INPUT, Duration::from_secs(1)));
    assert_eq!(code, ExitCode::Timeout, "{err}");
    assert!(out.is_empty(), "{out}");
    assert!(
        err.contains(&format!(
            "the wait's condition (a task report after input {INPUT}) was not reached within 1s"
        )),
        "{err}"
    );
}

/// R2-C8 (no hot loop): after a stale read the summary is polled again only after the poll
/// interval.
#[test]
fn wait_task_after_input_interval() {
    let period = Duration::from_millis(200);
    let mut later = stale_history();
    later.push(task_set(7, TaskState::Completed, Some("done")));
    let (stub, polls) = daemon_of(vec![
        phase(TaskState::Blocked, stale_history()),
        phase(TaskState::Blocked, stale_history()),
        phase(TaskState::Blocked, stale_history()),
        phase(TaskState::Completed, later),
    ]);
    let (code, out, err) = run_every(&stub, period, wait_after(INPUT, LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(out_json(&out)["task_summary"], "done", "{out}");
    let polls = polls.lock().unwrap();
    assert_eq!(polls.len(), 4);
    for w in polls.windows(2) {
        let gap = w[1] - w[0];
        assert!(gap >= period, "{gap:?} between summary polls");
    }
}
