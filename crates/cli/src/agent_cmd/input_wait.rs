//! `chaldea wait <thread> --input <input_id>` (`docs/design/wait-turn.md` W1): the input phase
//! follows the input's state on the thread stream until it is `acked` or ends otherwise; the
//! turn phase then waits for the summary's `idle`, as `--until idle` does.

use std::cell::Cell;
use std::time::Instant;

use chaldea_core::MAX_SAFE_INTEGER;
use chaldea_core::event::EventEnvelope;
use chaldea_core::ids::{Epoch, InputId, LaunchId, StreamId, ThreadId};
use chaldea_core::input::InputState;
use chaldea_core::payload::InputInitialState;
use chaldea_core::sync::{EventsResponse, ThreadSummary};
use serde::Deserialize;

use super::{Client, End, Req, code_name, wire};
use crate::poll::poll_until_with;

/// The first backward page's size, as the preview's.
const BACK_LIMIT: usize = 16;
/// The first forward page's size.
const FORWARD_LIMIT: usize = 64;
const NOT_CURRENT: &str = "the input is not one of this thread's current launch";

/// The fields of `input_created` the wait reads.
#[derive(Deserialize)]
struct Created {
    input_id: InputId,
    launch_id: Option<LaunchId>,
    initial_state: InputInitialState,
}

/// The fields of `input_state_changed` the wait reads.
#[derive(Deserialize)]
struct Changed {
    input_id: InputId,
    to: InputState,
}

/// What the input phase knows of one input.
pub(super) struct Tracker {
    id: InputId,
    /// `None` until the backward scan found the input.
    state: Option<InputState>,
    /// The last seq read; forward reads start after it.
    cursor: u64,
    /// The epoch of the run the cursor belongs to.
    epoch: Option<Epoch>,
    /// The launch the input was created for.
    launch: Option<LaunchId>,
    back: usize,
    forward: usize,
}

impl Tracker {
    pub(super) fn new(id: InputId) -> Tracker {
        Tracker {
            id,
            state: None,
            cursor: 0,
            epoch: None,
            launch: None,
            back: BACK_LIMIT,
            forward: FORWARD_LIMIT,
        }
    }

    /// The input's state as last read, if it was found.
    pub(super) fn state(&self) -> Option<InputState> {
        self.state
    }

    /// The new state `e` gives this input, if it is one of its `input_state_changed`.
    fn changed(&self, e: &EventEnvelope) -> Option<InputState> {
        (e.kind.as_str() == "input_state_changed")
            .then(|| serde_json::from_str::<Changed>(e.payload.get()).ok())
            .flatten()
            .filter(|c| c.input_id == self.id)
            .map(|c| c.to)
    }

    /// This input's launch and initial state, if `e` is its `input_created`.
    fn created(&self, e: &EventEnvelope) -> Option<(Option<LaunchId>, InputState)> {
        (e.kind.as_str() == "input_created")
            .then(|| serde_json::from_str::<Created>(e.payload.get()).ok())
            .flatten()
            .filter(|c| c.input_id == self.id)
            .map(|c| {
                let state = match c.initial_state {
                    InputInitialState::Queued => InputState::Queued,
                    InputInitialState::Sending => InputState::Sending,
                };
                (c.launch_id, state)
            })
    }
}

impl Client<'_> {
    /// W1: the input phase, then the turn phase, against the cutoff `at`. `used` is set at
    /// every usable read (W3).
    pub(super) fn input_turn(
        &self,
        at: Instant,
        t: ThreadId,
        tr: &mut Tracker,
        used: &Cell<bool>,
        idle: &dyn Fn(&ThreadSummary) -> Option<Result<(), End>>,
    ) -> Result<ThreadSummary, End> {
        poll_until_with(&Cell::new(at), self.period, self.now, || {
            match self.observe(at, t, tr, used) {
                Err(e) => Some(Err(e)),
                Ok(InputState::Queued | InputState::Sending | InputState::Sent) => None,
                Ok(InputState::Acked) => Some(Ok(())),
                Ok(InputState::Unconfirmed) => Some(Err(End::Fail(
                    "the input ended `unconfirmed`: the owner decides with `chaldea input resolve`"
                        .to_owned(),
                ))),
                Ok(s) => Some(Err(End::Fail(format!("the input ended `{}`", wire(&s))))),
            }
        })
        .unwrap_or(Err(End::Timeout))?;
        let launch = tr.launch;
        self.summary_until(at, t, false, None, &|s| {
            used.set(true);
            // Another launch is current (the input's exited, a resume started): its `idle` is
            // not the end of this input's turn.
            if launch.is_some() && s.launch.as_ref().map(|l| l.launch_id) != launch {
                return Some(Err(End::Fail(NOT_CURRENT.to_owned())));
            }
            idle(s)
        })
    }

    /// One observation of the input: the backward scan until it is found, then forward reads
    /// from the cursor to the head.
    fn observe(
        &self,
        at: Instant,
        t: ThreadId,
        tr: &mut Tracker,
        used: &Cell<bool>,
    ) -> Result<InputState, End> {
        let Some(mut state) = tr.state else {
            return self.scan_back(at, t, tr, used);
        };
        let stream = StreamId::Thread(t);
        loop {
            let path = format!(
                "/api/events?stream_id={stream}&after_seq={}&limit={}",
                tr.cursor, tr.forward
            );
            let resp = match self.events(at, &path) {
                Err(End::TooLarge) if tr.forward > 1 => {
                    tr.forward /= 2;
                    continue;
                }
                r => r?,
            };
            used.set(true);
            let (events, has_more) = match resp {
                EventsResponse::Replay {
                    stream_id,
                    epoch,
                    events,
                    has_more,
                    ..
                } if stream_id == stream && tr.epoch.as_ref() == Some(&epoch) => (events, has_more),
                EventsResponse::Replay { stream_id, .. } if stream_id != stream => {
                    return Err(End::Fail(format!("the daemon answered for {stream_id}")));
                }
                // A snapshot (the cursor fell behind the replay bounds) or another run's
                // epoch: the cursor means nothing now, so the scan starts again at the head.
                _ => return self.scan_back(at, t, tr, used),
            };
            for e in &events {
                if let Some(to) = tr.changed(e) {
                    state = to;
                }
                tr.cursor = tr.cursor.max(e.seq);
            }
            tr.state = Some(state);
            if !has_more || events.is_empty() {
                return Ok(state);
            }
        }
    }

    /// The backward scan from the head to the input's `input_created`: its newest state on the
    /// way, else its initial one. The first page's head is the cursor.
    fn scan_back(
        &self,
        at: Instant,
        t: ThreadId,
        tr: &mut Tracker,
        used: &Cell<bool>,
    ) -> Result<InputState, End> {
        let stream = StreamId::Thread(t);
        let mut before = MAX_SAFE_INTEGER;
        let mut newest: Option<InputState> = None;
        let mut first = true;
        loop {
            let path = format!(
                "/api/events?stream_id={stream}&before_seq={before}&limit={}",
                tr.back
            );
            let resp = match self.events(at, &path) {
                Err(End::TooLarge) if tr.back > 1 => {
                    tr.back /= 2;
                    continue;
                }
                r => r?,
            };
            used.set(true);
            let EventsResponse::Replay {
                stream_id,
                epoch,
                mut events,
                head_seq,
                has_more_before,
                ..
            } = resp
            else {
                return Err(End::Fail(
                    "the daemon answered a backward read with a snapshot".to_owned(),
                ));
            };
            if stream_id != stream {
                return Err(End::Fail(format!("the daemon answered for {stream_id}")));
            }
            if first {
                tr.cursor = head_seq;
                tr.epoch = Some(epoch);
                first = false;
            } else if tr.epoch.as_ref() != Some(&epoch) {
                // The history was reset between pages: start again at the head.
                before = MAX_SAFE_INTEGER;
                newest = None;
                first = true;
                continue;
            }
            events.sort_by_key(|e| std::cmp::Reverse(e.seq));
            for e in &events {
                if newest.is_none() {
                    newest = tr.changed(e);
                }
                if let Some((launch, initial)) = tr.created(e) {
                    tr.launch = launch;
                    let state = newest.unwrap_or(initial);
                    tr.state = Some(state);
                    return Ok(state);
                }
                if e.kind.as_str() == "launch_reserved" {
                    return Err(End::Fail(NOT_CURRENT.to_owned()));
                }
            }
            match events.last() {
                Some(lowest) if has_more_before => before = lowest.seq,
                _ => return Err(End::Fail(NOT_CURRENT.to_owned())),
            }
        }
    }

    /// One `GET /api/events` page, polled on 408 and 503 as the wait's summary reads are.
    fn events(&self, at: Instant, path: &str) -> Result<EventsResponse, End> {
        self.exchange_in(at, &Req::Get(path), false, None, &mut |r| match r.status {
            408 | 503 => None,
            200 => Some(
                serde_json::from_slice::<EventsResponse>(&r.body)
                    .map_err(|e| End::Fail(format!("the events page is not readable: {e}"))),
            ),
            404 => Some(Err(End::Fail("no such thread or not readable".to_owned()))),
            s => Some(Err(End::Fail(format!(
                "the daemon answered the events read with {s} {}",
                code_name(&r)
            )))),
        })
    }
}
