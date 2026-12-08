//! `wait --input` (`docs/design/wait-turn.md`) against a stub that answers the thread snapshot
//! read from a script.

use std::time::Duration;

use chaldea_core::ids::{Actor, Agent, Epoch, InputId, LaunchId, Open, StreamId, WorkspaceId};
use chaldea_core::input::InputState;
use chaldea_core::payload::{Content, InputEncoding, ThreadRole};
use chaldea_core::state::{AttentionCause, ProcessState, TaskState, TurnState};
use chaldea_core::sync::{
    EventsResponse, GateEvidence, InputInfo, LaunchInfo, SnapshotReason, StreamSnapshot,
    ThreadInfo, ThreadSnapshot,
};
use chaldea_daemon::lifecycle::ExitCode;

use super::{Client, L, LONG, OTHER, Reply, Stub, T, Until, error, ok, run};

const ID: InputId = InputId::from_u128(0x10);

/// A snapshot of launch `launch` with turn `turn`, listing the input in `input` when given.
fn snap(launch: LaunchId, turn: TurnState, input: Option<InputState>) -> Reply {
    snap_with(launch, turn, input, Vec::new())
}

/// [`snap`] with the thread's attention causes.
fn snap_with(
    launch: LaunchId,
    turn: TurnState,
    input: Option<InputState>,
    attention: Vec<AttentionCause>,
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
            task_state: TaskState::None,
            attention,
        },
        launch: Some(LaunchInfo {
            launch_id: launch,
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
        inputs: input
            .map(|state| InputInfo {
                input_id: ID,
                launch_id: Some(L),
                state,
                text: Content::text("hi"),
                encoding: InputEncoding::BracketedPaste,
                created_by: Actor::Human,
                sent_after_seq: None,
            })
            .into_iter()
            .collect(),
        open_approvals: Vec::new(),
        worktree: None,
        surfaces: Vec::new(),
        vt_snapshot: None,
        recent_events: Vec::new(),
        raw_unknown_count: 0,
    };
    ok(serde_json::to_string(&EventsResponse::Snapshot {
        stream_id: StreamId::Thread(T),
        epoch: Epoch("e".into()),
        snapshot: StreamSnapshot::Thread(Box::new(s)),
        as_of_seq: 3,
        reason: SnapshotReason::CursorAhead,
    })
    .unwrap())
}

fn waiting(timeout: Duration) -> impl FnOnce(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode {
    move |c, o, e| c.wait(T, Until::Idle, Some(ID), timeout, o, e)
}

/// Listed `queued`, then `sent` with the turn `idle` (the turn before the prompt), then gone
/// while the turn runs: the wait goes on, and returns 0 only at the `idle` after the input left
/// the list. `unconfirmed`, `input_gate_timeout` for the input, or another launch current:
/// exit 1. The gate timeout of another input does not end the wait.
#[test]
fn wait_input() {
    let stub = Stub::start(vec![
        snap(L, TurnState::Idle, Some(InputState::Queued)),
        snap(L, TurnState::Idle, Some(InputState::Sent)),
        snap(L, TurnState::Running, None),
        snap(L, TurnState::Idle, None),
    ]);
    let (code, out, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert!(out.contains(r#""turn_state":"idle""#), "{out}");
    assert_eq!(stub.gets(), 4, "returned before the turn's idle");

    let other = AttentionCause::InputGateTimeout {
        input_id: InputId::from_u128(0x11),
    };
    let stub = Stub::start(vec![
        snap_with(L, TurnState::Idle, Some(InputState::Queued), vec![other]),
        snap(L, TurnState::Idle, None),
    ]);
    let (code, _, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(
        stub.gets(),
        2,
        "another input's gate timeout ended the wait"
    );

    // #117: the turn's state unknown and the input still `queued`; the gate timeout for it,
    // raised after the first read, ends the wait with the pinned `chaldea ready`.
    let stub = Stub::start(vec![
        snap(L, TurnState::Unknown, Some(InputState::Queued)),
        snap_with(
            L,
            TurnState::Unknown,
            Some(InputState::Queued),
            vec![AttentionCause::InputGateTimeout { input_id: ID }],
        ),
    ]);
    let (code, out, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Failed, "{err}");
    assert!(out.is_empty(), "{out}");
    assert_eq!(stub.gets(), 2);
    assert!(
        err.contains(&format!(
            "the input is `queued` past the input gate timeout; if the composer is empty and in \
             normal edit mode, assert readiness with `chaldea ready {T} --launch {L}`"
        )),
        "{err}"
    );

    for (script, says) in [
        (
            vec![snap(L, TurnState::Idle, Some(InputState::Unconfirmed))],
            "the input is `unconfirmed`",
        ),
        (
            vec![
                snap(L, TurnState::Idle, Some(InputState::Sending)),
                snap(OTHER, TurnState::Idle, None),
            ],
            "another launch is current",
        ),
    ] {
        let stub = Stub::start(script);
        let (code, out, err) = run(&stub, waiting(LONG));
        assert_eq!(code, ExitCode::Failed, "{says}");
        assert!(out.is_empty(), "{out}");
        assert!(err.contains(says), "{err}");
    }
}

/// An input acked before the first read is never listed: the wait takes the launch current
/// then and returns only at its `idle`.
#[test]
fn wait_input_acked_before_first_read() {
    let stub = Stub::start(vec![
        snap(L, TurnState::Running, None),
        snap(L, TurnState::Running, None),
        snap(L, TurnState::Idle, None),
    ]);
    let (code, out, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert!(out.contains(r#""turn_state":"idle""#), "{out}");
    assert_eq!(stub.gets(), 3, "returned before the turn's idle");
}

/// W3 for `--input`: at the cutoff, the line names the input and where it stands.
#[test]
fn wait_input_cutoff() {
    let stub = Stub::start(vec![
        snap(L, TurnState::Idle, Some(InputState::Sent)),
        Reply::Late(60_000, 503, error("busy")),
    ]);
    let (code, out, err) = run(&stub, waiting(Duration::from_secs(30)));
    assert_eq!(code, ExitCode::Timeout);
    assert!(out.is_empty());
    assert!(
        err.contains(&format!(
            "the wait's condition (the end of input {ID}'s turn (input sent)) was not reached within 30s"
        )),
        "{err}"
    );
}

/// `--input` goes with `--until idle` (its default) or `--until task` only.
#[test]
fn wait_input_args() {
    let argv = |extra: &[&str]| -> Vec<std::ffi::OsString> {
        let mut v = vec!["chaldea", "wait", "00000000-0000-0000-0000-000000000007"];
        v.extend_from_slice(extra);
        v.into_iter().map(Into::into).collect()
    };
    let id = "00000000-0000-0000-0000-000000000010";
    for until in ["exited", "attention", "needs-owner"] {
        let e = crate::check_args(&argv(&["--input", id, "--until", until])).unwrap_err();
        assert!(
            e.contains("`--input` waits for `--until idle` or `--until task` only"),
            "{e}"
        );
    }
    for extra in [&["--input", id][..], &["--input", id, "--until", "idle"]] {
        let c = crate::check_args(&argv(extra)).unwrap();
        assert!(c.contains("input: Some("), "{c}");
    }
    let c = crate::check_args(&argv(&["--input", id, "--until", "task"])).unwrap();
    assert!(c.contains("until: Some(Task)"), "{c}");
    let c = crate::check_args(&argv(&["--until", "needs-owner"])).unwrap();
    assert!(c.contains("until: Some(NeedsOwner)"), "{c}");
}
