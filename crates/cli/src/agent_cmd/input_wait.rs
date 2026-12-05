//! `chaldea wait <thread> --input <input_id>` (`docs/design/wait-turn.md`): polls the thread
//! snapshot `chaldea inspect` reads. While the input is listed as waiting, the wait goes on,
//! unless it is `unconfirmed` or the thread has `input_gate_timeout` for it; once it has left
//! the list, it waits for the turn on the input's launch to be `idle`.

use std::cell::Cell;
use std::time::Instant;

use chaldea_core::ids::{InputId, LaunchId, ThreadId};
use chaldea_core::input::InputState;
use chaldea_core::state::{AttentionCause, ProcessState, TurnState};
use chaldea_core::sync::{ThreadSnapshot, ThreadSummary};

use super::inspect::{SNAPSHOT_MAX_BODY, decode_snapshot, snapshot_path};
use super::{Client, End, Req, code_name, wire};

/// Where the input stands, as the last snapshot showed it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Seen {
    /// Listed with this state.
    Listed(InputState),
    /// Not listed now: it left the list, or was acked before the first read.
    Left,
}

impl Seen {
    /// The input's part of a timeout line.
    pub(super) fn describe(self) -> String {
        match self {
            Seen::Listed(s) => wire(&s),
            Seen::Left => "no longer waiting".to_owned(),
        }
    }
}

impl Client<'_> {
    /// Polls the snapshot until the input has left the list and the turn on its launch is
    /// `idle`, against the cutoff `at`. `seen` follows the input; every usable read sets it
    /// (W3's line).
    pub(super) fn input_turn(
        &self,
        at: Instant,
        t: ThreadId,
        id: InputId,
        seen: &Cell<Option<Seen>>,
    ) -> Result<ThreadSummary, End> {
        let path = snapshot_path(t);
        // The input's launch: the one it was listed for, or, when it was never listed (acked
        // before the first read), the first snapshot's current launch.
        let mut launch: Option<Option<LaunchId>> = None;
        self.exchange_in(
            at,
            &Req::GetUpTo(&path, SNAPSHOT_MAX_BODY),
            false,
            None,
            &mut |r| match r.status {
                408 | 503 => None,
                200 => match decode_snapshot(&r.body) {
                    Ok(s) => step(&s, id, &mut launch, seen),
                    Err(m) => Some(Err(End::Fail(m))),
                },
                404 => Some(Err(End::Fail("no such thread or not readable".to_owned()))),
                s => Some(Err(End::Fail(format!(
                    "the daemon answered the snapshot read with {s} {}",
                    code_name(&r)
                )))),
            },
        )
    }
}

/// One snapshot's decision: `None` to read again.
fn step(
    s: &ThreadSnapshot,
    id: InputId,
    launch: &mut Option<Option<LaunchId>>,
    seen: &Cell<Option<Seen>>,
) -> Option<Result<ThreadSummary, End>> {
    if let Some(i) = s.inputs.iter().find(|i| i.input_id == id) {
        launch.get_or_insert(i.launch_id);
        seen.set(Some(Seen::Listed(i.state)));
        if i.state == InputState::Unconfirmed {
            return Some(Err(End::Fail(
                "the input is `unconfirmed`: the owner decides with `chaldea input resolve`"
                    .to_owned(),
            )));
        }
        if s.thread
            .attention
            .contains(&AttentionCause::InputGateTimeout { input_id: id })
        {
            let state = Seen::Listed(i.state).describe();
            let head = format!("the input is `{state}` past the input gate timeout");
            return Some(Err(End::Fail(match i.launch_id {
                Some(l) => format!(
                    "{head}; if the composer is empty and in normal edit mode, assert readiness \
                     with `chaldea ready {} --launch {l}`",
                    s.thread.thread_id
                ),
                None => format!("{head}; the input has no launch to pin `chaldea ready` to"),
            })));
        }
        return None;
    }
    let current = s.launch.as_ref().map(|c| c.launch_id);
    // Never listed: acked before the first read (its ack and the turn's start commit together),
    // so its turn runs or ran on the launch current now.
    let l = *launch.get_or_insert(current);
    seen.set(Some(Seen::Left));
    if s.thread.process_state == ProcessState::Exited {
        Some(Err(End::Fail("the launch exited".to_owned())))
    } else if l.is_some() && current != l {
        Some(Err(End::Fail(
            "another launch is current: the input's launch ended".to_owned(),
        )))
    } else if s.thread.process_state == ProcessState::Running
        && s.thread.turn_state == TurnState::Idle
    {
        Some(Ok(summary_of(s)))
    } else {
        None
    }
}

/// The thread summary a snapshot shows.
pub(super) fn summary_of(s: &ThreadSnapshot) -> ThreadSummary {
    ThreadSummary {
        thread_id: s.thread.thread_id,
        closed: s.thread.closed,
        process_state: s.thread.process_state,
        turn_state: s.thread.turn_state,
        task_state: s.thread.task_state,
        attention_count: u32::try_from(s.thread.attention.len()).unwrap_or(u32::MAX),
        launch: s.launch.clone(),
    }
}
