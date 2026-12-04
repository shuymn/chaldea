//! `chaldea wait <thread> --input <input_id>` (`docs/design/wait-turn.md`): polls the thread
//! snapshot `chaldea inspect` reads. While the input is listed as waiting, the wait goes on;
//! once it has left the list, it waits for the turn on the input's launch to be `idle`.

use std::cell::Cell;
use std::time::Instant;

use chaldea_core::MAX_SAFE_INTEGER;
use chaldea_core::ids::{InputId, LaunchId, StreamId, ThreadId};
use chaldea_core::input::InputState;
use chaldea_core::state::{ProcessState, TurnState};
use chaldea_core::sync::{EventsResponse, StreamSnapshot, ThreadSnapshot, ThreadSummary};

use super::inspect::SNAPSHOT_MAX_BODY;
use super::{Client, End, Req, code_name, wire};

/// Where the input stands, as the last snapshot showed it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Seen {
    NotYet,
    /// Listed with this state.
    Listed(InputState),
    /// Not listed now: it left the list, or was acked before the first read.
    Left,
}

impl Seen {
    /// The input's part of a timeout line.
    pub(super) fn describe(self) -> String {
        match self {
            Seen::NotYet => "not read yet".to_owned(),
            Seen::Listed(s) => wire(&s),
            Seen::Left => "no longer waiting".to_owned(),
        }
    }
}

impl Client<'_> {
    /// Polls the snapshot until the input has left the list and the turn on its launch is
    /// `idle`, against the cutoff `at`. `used` is set at every usable read and `seen` follows
    /// the input (W3's line).
    pub(super) fn input_turn(
        &self,
        at: Instant,
        t: ThreadId,
        id: InputId,
        used: &Cell<bool>,
        seen: &Cell<Seen>,
    ) -> Result<ThreadSummary, End> {
        let path = format!(
            "/api/events?stream_id={}&after_seq={MAX_SAFE_INTEGER}",
            StreamId::Thread(t)
        );
        // The launch the input was listed for, from the first snapshot that listed it.
        let mut launch: Option<Option<LaunchId>> = None;
        self.exchange_in(
            at,
            &Req::GetUpTo(&path, SNAPSHOT_MAX_BODY),
            false,
            None,
            &mut |r| match r.status {
                408 | 503 => None,
                200 => match serde_json::from_slice::<EventsResponse>(&r.body) {
                    Ok(EventsResponse::Snapshot {
                        snapshot: StreamSnapshot::Thread(s),
                        ..
                    }) => {
                        used.set(true);
                        step(&s, id, &mut launch, seen)
                    }
                    Ok(_) => Some(Err(End::Fail(
                        "the daemon answered the snapshot read with a page".to_owned(),
                    ))),
                    Err(e) => Some(Err(End::Fail(format!("the snapshot is not readable: {e}")))),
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
    seen: &Cell<Seen>,
) -> Option<Result<ThreadSummary, End>> {
    if let Some(i) = s.inputs.iter().find(|i| i.input_id == id) {
        launch.get_or_insert(i.launch_id);
        seen.set(Seen::Listed(i.state));
        return (i.state == InputState::Unconfirmed).then(|| {
            Err(End::Fail(
                "the input is `unconfirmed`: the owner decides with `chaldea input resolve`"
                    .to_owned(),
            ))
        });
    }
    let current = s.launch.as_ref().map(|c| c.launch_id);
    // Never listed: acked before the first read (its ack and the turn's start commit together),
    // so its turn runs or ran on the launch current now.
    let l = *launch.get_or_insert(current);
    seen.set(Seen::Left);
    if s.thread.process_state == ProcessState::Exited {
        Some(Err(End::Fail("the launch exited".to_owned())))
    } else if l.is_some() && current != l {
        Some(Err(End::Fail(
            "another launch is current: the input's launch ended".to_owned(),
        )))
    } else if s.thread.process_state == ProcessState::Running
        && s.thread.turn_state == TurnState::Idle
    {
        Some(Ok(ThreadSummary {
            thread_id: s.thread.thread_id,
            closed: s.thread.closed,
            process_state: s.thread.process_state,
            turn_state: s.thread.turn_state,
            task_state: s.thread.task_state,
            attention_count: u32::try_from(s.thread.attention.len()).unwrap_or(u32::MAX),
            launch: s.launch.clone(),
        }))
    } else {
        None
    }
}
