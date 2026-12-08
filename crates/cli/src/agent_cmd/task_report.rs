//! `chaldea wait <thread> --until task`'s report read (`docs/design/o1-orchestration.md` D4):
//! once a poll shows a task outcome, the thread snapshot decides the match, and the newest
//! `task_set` at or below its `as_of_seq`, in its epoch, is the report. The read has its own
//! cutoff, independent of the wait's `--timeout`.
//!
//! With `--input <id>` (`docs/design/r2-role-tag.md` D5) the report counts only when it was
//! made after that input: the pages are read backward from `as_of_seq + 1` down to the input's
//! `input_created`, and only a `task_set` above it is the report.

use std::time::Duration;

use chaldea_core::event::{EventEnvelope, TypedEvent};
use chaldea_core::ids::{Epoch, InputId, StreamId, ThreadId};
use chaldea_core::state::TurnState;
use chaldea_core::sync::{EventsResponse, ThreadSummary};

use super::input_wait::summary_of;
use super::preview::FIRST_LIMIT;
use super::{Client, End, task_outcome};

/// The report read's cutoff: the snapshot and any backward pages.
pub(super) const REPORT_CUTOFF: Duration = Duration::from_secs(10);

/// What the report read found.
#[derive(Debug)]
pub(super) enum Report {
    /// The snapshot's summary, with its task outcome, and the summary of its `task_set`
    /// (`None` for a `task_set` without one).
    Matched(ThreadSummary, Option<String>),
    /// The snapshot shows no task outcome any more, but `needs-owner` holds on it: its
    /// summary, matched without a report.
    NeedsOwner(ThreadSummary),
    /// The snapshot shows neither a task outcome nor `needs-owner`: the wait polls on.
    NoLonger,
    /// The snapshot's summary, with its task outcome, whose newest `task_set` was made before
    /// the input (`--input` only).
    Stale(ThreadSummary),
    /// The thread's history holds no `input_created` of the input (`--input` only).
    InputNotFound,
    /// The report could not be read: why.
    Unavailable(String),
}

/// What a page walk's visitor decided.
enum Step<R> {
    /// The walk ends with this.
    Done(R),
    /// Read the next page down.
    Next,
}

/// A report read past an input: the `task_set` above it, or none.
enum After {
    Fresh(Option<String>),
    Stale,
}

/// The payload member an `input_created` is matched on.
#[derive(serde::Deserialize)]
struct InputOf {
    input_id: InputId,
}

/// The newest `task_set` among `events`: `Some(summary)` when there is one.
fn newest<'a>(
    events: impl Iterator<Item = &'a EventEnvelope>,
) -> Result<Option<Option<String>>, String> {
    let Some(e) = events
        .filter(|e| e.kind.as_str() == "task_set")
        .max_by_key(|e| e.seq)
    else {
        return Ok(None);
    };
    match TypedEvent::decode(e) {
        Ok(TypedEvent::TaskSet(t)) => Ok(Some(t.summary)),
        _ => Err(format!("the task_set at seq {} is not readable", e.seq)),
    }
}

fn reason(e: End) -> String {
    match e {
        End::Timeout => format!(
            "the read did not finish within {}s",
            REPORT_CUTOFF.as_secs()
        ),
        End::Fail(m) => m,
        End::TooLarge => "an event is larger than the client reads".to_owned(),
        End::Restarted => "the daemon restarted during the read".to_owned(),
        End::Stopped => "the daemon stopped during the read".to_owned(),
        End::Unverified => super::UNVERIFIED.to_owned(),
    }
}

impl Client<'_> {
    /// The report read for thread `t`; with `input`, the report made after that input.
    pub(super) fn task_report(&self, t: ThreadId, input: Option<InputId>) -> Report {
        let cutoff = self.cutoff(REPORT_CUTOFF);
        let read = self.snapshot_until(cutoff, t, true, &mut |s| Some(Ok(s)));
        let snap = match read {
            Ok(s) => s,
            Err(e) => return Report::Unavailable(reason(e)),
        };
        if !task_outcome(snap.snapshot.thread.task_state) {
            let th = &snap.snapshot.thread;
            return if !th.attention.is_empty() || th.turn_state == TurnState::AwaitingApproval {
                Report::NeedsOwner(summary_of(&snap.snapshot))
            } else {
                Report::NoLonger
            };
        }
        let summary = summary_of(&snap.snapshot);
        if let Some(id) = input {
            // Paged even when the recent events hold a `task_set`: the input must be found
            // below it.
            return match self.after(cutoff, t, &snap.epoch, snap.as_of_seq, id) {
                Ok(Some(After::Fresh(r))) => Report::Matched(summary, r),
                Ok(Some(After::Stale)) => Report::Stale(summary),
                Ok(None) => Report::InputNotFound,
                Err(m) => Report::Unavailable(m),
            };
        }
        let recent = snap
            .snapshot
            .recent_events
            .iter()
            .filter(|e| e.seq <= snap.as_of_seq);
        let found = match newest(recent) {
            Ok(Some(r)) => Ok(r),
            Ok(None) => self
                .walk(cutoff, t, &snap.epoch, snap.as_of_seq, |events| {
                    Ok(newest(events.iter())?.map_or(Step::Next, Step::Done))
                })
                .and_then(|r| r.ok_or_else(|| "the history holds no task_set".to_owned())),
            Err(m) => Err(m),
        };
        match found {
            Ok(r) => Report::Matched(summary, r),
            Err(m) => Report::Unavailable(m),
        }
    }

    /// The newest `task_set` above input `id`'s `input_created`, at or below `as_of_seq`, in
    /// `epoch`: `None` when the history holds no such `input_created`.
    fn after(
        &self,
        cutoff: std::time::Instant,
        t: ThreadId,
        epoch: &Epoch,
        as_of_seq: u64,
        id: InputId,
    ) -> Result<Option<After>, String> {
        // The newest `task_set` met so far, all of them above the pages still to read.
        let mut fresh: Option<Option<String>> = None;
        self.walk(cutoff, t, epoch, as_of_seq, |events| {
            let mut down: Vec<&EventEnvelope> = events.iter().collect();
            down.sort_by_key(|e| std::cmp::Reverse(e.seq));
            for e in down {
                match e.kind.as_str() {
                    "task_set" if fresh.is_none() => {
                        fresh = newest(std::iter::once(e))?;
                    }
                    "input_created" => {
                        let of: InputOf = serde_json::from_str(e.payload.get()).map_err(|_| {
                            format!("the input_created at seq {} is not readable", e.seq)
                        })?;
                        if of.input_id == id {
                            return Ok(Step::Done(fresh.take().map_or(After::Stale, After::Fresh)));
                        }
                    }
                    _ => {}
                }
            }
            Ok(Step::Next)
        })
    }

    /// Backward pages of thread `t` below `as_of_seq + 1`, in `epoch`, each given to `visit`
    /// until it is done: `None` once the stream's start is read.
    fn walk<R>(
        &self,
        cutoff: std::time::Instant,
        t: ThreadId,
        epoch: &Epoch,
        as_of_seq: u64,
        mut visit: impl FnMut(&[EventEnvelope]) -> Result<Step<R>, String>,
    ) -> Result<Option<R>, String> {
        let stream = StreamId::Thread(t);
        let mut before = as_of_seq.saturating_add(1);
        let mut limit = FIRST_LIMIT;
        loop {
            let resp = match self.page(cutoff, None, stream, before, limit) {
                Ok(r) => r,
                Err(End::TooLarge) if limit > 1 => {
                    limit /= 2;
                    continue;
                }
                Err(e) => return Err(reason(e)),
            };
            let EventsResponse::Replay {
                stream_id,
                epoch: page_epoch,
                events,
                has_more_before,
                ..
            } = resp
            else {
                return Err("the daemon answered the events read with a snapshot".to_owned());
            };
            if stream_id != stream {
                return Err(format!("the daemon answered for {stream_id}"));
            }
            if &page_epoch != epoch {
                return Err("the history was reset (its epoch changed)".to_owned());
            }
            if let Step::Done(r) = visit(&events)? {
                return Ok(Some(r));
            }
            match events.iter().map(|e| e.seq).min() {
                Some(lowest) if has_more_before => before = lowest,
                _ => return Ok(None),
            }
        }
    }
}
