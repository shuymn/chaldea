//! `wait --input` (`docs/design/wait-turn.md` W1, W3) against a stub that serves the thread
//! summary and backward and forward pages of a scripted thread stream, as the daemon's
//! `GET /api/events` does.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chaldea_core::ids::{InputId, LaunchId};
use chaldea_core::state::{ProcessState, TurnState};
use chaldea_daemon::lifecycle::ExitCode;
use serde_json::{Value, json};

use super::{L, LONG, Reply, Seen, Stub, T, Until, ok, run, running, summary};

const MAX: u64 = 9_007_199_254_740_991;
const ID: InputId = InputId::from_u128(0x10);
const OTHER_INPUT: InputId = InputId::from_u128(0x11);
/// A `tool_activity` payload's `input` and `output` sizes: 4 such events are within the
/// client's 1 MiB body limit, 8 are over it.
const BIG: usize = 64 * 1024;

fn env(seq: u64, kind: &str, launch: Option<LaunchId>, payload: Value) -> Value {
    let at = format!("2026-12-04T00:00:{:02}.{:03}Z", seq / 1000 % 60, seq % 1000);
    let mut e = json!({
        "stream_id": format!("thread:{T}"),
        "seq": seq,
        "event_id": uuid::Uuid::from_u128(u128::from(seq)),
        "schema_version": 1,
        "idempotency_key": format!("k:{seq}"),
        "kind": kind,
        "thread_id": T,
        "launch_id": launch,
        "command_id": null,
        "source": { "kind": "daemon", "agent": null, "cli_version": null, "transcript": null },
        "occurred_at": at,
        "recorded_at": at,
    });
    e["payload"] = payload;
    e
}

/// One event to append: its kind and payload.
type Ev = (&'static str, Value);

fn reserved() -> Ev {
    (
        "launch_reserved",
        json!({ "launch_id": L, "expected_previous": null, "agent": "claude",
                "argv_digest": "d", "manual": false, "worktree_id": null }),
    )
}

fn created(id: InputId) -> Ev {
    (
        "input_created",
        json!({ "input_id": id, "launch_id": L, "initial_state": "queued" }),
    )
}

fn changed(id: InputId, from: &str, to: &str) -> Ev {
    (
        "input_state_changed",
        json!({ "input_id": id, "from": from, "to": to, "reason": "x", "by": null }),
    )
}

fn pad() -> Ev {
    ("assistant_message", json!({ "text": "x" }))
}

fn big() -> Ev {
    (
        "tool_activity",
        json!({ "input": "i".repeat(BIG), "output": "o".repeat(BIG) }),
    )
}

/// The `limit` and either `before_seq` (`Back`) or `after_seq` (`Forward`) of a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Page {
    Back(u64, usize),
    Forward(u64, usize),
}

fn page_of(path: &str) -> Page {
    let q = path.split_once('?').unwrap().1;
    let get = |k: &str| {
        q.split('&')
            .find_map(|kv| kv.strip_prefix(&format!("{k}=")))
            .map(str::to_owned)
    };
    assert_eq!(get("stream_id").unwrap(), format!("thread:{T}"));
    let limit = get("limit").unwrap().parse().unwrap();
    match (get("before_seq"), get("after_seq")) {
        (Some(b), None) => Page::Back(b.parse().unwrap(), limit),
        (None, Some(a)) => Page::Forward(a.parse().unwrap(), limit),
        other => panic!("{other:?}"),
    }
}

/// Answers a forward read `n` (from 0) in place of the stream's page.
type Hook = Box<dyn Fn(usize) -> Option<Reply> + Send + Sync>;

/// The stub daemon: the stream as it stands, the events appended before each forward read,
/// and the summaries answered in order (the last one repeated).
struct Sim {
    stream: Vec<Ev>,
    /// `appends[n]` is appended before forward read `n` answers.
    appends: Vec<Vec<Ev>>,
    summaries: Vec<String>,
    hook: Hook,
}

impl Sim {
    fn new(stream: Vec<Ev>, appends: Vec<Vec<Ev>>, summaries: Vec<String>) -> Sim {
        Sim {
            stream,
            appends,
            summaries,
            hook: Box::new(|_| None),
        }
    }

    fn start(self) -> Stub {
        let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let push = |all: &mut Vec<Value>, (kind, p): Ev| {
            let seq = all.len() as u64 + 1;
            all.push(env(seq, kind, Some(L), p));
        };
        for e in self.stream {
            push(&mut events.lock().unwrap(), e);
        }
        let forwards = AtomicUsize::new(0);
        let summaries = AtomicUsize::new(0);
        let appends = Mutex::new(self.appends);
        let (list, hook) = (self.summaries, self.hook);
        Stub::serve(500, move |req: &Seen| {
            if req.path.starts_with("/api/threads/") {
                let n = summaries.fetch_add(1, Ordering::SeqCst);
                return ok(list[n.min(list.len() - 1)].clone());
            }
            let mut all = events.lock().unwrap();
            let page = page_of(&req.path);
            if let Page::Forward(..) = page {
                let n = forwards.fetch_add(1, Ordering::SeqCst);
                let mut a = appends.lock().unwrap();
                if n < a.len() {
                    for e in std::mem::take(&mut a[n]) {
                        push(&mut all, e);
                    }
                }
                if let Some(r) = hook(n) {
                    return r;
                }
            }
            let seq = |e: &Value| e["seq"].as_u64().unwrap();
            let (events, has_more, has_more_before): (Vec<&Value>, bool, bool) = match page {
                Page::Back(before, limit) => {
                    let below: Vec<&Value> = all.iter().filter(|e| seq(e) < before).collect();
                    let from = below.len().saturating_sub(limit);
                    (below[from..].to_vec(), false, from > 0)
                }
                Page::Forward(after, limit) => {
                    let above: Vec<&Value> = all.iter().filter(|e| seq(e) > after).collect();
                    let n = above.len().min(limit);
                    (above[..n].to_vec(), above.len() > n, true)
                }
            };
            ok(json!({
                "mode": "replay",
                "stream_id": format!("thread:{T}"),
                "epoch": "ep-1",
                "events": events,
                "head_seq": all.len(),
                "has_more": has_more,
                "has_more_before": has_more_before,
            })
            .to_string())
        })
    }
}

fn pages(stub: &Stub) -> Vec<Page> {
    stub.seen()
        .iter()
        .filter(|s| s.path.starts_with("/api/events?"))
        .map(|s| page_of(&s.path))
        .collect()
}

fn summaries_read(stub: &Stub) -> usize {
    stub.seen()
        .iter()
        .filter(|s| s.path.starts_with("/api/threads/"))
        .count()
}

fn idle() -> String {
    summary(
        ProcessState::Running,
        TurnState::Idle,
        0,
        Some((L, None, false)),
    )
}

fn exited() -> String {
    summary(
        ProcessState::Exited,
        TurnState::Idle,
        0,
        Some((L, Some(chaldea_core::payload::ExitReason::Exit), true)),
    )
}

fn waiting(
    timeout: Duration,
) -> impl FnOnce(&super::Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode {
    move |c, o, e| c.wait(T, Until::Idle, Some(ID), timeout, o, e)
}

/// W1: the input `queued` (its `initial_state`, no change yet) then `sending`, with the
/// summary `idle` all along, keeps the wait in the input phase; `acked` moves it to the turn
/// phase, which returns at the turn's `idle`.
#[test]
fn wait_input() {
    let sim = Sim::new(
        vec![reserved(), pad(), created(ID)],
        vec![
            vec![],
            vec![changed(ID, "queued", "sending")],
            vec![pad()],
            vec![changed(ID, "sending", "acked")],
        ],
        vec![running(), idle()],
    );
    let stub = sim.start();
    let (code, out, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(out.trim(), idle());
    let p = pages(&stub);
    assert_eq!(p[0], Page::Back(MAX, 16));
    assert_eq!(
        p[1],
        Page::Forward(3, 64),
        "the cursor is the first page's head"
    );
    assert_eq!(p.len(), 5, "polled while queued and sending: {p:?}");
    assert_eq!(summaries_read(&stub), 2, "no summary before the ack");

    // Each other end of the input: exit 1 naming it, no summary read.
    for (to, says) in [
        ("rejected", "the input ended `rejected`"),
        ("cancelled", "the input ended `cancelled`"),
        ("dismissed", "the input ended `dismissed`"),
        ("unconfirmed", "`chaldea input resolve`"),
    ] {
        let sim = Sim::new(
            vec![reserved(), created(ID)],
            vec![vec![changed(ID, "queued", to)]],
            vec![idle()],
        );
        let stub = sim.start();
        let (code, out, err) = run(&stub, waiting(LONG));
        assert_eq!(code, ExitCode::Failed, "{to}");
        assert!(out.is_empty());
        assert!(err.contains(says), "{to}: {err}");
        assert_eq!(summaries_read(&stub), 0);
    }

    // Another input's events, then the launch's `launch_reserved`: not this launch's input.
    let sim = Sim::new(
        vec![
            created(ID),
            reserved(),
            created(OTHER_INPUT),
            changed(OTHER_INPUT, "queued", "acked"),
        ],
        vec![],
        vec![idle()],
    );
    let stub = sim.start();
    let (code, _, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Failed);
    assert!(
        err.contains("the input is not one of this thread's current launch"),
        "{err}"
    );

    // Acked on launch L, then another launch is current and `idle` (L exited, a resume
    // started between polls): not this launch's turn, exit 1.
    let sim = Sim::new(
        vec![reserved(), created(ID), changed(ID, "queued", "acked")],
        vec![],
        vec![summary(
            ProcessState::Running,
            TurnState::Idle,
            0,
            Some((super::OTHER, None, false)),
        )],
    );
    let stub = sim.start();
    let (code, out, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Failed);
    assert!(out.is_empty());
    assert!(
        err.contains("the input is not one of this thread's current launch"),
        "{err}"
    );

    // Acked, then the launch exited before an `idle`: exit 1.
    let sim = Sim::new(
        vec![reserved(), created(ID), changed(ID, "queued", "acked")],
        vec![],
        vec![running(), exited()],
    );
    let stub = sim.start();
    let (code, _, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Failed);
    assert!(err.contains("the launch exited"), "{err}");
}

/// W1's reads: the backward scan crosses pages and keeps the newest state it saw; a forward
/// read with `has_more` reads on at once from the last event's seq; a snapshot reply rescans
/// from the head; a body over the client's limit halves `limit`.
#[test]
fn wait_input_pages() {
    // `input_created` two pages below the head, its newest change (`acked`) on the first.
    let mut stream = vec![reserved(), created(ID)];
    stream.extend((0..20).map(|_| pad()));
    stream.push(changed(ID, "queued", "acked"));
    let sim = Sim::new(stream, vec![], vec![idle()]);
    let stub = sim.start();
    let (code, _, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(
        pages(&stub),
        [Page::Back(MAX, 16), Page::Back(8, 16)],
        "the second page starts below the first's lowest"
    );

    // 100 events then the ack after the cursor: two forward pages in one poll.
    let mut more: Vec<Ev> = (0..100).map(|_| pad()).collect();
    more.push(changed(ID, "queued", "acked"));
    let sim = Sim::new(vec![reserved(), created(ID)], vec![more], vec![idle()]);
    let stub = sim.start();
    let (code, _, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(
        pages(&stub),
        [
            Page::Back(MAX, 16),
            Page::Forward(2, 64),
            Page::Forward(66, 64)
        ]
    );

    // A snapshot reply to the second forward read: the scan starts again at the head.
    let mut sim = Sim::new(
        vec![reserved(), created(ID)],
        vec![vec![pad()], vec![changed(ID, "queued", "acked")]],
        vec![idle()],
    );
    sim.hook = Box::new(|n| {
        (n == 1).then(|| {
            ok(json!({
                "mode": "snapshot",
                "stream_id": format!("thread:{T}"),
                "epoch": "ep-1",
                "snapshot": { "stream": "host", "threads": [], "worktrees": [],
                              "surfaces": [], "raw_unknown_count": 0 },
                "as_of_seq": 4,
                "reason": "too_many_events",
            })
            .to_string())
        })
    });
    let stub = sim.start();
    let (code, _, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(
        pages(&stub),
        [
            Page::Back(MAX, 16),
            Page::Forward(2, 64),
            Page::Forward(3, 64),
            Page::Back(MAX, 16),
        ]
    );

    // Ten large events after the cursor: the forward limit halves until a page fits.
    let mut more: Vec<Ev> = (0..10).map(|_| big()).collect();
    more.push(changed(ID, "queued", "acked"));
    let sim = Sim::new(vec![reserved(), created(ID)], vec![more], vec![idle()]);
    let stub = sim.start();
    let (code, _, err) = run(&stub, waiting(LONG));
    assert_eq!(code, ExitCode::Ok, "{err}");
    let limits: Vec<usize> = pages(&stub)
        .iter()
        .filter_map(|p| match p {
            Page::Forward(_, l) => Some(*l),
            Page::Back(..) => None,
        })
        .collect();
    assert_eq!(&limits[..5], [64, 32, 16, 8, 4], "{limits:?}");
}

/// W1: an input `sent` but not acked, with the summary `idle` (the turn before the prompt),
/// keeps waiting; at the cutoff the line names `sent`.
#[test]
fn wait_input_sent_is_not_acked() {
    let sim = {
        let mut sim = Sim::new(
            vec![
                reserved(),
                created(ID),
                changed(ID, "queued", "sending"),
                changed(ID, "sending", "sent"),
            ],
            vec![],
            vec![idle()],
        );
        sim.hook = Box::new(|n| (n == 2).then(|| Reply::Late(60_000, 503, super::error("busy"))));
        sim
    };
    let stub = sim.start();
    let (code, out, err) = run(&stub, waiting(Duration::from_secs(30)));
    assert_eq!(code, ExitCode::Timeout, "{err}");
    assert!(out.is_empty(), "{out}");
    assert!(err.contains("(input sent))"), "{err}");
    assert_eq!(summaries_read(&stub), 0);
}

/// W3 for `--input`: at the cutoff, the line names the input and its state.
#[test]
fn wait_input_cutoff() {
    let mut sim = Sim::new(vec![reserved(), created(ID)], vec![], vec![idle()]);
    sim.hook = Box::new(|n| (n == 1).then(|| Reply::Late(60_000, 503, super::error("busy"))));
    let stub = sim.start();
    let (code, out, err) = run(&stub, waiting(Duration::from_secs(30)));
    assert_eq!(code, ExitCode::Timeout);
    assert!(out.is_empty());
    assert!(
        err.contains(&format!(
            "the wait's condition (the end of input {ID}'s turn (input queued)) was not reached within 30s"
        )),
        "{err}"
    );
}

/// `--input` goes with `--until idle` only.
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
        assert!(e.contains("`--input` waits for `--until idle` only"), "{e}");
    }
    for extra in [&["--input", id][..], &["--input", id, "--until", "idle"]] {
        let c = crate::check_args(&argv(extra)).unwrap();
        assert!(c.contains("input: Some("), "{c}");
    }
    let c = crate::check_args(&argv(&["--until", "needs-owner"])).unwrap();
    assert!(c.contains("until: Some(NeedsOwner)"), "{c}");
}
