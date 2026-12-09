//! `chaldea inspect <thread> [--json]` (C1 D2): the thread's snapshot from one
//! `GET /api/events` read through the `cursor_ahead` fallback, or its summary when the
//! snapshot is too large or not built in time, then the live screen of the launch read.

use std::cell::RefCell;
use std::fmt::Write as _;
use std::io::{self, Write};
use std::time::{Duration, Instant};

use chaldea_core::MAX_SAFE_INTEGER;
use chaldea_core::http::{ErrorBody, ErrorCode};
use chaldea_core::ids::{Epoch, LaunchId, StreamId, ThreadId};
use chaldea_core::state::AttentionCause;
use chaldea_core::sync::{
    EventsResponse, InspectOutput, ScreenResponse, StreamSnapshot, ThreadInfo, ThreadSnapshot,
};
use chaldea_daemon::lifecycle::ExitCode;

use super::{COMMAND_CUTOFF, Client, End, Req, ThreadRef, code_name, print, say, wire};

/// The cutoff of each of the three reads, above the daemon's 5 s read deadline so that its
/// own 408 arrives first.
const READ_CUTOFF: Duration = Duration::from_secs(15);
/// The snapshot read's body limit (the client's default stays 1 MiB).
pub(super) const SNAPSHOT_MAX_BODY: usize = 16 * 1024 * 1024;

fn error(code: ErrorCode) -> ErrorBody {
    ErrorBody {
        code,
        retry_after: None,
    }
}

/// The daemon's error body, or `internal` when it is not one.
fn daemon_error(body: &[u8]) -> ErrorBody {
    serde_json::from_slice(body).unwrap_or_else(|_| error(ErrorCode::Internal))
}

/// A client-side end as an error: over the limit, out of time, or anything else.
fn client_error(e: &End) -> ErrorBody {
    error(match e {
        End::TooLarge => ErrorCode::PayloadTooLarge,
        End::Timeout => ErrorCode::RequestTimeout,
        _ => ErrorCode::Internal,
    })
}

fn end_message(e: &End) -> String {
    match e {
        End::Fail(m) => m.clone(),
        End::Timeout => "the daemon did not answer in time".to_owned(),
        End::TooLarge => "the daemon's response is larger than the client reads".to_owned(),
        End::Restarted | End::Stopped | End::Unverified => "the read was interrupted".to_owned(),
    }
}

/// How the snapshot read ended.
enum SnapshotRead {
    Read(Box<ThreadSnapshot>),
    /// Too large or not in time: the summary is read instead.
    Fallback(ErrorBody),
    /// Any other failure, with its message.
    Failed(ErrorBody, String),
}

/// An attention cause: its kind, then its other fields as `name value`.
fn cause(c: &AttentionCause) -> String {
    let Ok(serde_json::Value::Object(m)) = serde_json::to_value(c) else {
        return String::new();
    };
    let mut s = m.get("kind").map(wire).unwrap_or_default();
    for (k, v) in m.iter().filter(|(k, _)| *k != "kind") {
        let _ = write!(s, " {k} {}", wire(v));
    }
    s
}

/// `s` with control characters escaped, so daemon text cannot drive the terminal.
fn visible(s: &str) -> String {
    let mut v = String::with_capacity(s.len());
    for c in s.chars() {
        if c.is_control() {
            v.extend(c.escape_default());
        } else {
            v.push(c);
        }
    }
    v
}

/// The last concrete failure a read retried past: what it reports when its cutoff passes.
#[derive(Default)]
struct Retried(RefCell<Option<Last>>);

enum Last {
    /// The daemon's `503` body.
    Daemon(ErrorBody),
    /// A connection refused, reset, or closed before the response was complete.
    Transport(String),
}

impl Retried {
    /// Notes a transport failure the read sent its request again after. Nothing else is
    /// noted: a timeout comes only at the cutoff, and a body over the limit ends the read.
    fn note(&self, e: &io::Error) {
        *self.0.borrow_mut() = Some(Last::Transport(format!("the request failed: {e}")));
    }

    fn busy(&self, body: &[u8]) {
        *self.0.borrow_mut() = Some(Last::Daemon(daemon_error(body)));
    }

    fn take(&self) -> Option<Last> {
        self.0.borrow_mut().take()
    }
}

/// The thread snapshot's read path: past the head, so the daemon answers with a snapshot
/// (`inspect`, and `wait --input`).
pub(super) fn snapshot_path(t: ThreadId) -> String {
    format!(
        "/api/events?stream_id={}&after_seq={MAX_SAFE_INTEGER}",
        StreamId::Thread(t)
    )
}

/// A thread snapshot with the epoch and `as_of_seq` it was read at.
pub(super) struct Snap {
    pub(super) epoch: Epoch,
    pub(super) as_of_seq: u64,
    pub(super) snapshot: Box<ThreadSnapshot>,
}

/// The thread snapshot in a `200` body of that read, or why there is none.
pub(super) fn decode_snapshot(body: &[u8]) -> Result<Snap, String> {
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

impl Client<'_> {
    /// Reads the thread snapshot until `decide` takes one (the waits' reader): 408 and 503
    /// read again; 404 and any other status end the read with their message.
    pub(super) fn snapshot_until<T>(
        &self,
        cutoff: Instant,
        t: ThreadId,
        daemon_required: bool,
        decide: &mut dyn FnMut(Snap) -> Option<Result<T, End>>,
    ) -> Result<T, End> {
        let path = snapshot_path(t);
        self.exchange(
            cutoff,
            &Req::GetUpTo(&path, SNAPSHOT_MAX_BODY),
            daemon_required,
            &mut |r| match r.status {
                408 | 503 => None,
                200 => match decode_snapshot(&r.body) {
                    Ok(s) => decide(s),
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

impl Client<'_> {
    fn snapshot_read(&self, t: ThreadId, within: Duration) -> SnapshotRead {
        let path = snapshot_path(t);
        let retried = Retried::default();
        let r = self.exchange_noting(
            self.cutoff(within),
            &Req::GetUpTo(&path, SNAPSHOT_MAX_BODY),
            true,
            None,
            &|e| retried.note(e),
            &mut |r| match r.status {
                503 => {
                    retried.busy(&r.body);
                    None
                }
                200 => Some(Ok(match decode_snapshot(&r.body) {
                    Ok(s) => SnapshotRead::Read(s.snapshot),
                    Err(m) => SnapshotRead::Failed(error(ErrorCode::Internal), m),
                })),
                408 => Some(Ok(SnapshotRead::Fallback(daemon_error(&r.body)))),
                404 => Some(Ok(SnapshotRead::Failed(
                    daemon_error(&r.body),
                    "no such thread or not readable".to_owned(),
                ))),
                s => Some(Ok(SnapshotRead::Failed(
                    daemon_error(&r.body),
                    format!("the daemon answered the snapshot read with {s}"),
                ))),
            },
        );
        match (r, retried.take()) {
            (Ok(read), _) => read,
            // Out of time after a busy answer: still not built in time.
            (Err(End::Timeout), Some(Last::Daemon(e))) => SnapshotRead::Fallback(e),
            (Err(End::Timeout), Some(Last::Transport(m))) => {
                SnapshotRead::Failed(error(ErrorCode::Internal), m)
            }
            (Err(e @ (End::TooLarge | End::Timeout)), _) => {
                SnapshotRead::Fallback(client_error(&e))
            }
            (Err(e), _) => SnapshotRead::Failed(client_error(&e), end_message(&e)),
        }
    }

    /// The screen, checked to be of launch `expected`.
    fn screen_read(
        &self,
        t: ThreadId,
        expected: Option<LaunchId>,
        within: Duration,
    ) -> Result<ScreenResponse, ErrorBody> {
        let path = format!("/api/threads/{t}/screen");
        let retried = Retried::default();
        let r = self.exchange_noting(
            self.cutoff(within),
            &Req::Get(&path),
            true,
            None,
            &|e| retried.note(e),
            &mut |r| match r.status {
                503 => {
                    retried.busy(&r.body);
                    None
                }
                200 => Some(Ok(serde_json::from_slice::<ScreenResponse>(&r.body)
                    .map_err(|_| error(ErrorCode::Internal)))),
                _ => Some(Ok(Err(daemon_error(&r.body)))),
            },
        );
        let screen = match (r, retried.take()) {
            (Ok(r), _) => r,
            (Err(End::Timeout), Some(Last::Daemon(e))) => Err(e),
            (Err(End::Timeout), Some(Last::Transport(_))) => Err(error(ErrorCode::Internal)),
            (Err(e), _) => Err(client_error(&e)),
        }?;
        if Some(screen.launch_id) == expected {
            Ok(screen)
        } else {
            Err(error(ErrorCode::LaunchChanged))
        }
    }

    /// `chaldea inspect`: 0 when the snapshot or the summary was read, 1 when neither was,
    /// 4 when the summary read ran out of time.
    pub(crate) fn inspect(
        &self,
        t: impl Into<ThreadRef>,
        json: bool,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        match self.resolve_listed(t.into(), self.cutoff(COMMAND_CUTOFF), true, err) {
            Ok((t, list_entry)) => self.inspect_within(t, list_entry, json, READ_CUTOFF, out, err),
            Err(code) => code,
        }
    }

    /// [`Client::inspect`] with `within` as each read's cutoff.
    pub(crate) fn inspect_within(
        &self,
        t: ThreadId,
        list_entry: Option<ThreadInfo>,
        json: bool,
        within: Duration,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        let mut o = InspectOutput {
            thread_id: t,
            snapshot: None,
            summary: None,
            screen: None,
            snapshot_error: None,
            screen_error: None,
            list_entry,
        };
        let launch: Option<LaunchId> = match self.snapshot_read(t, within) {
            SnapshotRead::Read(s) => {
                let l = s.launch.as_ref().map(|l| l.launch_id);
                o.snapshot = Some(*s);
                l
            }
            SnapshotRead::Failed(e, m) => {
                o.snapshot_error = Some(e);
                say(err, &m);
                return finish(&o, json, out, ExitCode::Failed);
            }
            SnapshotRead::Fallback(e) => {
                o.snapshot_error = Some(e);
                match self.summary(self.cutoff(within), t) {
                    Ok(s) => {
                        let l = s.launch.as_ref().map(|l| l.launch_id);
                        o.summary = Some(s);
                        l
                    }
                    Err(e) => {
                        say(err, &end_message(&e));
                        let code = if matches!(e, End::Timeout) {
                            ExitCode::Timeout
                        } else {
                            ExitCode::Failed
                        };
                        return finish(&o, json, out, code);
                    }
                }
            }
        };
        match self.screen_read(t, launch, within) {
            Ok(s) => o.screen = Some(s),
            Err(e) => o.screen_error = Some(e),
        }
        finish(&o, json, out, ExitCode::Ok)
    }
}

fn finish(o: &InspectOutput, json: bool, out: &mut dyn Write, code: ExitCode) -> ExitCode {
    if json {
        print(out, o);
    } else {
        // Empty when neither the snapshot nor the summary was read.
        let _ = out.write_all(plain(o).as_bytes());
    }
    code
}

/// The plain output: the state line, attention, launch, session, inputs, cards, and recent
/// events one per line, then the screen rows.
fn plain(o: &InspectOutput) -> String {
    let mut s = String::new();
    let (closed, process, turn, task) = match (&o.snapshot, &o.summary) {
        (Some(sn), _) => (
            sn.thread.closed,
            wire(&sn.thread.process_state),
            wire(&sn.thread.turn_state),
            wire(&sn.thread.task_state),
        ),
        (None, Some(su)) => (
            su.closed,
            wire(&su.process_state),
            wire(&su.turn_state),
            wire(&su.task_state),
        ),
        (None, None) => return s,
    };
    let closed = if closed { ", closed" } else { "" };
    let _ = writeln!(
        s,
        "thread {}: process {process}, turn {turn}, task {task}{closed}",
        o.thread_id
    );
    let launch = o.snapshot.as_ref().map_or_else(
        || o.summary.as_ref().and_then(|x| x.launch.as_ref()),
        |x| x.launch.as_ref(),
    );
    match &o.snapshot {
        Some(sn) => {
            if sn.thread.attention.is_empty() {
                s.push_str("attention: none\n");
            } else {
                let causes: Vec<String> = sn.thread.attention.iter().map(cause).collect();
                let _ = writeln!(s, "attention: {}", visible(&causes.join(", ")));
            }
        }
        None => {
            let n = o.summary.as_ref().map_or(0, |x| x.attention_count);
            let _ = writeln!(s, "attention: {n} cause(s)");
        }
    }
    match launch {
        Some(l) => {
            let pid = l.pid.map_or_else(|| "-".to_owned(), |p| p.to_string());
            let state = l.exit_reason.map_or_else(
                || "not exited".to_owned(),
                |r| format!("exited ({})", wire(&r)),
            );
            let death = if l.death_confirmed {
                ", death confirmed"
            } else {
                ""
            };
            let _ = writeln!(s, "launch: {} pid {pid}, {state}{death}", l.launch_id);
        }
        None => s.push_str("launch: none\n"),
    }
    match &o.snapshot {
        Some(sn) => {
            match &sn.session {
                Some(x) => {
                    let _ = writeln!(s, "session: {}", visible(&x.session_id));
                }
                None => s.push_str("session: none\n"),
            }
            let _ = writeln!(s, "inputs: {}", sn.inputs.len());
            for i in &sn.inputs {
                let _ = writeln!(
                    s,
                    "  {} {} by {}",
                    i.input_id,
                    wire(&i.state),
                    visible(&wire(&i.created_by))
                );
            }
            let _ = writeln!(s, "cards: {}", sn.open_approvals.len());
            for c in &sn.open_approvals {
                let _ = writeln!(s, "  {} {}", c.approval_id, visible(&c.tool_name));
            }
            let _ = writeln!(s, "recent events: {}", sn.recent_events.len());
            for e in &sn.recent_events {
                let _ = writeln!(s, "  {} {}", e.seq, visible(&wire(&e.kind)));
            }
        }
        None => {
            let why = o
                .snapshot_error
                .as_ref()
                .map_or_else(String::new, |e| wire(&e.code));
            let _ = writeln!(
                s,
                "The snapshot could not be read ({why}): attention causes, the session, inputs, cards, and recent events are not shown."
            );
        }
    }
    match (&o.screen, &o.screen_error) {
        (Some(sc), _) => {
            let truncated = if sc.truncated { ", truncated" } else { "" };
            let _ = writeln!(
                s,
                "screen: {}x{}, cursor {},{}{truncated}",
                sc.cols, sc.rows, sc.cursor.row, sc.cursor.col
            );
            for l in &sc.lines {
                let _ = writeln!(s, "| {}", visible(l));
            }
        }
        (None, e) => {
            let why = e.as_ref().map_or_else(String::new, |e| wire(&e.code));
            let _ = writeln!(s, "screen: not read ({why})");
        }
    }
    s
}
