//! `chaldea wait <thread> --until task`'s report read (`docs/design/o1-orchestration.md` D4):
//! once a poll shows a task outcome, the thread snapshot decides the match, and the newest
//! `task_set` at or below its `as_of_seq`, in its epoch, is the report. The read has its own
//! cutoff, independent of the wait's `--timeout`.

use std::time::Duration;

use chaldea_core::event::{EventEnvelope, TypedEvent};
use chaldea_core::ids::{Epoch, StreamId, ThreadId};
use chaldea_core::state::TurnState;
use chaldea_core::sync::{EventsResponse, StreamSnapshot, ThreadSnapshot, ThreadSummary};

use super::input_wait::summary_of;
use super::inspect::{SNAPSHOT_MAX_BODY, snapshot_path};
use super::preview::FIRST_LIMIT;
use super::{Client, End, Req, code_name, task_outcome};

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
    /// The report could not be read: why.
    Unavailable(String),
}

/// A snapshot read's fields the report needs.
struct Snap {
    epoch: Epoch,
    as_of_seq: u64,
    snapshot: Box<ThreadSnapshot>,
}

fn snap_of(body: &[u8]) -> Result<Snap, String> {
    match serde_json::from_slice::<EventsResponse>(body) {
        Ok(EventsResponse::Snapshot {
            epoch,
            snapshot: StreamSnapshot::Thread(snapshot),
            as_of_seq,
            ..
        }) => Ok(Snap {
            epoch,
            as_of_seq,
            snapshot,
        }),
        Ok(_) => Err("the daemon answered the snapshot read with a page".to_owned()),
        Err(e) => Err(format!("the snapshot is not readable: {e}")),
    }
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
    /// The report read for thread `t`.
    pub(super) fn task_report(&self, t: ThreadId) -> Report {
        let cutoff = self.cutoff(REPORT_CUTOFF);
        let path = snapshot_path(t);
        let read = self.exchange(
            cutoff,
            &Req::GetUpTo(&path, SNAPSHOT_MAX_BODY),
            true,
            &mut |r| match r.status {
                408 | 503 => None,
                200 => Some(snap_of(&r.body).map_err(End::Fail)),
                404 => Some(Err(End::Fail("no such thread or not readable".to_owned()))),
                s => Some(Err(End::Fail(format!(
                    "the daemon answered the snapshot read with {s} {}",
                    code_name(&r)
                )))),
            },
        );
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
        let recent = snap
            .snapshot
            .recent_events
            .iter()
            .filter(|e| e.seq <= snap.as_of_seq);
        let found = match newest(recent) {
            Ok(Some(r)) => Ok(r),
            Ok(None) => self.before(cutoff, t, &snap.epoch, snap.as_of_seq),
            Err(m) => Err(m),
        };
        match found {
            Ok(r) => Report::Matched(summary_of(&snap.snapshot), r),
            Err(m) => Report::Unavailable(m),
        }
    }

    /// The newest `task_set` below `as_of_seq + 1`, paged backward in `epoch`.
    fn before(
        &self,
        cutoff: std::time::Instant,
        t: ThreadId,
        epoch: &Epoch,
        as_of_seq: u64,
    ) -> Result<Option<String>, String> {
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
            if let Some(r) = newest(events.iter())? {
                return Ok(r);
            }
            match events.iter().map(|e| e.seq).min() {
                Some(lowest) if has_more_before => before = lowest,
                _ => return Err("the history holds no task_set".to_owned()),
            }
        }
    }
}
