//! The agent commands against a stub server on `127.0.0.1` that answers each connection from
//! a script and records every request (design §6: `agent_cmd::tests`).

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chaldea_core::adapter::HostOs;
use chaldea_core::command::{LaunchOutcome, ResumeResult, StopOutcome, StopResult};
use chaldea_core::ids::{LaunchId, ThreadId};
use chaldea_core::payload::ExitReason;
use chaldea_core::state::{ProcessState, TaskState, TurnState};
use chaldea_core::sync::{LaunchInfo, ThreadSummary};
use chaldea_daemon::lifecycle::ExitCode;

use super::{Client, Found, Until};

const T: ThreadId = ThreadId::from_u128(0x7);
const L: LaunchId = LaunchId::from_u128(0x1);
const OTHER: LaunchId = LaunchId::from_u128(0x2);
/// The stub's serving `instance`.
const RUN: &str = "run-1";

/// One request as the stub read it.
#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    body: serde_json::Value,
}

/// How the stub answers one connection.
enum Reply {
    /// A status and a JSON body.
    Json(u16, String),
    /// Moves the test clock forward by `ms`, then answers.
    Late(u64, u16, String),
    /// Closes the connection without a response.
    Eof,
    /// Answers nothing until the test releases it (or 20 s).
    Hold(mpsc::Receiver<()>),
    /// A head with this status and `Content-Length`, then the end of the connection.
    Head(u16, usize),
    /// Moves the test clock forward by `ms`, then answers with the inner reply.
    After(u64, Box<Reply>),
}

/// The stub server and the test clock (real time plus a skew the stub can add).
struct Stub {
    port: u16,
    seen: Arc<Mutex<Vec<Seen>>>,
    skew: Arc<AtomicU64>,
    /// Set on drop: the listener thread returns at its next connection.
    stop: Arc<AtomicBool>,
}

impl Drop for Stub {
    /// Stops the listener thread: sets `stop`, then wakes its `accept` with one connection.
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = std::net::TcpStream::connect(("127.0.0.1", self.port));
    }
}

impl Stub {
    fn start(script: Vec<Reply>) -> Stub {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let skew = Arc::new(AtomicU64::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (s, k, st) = (seen.clone(), skew.clone(), stop.clone());
        std::thread::spawn(move || {
            for reply in script {
                let Ok((mut c, _)) = listener.accept() else {
                    return;
                };
                if st.load(Ordering::SeqCst) {
                    return;
                }
                if let Some(req) = read_request(&mut c) {
                    s.lock().unwrap().push(req);
                }
                answer(&mut c, reply, &k);
            }
        });
        Stub {
            port,
            seen,
            skew,
            stop,
        }
    }

    /// A stub that answers each of up to `max` connections with `handler` of its request.
    fn serve(max: usize, handler: impl Fn(&Seen) -> Reply + Send + 'static) -> Stub {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let skew = Arc::new(AtomicU64::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (s, k, st) = (seen.clone(), skew.clone(), stop.clone());
        std::thread::spawn(move || {
            for _ in 0..max {
                let Ok((mut c, _)) = listener.accept() else {
                    return;
                };
                if st.load(Ordering::SeqCst) {
                    return;
                }
                let Some(req) = read_request(&mut c) else {
                    continue;
                };
                let reply = handler(&req);
                s.lock().unwrap().push(req);
                answer(&mut c, reply, &k);
            }
        });
        Stub {
            port,
            seen,
            skew,
            stop,
        }
    }

    fn now(&self) -> impl Fn() -> Instant + '_ {
        || Instant::now() + Duration::from_millis(self.skew.load(Ordering::SeqCst))
    }

    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    fn posts(&self) -> Vec<Seen> {
        self.seen()
            .into_iter()
            .filter(|s| s.method == "POST")
            .collect()
    }

    fn gets(&self) -> usize {
        self.seen().iter().filter(|s| s.method == "GET").count()
    }
}

fn answer(c: &mut std::net::TcpStream, reply: Reply, skew: &AtomicU64) {
    let (status, body) = match reply {
        Reply::Json(st, b) => (st, b),
        Reply::Late(ms, st, b) => {
            skew.fetch_add(ms, Ordering::SeqCst);
            (st, b)
        }
        Reply::Eof => return,
        Reply::Hold(rx) => {
            let _ = rx.recv_timeout(Duration::from_secs(20));
            return;
        }
        Reply::After(ms, inner) => {
            skew.fetch_add(ms, Ordering::SeqCst);
            return answer(c, *inner, skew);
        }
        Reply::Head(st, len) => {
            let _ = write!(
                c,
                "HTTP/1.1 {st} X\r\nContent-Type: application/json\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n"
            );
            return;
        }
    };
    let _ = write!(
        c,
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn read_request(c: &mut std::net::TcpStream) -> Option<Seen> {
    c.set_read_timeout(Some(Duration::from_secs(20))).ok()?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        let n = c.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
    let mut line = head.lines().next()?.split(' ');
    let (method, path) = (line.next()?.to_owned(), line.next()?.to_owned());
    let len: usize = head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("content-length")
                .then(|| v.trim().parse().ok())?
        })
        .unwrap_or(0);
    while buf.len() < end + 4 + len {
        let n = c.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = serde_json::from_slice(&buf[end + 4..end + 4 + len]).unwrap_or_default();
    Some(Seen { method, path, body })
}

/// Runs `f` against `stub` with `discover`, returning the exit code, stdout, and stderr.
fn run_with(
    stub: &Stub,
    discover: &dyn Fn() -> Result<Found, String>,
    f: impl FnOnce(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode,
) -> (ExitCode, String, String) {
    run_faulty(stub, discover, &|_| None, f)
}

/// [`run_with`] with `fault` injecting request errors at the request boundary.
fn run_faulty(
    stub: &Stub,
    discover: &dyn Fn() -> Result<Found, String>,
    fault: &dyn Fn(&str) -> Option<std::io::ErrorKind>,
    f: impl FnOnce(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode,
) -> (ExitCode, String, String) {
    run_client(stub, discover, fault, Duration::from_millis(1), f)
}

/// [`run_faulty`] with the poll interval `period`.
fn run_client(
    stub: &Stub,
    discover: &dyn Fn() -> Result<Found, String>,
    fault: &dyn Fn(&str) -> Option<std::io::ErrorKind>,
    period: Duration,
    f: impl FnOnce(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode,
) -> (ExitCode, String, String) {
    let now = stub.now();
    let c = Client {
        discover,
        token: "chdo_test".to_owned(),
        agent: false,
        now: &now,
        period,
        fault,
    };
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let code = f(&c, &mut out, &mut err);
    (
        code,
        String::from_utf8(out).unwrap(),
        String::from_utf8(err).unwrap(),
    )
}

fn run(
    stub: &Stub,
    f: impl FnOnce(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode,
) -> (ExitCode, String, String) {
    run_every(stub, Duration::from_millis(1), f)
}

/// [`run`] with the poll interval `period`.
fn run_every(
    stub: &Stub,
    period: Duration,
    f: impl FnOnce(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode,
) -> (ExitCode, String, String) {
    let port = stub.port;
    let discover = move || Ok(Found::Port(port, RUN.to_owned()));
    run_client(stub, &discover, &|_| None, period, f)
}

fn summary(
    process: ProcessState,
    turn: TurnState,
    attention: u32,
    launch: Option<(LaunchId, Option<ExitReason>, bool)>,
) -> String {
    serde_json::to_string(&ThreadSummary {
        thread_id: T,
        closed: false,
        process_state: process,
        turn_state: turn,
        task_state: TaskState::None,
        attention_count: attention,
        launch: launch.map(|(launch_id, exit_reason, death_confirmed)| LaunchInfo {
            launch_id,
            pid: None,
            manual: false,
            exit_reason,
            death_confirmed,
        }),
    })
    .unwrap()
}

fn running() -> String {
    summary(
        ProcessState::Running,
        TurnState::Running,
        0,
        Some((L, None, false)),
    )
}

fn error(code: &str) -> String {
    format!(r#"{{"code":"{code}"}}"#)
}

fn ok(body: String) -> Reply {
    Reply::Json(200, body)
}

fn wait(
    until: Until,
    timeout: Duration,
) -> impl FnOnce(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode {
    move |c, o, e| c.wait(T, until, None, timeout, o, e)
}

const LONG: Duration = Duration::from_secs(20);

/// PR10a1-CL-26: each condition true (at once, level-triggered), false then true, and false
/// with the process exited.
#[test]
fn wait_conditions() {
    let exited = || {
        summary(
            ProcessState::Exited,
            TurnState::Idle,
            0,
            Some((L, Some(ExitReason::Exit), true)),
        )
    };
    let idle = || {
        summary(
            ProcessState::Running,
            TurnState::Idle,
            0,
            Some((L, None, false)),
        )
    };
    let attention = || {
        summary(
            ProcessState::Running,
            TurnState::Running,
            2,
            Some((L, None, false)),
        )
    };
    // `needs-owner` (wait-turn W2): an open card without attention, and attention without a
    // card.
    let card = || {
        summary(
            ProcessState::Running,
            TurnState::AwaitingApproval,
            0,
            Some((L, None, false)),
        )
    };
    for (until, holds) in [
        (Until::Exited, exited()),
        (Until::Idle, idle()),
        (Until::Attention, attention()),
        (Until::NeedsOwner, card()),
        (Until::NeedsOwner, attention()),
    ] {
        // At once.
        let stub = Stub::start(vec![ok(holds.clone())]);
        let (code, out, _) = run(&stub, wait(until, LONG));
        assert_eq!(code, ExitCode::Ok, "{until:?}");
        assert_eq!(out.trim(), holds, "{until:?}");
        assert_eq!(stub.gets(), 1);
        // False, then true.
        let stub = Stub::start(vec![ok(running()), ok(running()), ok(holds.clone())]);
        let (code, out, _) = run(&stub, wait(until, LONG));
        assert_eq!(code, ExitCode::Ok, "{until:?}");
        assert_eq!(out.trim(), holds);
        assert_eq!(stub.gets(), 3);
    }
    // `idle` and `attention` that find the process exited without their condition: exit 1,
    // even with the turn idle.
    for until in [Until::Idle, Until::Attention, Until::NeedsOwner] {
        let stub = Stub::start(vec![ok(exited())]);
        let (code, out, err) = run(&stub, wait(until, LONG));
        assert_eq!(code, ExitCode::Failed, "{until:?}");
        assert!(out.is_empty());
        assert!(err.contains("the launch exited"), "{err}");
    }
}

/// PR10a1-CL-26: the cutoff. A response read after it is not adopted; a request that ends
/// `TimedOut` at it is exit 4; discovery not serving, 408, 503, and EOF keep polling; 401,
/// 404, 500, and a broken body are exit 1 after one request.
#[test]
fn wait_cutoff() {
    let exited = summary(
        ProcessState::Exited,
        TurnState::Idle,
        0,
        Some((L, Some(ExitReason::Exit), true)),
    );
    // A true summary read after the cutoff (the stub moves the clock past it first).
    let stub = Stub::start(vec![Reply::Late(60_000, 200, exited.clone())]);
    let (code, out, _) = run(&stub, wait(Until::Exited, Duration::from_secs(30)));
    assert_eq!(code, ExitCode::Timeout);
    assert!(out.is_empty(), "the late body is not adopted: {out}");

    // wait-turn W3: a usable read whose condition did not hold, then the cutoff (during a
    // 503): the condition was not reached.
    let stub = Stub::start(vec![ok(running()), Reply::Late(60_000, 503, error("busy"))]);
    let (code, out, err) = run(&stub, wait(Until::Exited, Duration::from_secs(30)));
    assert_eq!(code, ExitCode::Timeout);
    assert!(out.is_empty());
    assert!(
        err.contains("the wait's condition (exited) was not reached within 30s"),
        "{err}"
    );
    // Only 503s, which are not usable reads: the daemon did not answer.
    let stub = Stub::start(vec![
        Reply::Json(503, error("busy")),
        Reply::Late(60_000, 503, error("busy")),
    ]);
    let (code, _, err) = run(&stub, wait(Until::Exited, Duration::from_secs(30)));
    assert_eq!(code, ExitCode::Timeout);
    assert!(err.contains("the daemon did not answer in time"), "{err}");

    // A request that ends `TimedOut` at the cutoff.
    let (release, held) = mpsc::channel();
    let stub = Stub::start(vec![Reply::Hold(held)]);
    let started = Instant::now();
    let (code, out, _) = run(&stub, wait(Until::Exited, Duration::from_millis(300)));
    let _ = release.send(());
    assert_eq!(code, ExitCode::Timeout);
    assert!(out.is_empty());
    assert!(
        started.elapsed() < Duration::from_secs(15),
        "the request was cut at the cutoff"
    );

    // Discovery `Starting`/`Stopping`/`Unknown` and `NotRunning`, then 408, 503, and an
    // EOF: each polled again.
    let stub = Stub::start(vec![
        Reply::Json(408, error("request_timeout")),
        Reply::Json(503, error("busy")),
        Reply::Eof,
        ok(exited.clone()),
    ]);
    let calls = AtomicUsize::new(0);
    let port = stub.port;
    let discover = || match calls.fetch_add(1, Ordering::SeqCst) {
        0 => Ok(Found::NotYet),
        1 => Ok(Found::NotRunning),
        _ => Ok(Found::Port(port, RUN.to_owned())),
    };
    let (code, out, _) = run_with(&stub, &discover, wait(Until::Exited, LONG));
    assert_eq!(code, ExitCode::Ok);
    assert_eq!(out.trim(), exited);
    assert_eq!(
        stub.gets(),
        4,
        "the EOF's request is read too, without a reply"
    );
    assert!(calls.load(Ordering::SeqCst) >= 6);

    // Exit 1 after one request.
    for reply in [
        Reply::Json(401, error("unauthorized")),
        Reply::Json(403, error("forbidden")),
        Reply::Json(404, error("not_found")),
        Reply::Json(500, error("internal")),
        ok("{\"thread_id\":".to_owned()),
    ] {
        let stub = Stub::start(vec![reply, ok(exited.clone())]);
        let (code, out, err) = run(&stub, wait(Until::Exited, LONG));
        assert_eq!(code, ExitCode::Failed, "{err}");
        assert!(out.is_empty());
        assert_eq!(stub.gets(), 1, "{err}");
    }
}

fn resume_ok() -> String {
    serde_json::to_string(&ResumeResult {
        launch_id: OTHER,
        input_id: None,
        outcome: LaunchOutcome::Started,
    })
    .unwrap()
}

fn close_ok(stop: Option<StopResult>) -> String {
    serde_json::to_string(&chaldea_core::command::CloseResult { thread_id: T, stop }).unwrap()
}

fn exited_l() -> String {
    summary(
        ProcessState::Exited,
        TurnState::Idle,
        0,
        Some((L, Some(ExitReason::Exit), true)),
    )
}

/// PR10a1-CL-37: one read pins the launch; the POST keeps its `command_id` and
/// `expected_launch_id` across a transport retry; `launch_changed` is exit 1 with no
/// further POST.
#[test]
fn expected_launch_pinned() {
    type Verb = fn(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode;
    let resume: Verb = |c, o, e| c.resume(T, Some("go".to_owned()), None, o, e);
    let close: Verb = |c, o, e| c.close(T, false, None, o, e);
    for (name, verb, done) in [
        ("resume", resume, resume_ok()),
        ("close", close, close_ok(None)),
    ] {
        let stub = Stub::start(vec![
            ok(exited_l()),
            Reply::Eof,
            Reply::Json(503, error("outcome_unknown")),
            Reply::Json(409, error("in_progress")),
            ok(done),
        ]);
        let (code, _, err) = run(&stub, verb);
        assert_eq!(code, ExitCode::Ok, "{name}: {err}");
        assert_eq!(stub.gets(), 1, "{name}");
        let posts = stub.posts();
        assert_eq!(posts.len(), 4, "{name}");
        assert!(
            posts
                .iter()
                .all(|p| p.path == format!("/api/commands/{name}"))
        );
        let id = &posts[0].body["command_id"];
        assert!(id.is_string());
        for p in &posts {
            assert_eq!(&p.body["command_id"], id, "{name}: one command_id");
            assert_eq!(
                p.body["args"]["expected_launch_id"],
                serde_json::to_value(L).unwrap(),
                "{name}: the pinned launch"
            );
        }

        // `launch_changed`: exit 1, nothing sent again.
        let stub = Stub::start(vec![
            ok(exited_l()),
            Reply::Json(409, error("launch_changed")),
            ok(resume_ok()),
        ]);
        let (code, _, err) = run(&stub, verb);
        assert_eq!(code, ExitCode::Failed, "{name}");
        assert!(err.contains("launch changed"), "{err}");
        assert_eq!(stub.posts().len(), 1, "{name}");
    }
}

const GENERAL: &str = "The thread's last process could not be confirmed to have ended.";
const RESTART: &str = "The previous process of this thread could not be confirmed to have ended after the daemon restarted.";
const STOPPED: &str =
    "The previous process of this thread could not be confirmed to have ended when it stopped.";
/// The tail, with `T` for the thread.
const TAIL: &str = "To review what was checked, run `chaldea stop 00000000-0000-0000-0000-000000000007 --assume-dead`; once you have made sure its processes ended, confirm with `chaldea stop 00000000-0000-0000-0000-000000000007 --assume-dead --launch <id>`. Its history is kept, and new threads can be started.";

/// PR10a1-CL-37: `death_unconfirmed` prints the reason's line only when the read after the
/// refusal shows the pinned launch exited unconfirmed; otherwise, and for `stop`, the general
/// line; each exit 1.
#[test]
fn death_unconfirmed_message() {
    type Verb = fn(&Client<'_>, &mut Vec<u8>, &mut Vec<u8>) -> ExitCode;
    let resume: Verb = |c, o, e| c.resume(T, None, None, o, e);
    let close: Verb = |c, o, e| c.close(T, true, None, o, e);
    let unconfirmed = |l, r| {
        summary(
            ProcessState::Exited,
            TurnState::Idle,
            0,
            Some((l, Some(r), false)),
        )
    };
    let refusal = || Reply::Json(409, error("death_unconfirmed"));
    for verb in [resume, close] {
        let cases: Vec<(Reply, &str)> = vec![
            (ok(unconfirmed(L, ExitReason::DaemonRestart)), RESTART),
            (ok(unconfirmed(L, ExitReason::UnknownAfterCrash)), RESTART),
            (ok(unconfirmed(L, ExitReason::Stopped)), STOPPED),
            // Another current launch.
            (ok(unconfirmed(OTHER, ExitReason::DaemonRestart)), GENERAL),
            // The read fails.
            (Reply::Json(500, error("internal")), GENERAL),
            // The read ends at the cutoff.
            (
                Reply::Late(120_000, 200, unconfirmed(L, ExitReason::DaemonRestart)),
                GENERAL,
            ),
        ];
        for (read, line) in cases {
            let stub = Stub::start(vec![ok(exited_l()), refusal(), read]);
            let (code, out, err) = run(&stub, verb);
            assert_eq!(code, ExitCode::Failed);
            assert!(out.is_empty());
            let lines: Vec<&str> = err.lines().collect();
            assert_eq!(
                lines,
                [format!("chaldea: {line}"), format!("chaldea: {TAIL}")],
                "{err}"
            );
            assert_eq!(stub.gets(), 2);
        }
    }
    // `stop` pins no launch: the general line, with no read.
    let stub = Stub::start(vec![refusal()]);
    let (code, _, err) = run(&stub, |c, o, e| c.stop(T, None, false, o, e));
    assert_eq!(code, ExitCode::Failed);
    assert_eq!(
        err.lines().collect::<Vec<_>>(),
        [format!("chaldea: {GENERAL}"), format!("chaldea: {TAIL}")]
    );
    assert_eq!(stub.gets(), 0);
}

fn stop_result(confirmed: bool, within: bool) -> StopResult {
    StopResult {
        launch_id: L,
        outcome: StopOutcome::Stopped,
        death_confirmed: confirmed,
        confirmed_within_deadline: within,
        exit_code: None,
        signal: Some(9),
    }
}

/// PR10a1-CL-39: `stop` and `close --stop` exit 0 within the deadline, 4 with one warning line
/// when confirmed late, and 1 with the general line when unconfirmed; the result is printed.
#[test]
fn stop_outcomes() {
    let late = "chaldea: The process ended, but its end was not confirmed within 5 s of the stop request the daemon accepted.";
    for (r, code, lines) in [
        (stop_result(true, true), ExitCode::Ok, vec![]),
        (
            stop_result(true, false),
            ExitCode::Timeout,
            vec![late.to_owned()],
        ),
        (
            stop_result(false, false),
            ExitCode::Failed,
            vec![format!("chaldea: {GENERAL}"), format!("chaldea: {TAIL}")],
        ),
    ] {
        let body = serde_json::to_string(&r).unwrap();
        let stub = Stub::start(vec![ok(body.clone())]);
        let (got, out, err) = run(&stub, |c, o, e| c.stop(T, None, false, o, e));
        assert_eq!(got, code, "{r:?}");
        assert_eq!(out.trim(), body);
        assert_eq!(err.lines().collect::<Vec<_>>(), lines, "{r:?}");
        let posts = stub.posts();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].path, "/api/commands/stop");
        assert_eq!(posts[0].body["args"], serde_json::json!({ "thread_id": T }));
    }
    // The owner's assertion: its request, then `asserted` (exit 0) and an `already_exited`
    // not confirmed in time (exit 4) as `docs/design/supervisor-recovery.md` §2.5 prints them.
    let asserted = StopResult {
        outcome: StopOutcome::Asserted,
        signal: None,
        ..stop_result(true, false)
    };
    let already = StopResult {
        outcome: StopOutcome::AlreadyExited,
        signal: None,
        ..stop_result(true, false)
    };
    for (r, assume, code, line) in [
        (
            &asserted,
            true,
            ExitCode::Ok,
            format!("chaldea: The owner confirmed that launch {L} has ended."),
        ),
        (
            &already,
            false,
            ExitCode::Timeout,
            "chaldea: The process had already ended, but this stop did not confirm its end within 5 s (its end may have been confirmed by the owner's assertion).".to_owned(),
        ),
    ] {
        let body = serde_json::to_string(r).unwrap();
        let stub = Stub::start(vec![ok(body.clone())]);
        let launch = assume.then_some(L);
        let (got, out, err) = run(&stub, |c, o, e| c.stop(T, launch, assume, o, e));
        assert_eq!(got, code, "{r:?}");
        assert_eq!(out.trim(), body);
        assert_eq!(err.lines().collect::<Vec<_>>(), [line], "{r:?}");
        let want = if assume {
            serde_json::json!({ "thread_id": T, "expected_launch_id": L, "assume_dead": true })
        } else {
            serde_json::json!({ "thread_id": T })
        };
        assert_eq!(stub.posts()[0].body["args"], want);
    }
    // `close --stop` whose inner stop was confirmed late.
    let stub = Stub::start(vec![
        ok(running()),
        ok(close_ok(Some(stop_result(true, false)))),
    ]);
    let (code, _, err) = run(&stub, |c, o, e| c.close(T, true, None, o, e));
    assert_eq!(code, ExitCode::Timeout);
    assert_eq!(err.lines().collect::<Vec<_>>(), [late]);
    assert_eq!(stub.posts()[0].body["args"]["stop"], true);
    // Without a stop: exit 0.
    let stub = Stub::start(vec![ok(exited_l()), ok(close_ok(None))]);
    let (code, _, err) = run(&stub, |c, o, e| c.close(T, false, None, o, e));
    assert_eq!(code, ExitCode::Ok, "{err}");
}

/// The daemon's prompt checks run first, in the agent's first-prompt encoding, with their
/// reason, and nothing is sent.
#[test]
fn prompt_checked_first() {
    let stub = Stub::start(vec![]);
    for (agent, prompt, want) in [
        (
            chaldea_core::ids::Agent::Claude,
            "a\u{1b}b",
            "control_character at byte 1",
        ),
        (chaldea_core::ids::Agent::Codex, "  ", "empty_prompt"),
        (
            chaldea_core::ids::Agent::Codex,
            "a\u{1b}b",
            "control_character at byte 1",
        ),
    ] {
        let args = chaldea_core::command::SpawnArgs {
            agent,
            cwd: "/work".to_owned(),
            prompt: Some(prompt.to_owned()),
            task: None,
            worktree: None,
            name: None,
        };
        let looked = AtomicUsize::new(0);
        let discover = || {
            looked.fetch_add(1, Ordering::SeqCst);
            Err("no daemon is looked up".to_owned())
        };
        let (code, _, err) = run_with(&stub, &discover, |c, o, e| c.spawn(&args, None, o, e));
        assert_eq!(code, ExitCode::Usage, "{err}");
        assert!(err.contains(want), "{err}");
        assert_eq!(looked.load(Ordering::SeqCst), 0);
    }
}

/// `spawn --worktree` (`docs/design/o1-orchestration.md` D5): one `command_id` sent again on
/// `in_progress`, 503, and 408 past the 60 s of other commands, up to its 190 s cutoff, where
/// it exits 4 naming that `command_id` and an unknown outcome; without `--worktree` the 60 s
/// cutoff holds.
#[test]
fn spawn_worktree_cutoff() {
    let args = |worktree| chaldea_core::command::SpawnArgs {
        agent: chaldea_core::ids::Agent::Codex,
        cwd: "/work/repo".to_owned(),
        prompt: None,
        task: None,
        worktree,
        name: None,
    };
    let wt = Some(chaldea_core::command::WorktreeArgs {
        base_ref: Some("main".to_owned()),
    });
    let parsed = |args: &[&str]| {
        let mut v: Vec<std::ffi::OsString> = vec!["chaldea".into()];
        v.extend(args.iter().map(std::ffi::OsString::from));
        crate::check_args(&v)
    };
    let e = parsed(&["spawn", "--agent", "claude", "--base", "main"]).unwrap_err();
    assert!(e.contains("--worktree"), "{e}");
    assert!(parsed(&["spawn", "--agent", "claude", "--worktree", "--base", "main"]).is_ok());
    assert!(parsed(&["spawn", "--agent", "claude", "--worktree"]).is_ok());
    let result = serde_json::json!({
        "thread_id": T, "launch_id": L, "input_id": null, "outcome": "started", "worktree": null
    })
    .to_string();
    // Retried to just before 190 s, past a write-side disconnect, then the result.
    let stub = Stub::start(vec![
        Reply::Json(409, error("in_progress")),
        Reply::Late(189_000, 503, error("outcome_unknown")),
        Reply::Json(408, error("request_timeout")),
        ok(result.clone()),
    ]);
    let attempts = AtomicUsize::new(0);
    let broken = |_: &str| {
        (attempts.fetch_add(1, Ordering::SeqCst) == 0).then_some(std::io::ErrorKind::BrokenPipe)
    };
    let port = stub.port;
    let (code, out, err) = run_faulty(
        &stub,
        &move || Ok(Found::Port(port, RUN.to_owned())),
        &broken,
        |c, o, e| c.spawn(&args(wt.clone()), None, o, e),
    );
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert!(out.contains("\"outcome\":\"started\""), "{out}");
    let posts = stub.posts();
    assert_eq!(posts.len(), 4);
    assert!(
        posts
            .iter()
            .all(|p| p.body["command_id"] == posts[0].body["command_id"])
    );
    assert_eq!(
        posts[0].body["args"]["worktree"],
        serde_json::json!({ "base_ref": "main" })
    );
    // The cutoff: exit 4, the `command_id`, the outcome unknown, where to look.
    let stub = Stub::start(vec![
        Reply::Json(409, error("in_progress")),
        Reply::Late(191_000, 409, error("in_progress")),
        ok(result.clone()),
    ]);
    let (code, out, err) = run(&stub, |c, o, e| c.spawn(&args(wt.clone()), None, o, e));
    assert_eq!(code, ExitCode::Timeout);
    assert!(out.is_empty());
    let id = stub.posts()[0].body["command_id"]
        .as_str()
        .unwrap()
        .to_owned();
    for want in [
        id.as_str(),
        "outcome is unknown",
        "GET /api/threads",
        "GET /api/worktrees",
    ] {
        assert!(err.contains(want), "{want}: {err}");
    }
    // Without `--worktree`: the 60 s cutoff.
    let stub = Stub::start(vec![
        Reply::Late(70_000, 409, error("in_progress")),
        ok(result),
    ]);
    let (code, _, err) = run(&stub, |c, o, e| c.spawn(&args(None), None, o, e));
    assert_eq!(code, ExitCode::Timeout, "{err}");
    assert_eq!(stub.posts().len(), 1);
}

/// A timeout the parse accepted that no `Instant` reaches from the wait's own now: a usage
/// error, the daemon never asked.
#[test]
fn wait_timeout_past_the_last_instant() {
    let base = Instant::now();
    // The longest whole-second timeout an `Instant` reaches from `base`.
    let (mut lo, mut hi) = (0u64, u64::MAX);
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        if base.checked_add(Duration::from_secs(mid)).is_some() {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    let timeout = Duration::from_secs(lo);
    let later = base + Duration::from_secs(60);
    let now = move || later;
    let asked = AtomicUsize::new(0);
    let discover = || {
        asked.fetch_add(1, Ordering::SeqCst);
        Err("not asked".to_owned())
    };
    let c = Client {
        discover: &discover,
        token: "chdo_test".to_owned(),
        agent: false,
        now: &now,
        period: Duration::from_millis(1),
        fault: &|_| None,
    };
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let code = c.wait(T, Until::Exited, None, timeout, &mut out, &mut err);
    let err = String::from_utf8(err).unwrap();
    assert_eq!(code, ExitCode::Usage, "{err}");
    assert!(err.contains("too long"), "{err}");
    assert_eq!(asked.load(Ordering::SeqCst), 0);
}

#[test]
fn durations() {
    assert_eq!(super::duration("10m"), Ok(Duration::from_secs(600)));
    assert_eq!(super::duration("30"), Ok(Duration::from_secs(30)));
    assert_eq!(super::duration("500ms"), Ok(Duration::from_millis(500)));
    assert!(super::duration("0s").is_err());
    assert!(super::duration("5d").is_err());
    assert!(super::duration("m").is_err());
    assert!(super::duration("18446744073709551615s").is_err());
    assert!(super::duration("18446744073709551615h").is_err());
}

/// `chaldea key`'s tokens: names in the wire's spelling, or one printable character.
#[test]
fn key_tokens() {
    use chaldea_core::input::key::KeyToken;
    assert_eq!(super::key_token("enter"), Ok(KeyToken::Enter));
    assert_eq!(super::key_token("ctrl_c"), Ok(KeyToken::CtrlC));
    assert_eq!(super::key_token("y"), Ok(KeyToken::Char('y')));
    assert!(super::key_token("yes").is_err());
    assert!(super::key_token("\u{1b}").is_err());
}

/// `chaldea send` prints the input; a text the daemon rejected exits 1 with its reason.
#[test]
fn send_prints_the_input() {
    let input = chaldea_core::ids::InputId::from_u128(9);
    let queued = serde_json::to_string(&chaldea_core::command::SendResult {
        input_id: input,
        state: chaldea_core::input::InputState::Queued,
        reject_reason: None,
    })
    .unwrap();
    let rejected = serde_json::to_string(&chaldea_core::command::SendResult {
        input_id: input,
        state: chaldea_core::input::InputState::Rejected,
        reject_reason: Some(chaldea_core::input::RejectReason::EmptyPrompt),
    })
    .unwrap();
    let stub = Stub::start(vec![ok(queued), ok(rejected)]);
    let (code, out, err) = run(&stub, |c, o, e| c.send(T, "hi".into(), None, o, e));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert!(out.contains("queued"), "{out}");
    let (code, _, err) = run(&stub, |c, o, e| c.send(T, "  ".into(), None, o, e));
    assert_eq!(code, ExitCode::Failed);
    assert!(err.contains("empty_prompt"), "{err}");
}

mod inspect;
mod names;
mod preview;
mod wait_input;
mod wait_task;

/// C1 D16: a Claude first prompt refused as `lossy_text`, or a resume prompt the daemon
/// refuses that Claude would run, is explained as a command Claude would run; another is not.
#[test]
fn claude_command_explained() {
    let mut err = Vec::new();
    assert!(!super::admit_prompt(
        Some(chaldea_core::ids::Agent::Claude),
        Some(HostOs::Macos),
        Some(" /clear"),
        &mut err
    ));
    let text = String::from_utf8(err).unwrap();
    assert!(text.contains("lossy_text at byte 1"), "{text}");
    assert!(text.contains("slash command"), "{text}");
    let mut err = Vec::new();
    assert!(!super::admit_prompt(
        Some(chaldea_core::ids::Agent::Claude),
        Some(HostOs::Macos),
        Some("a\u{1b}b"),
        &mut err
    ));
    assert!(!String::from_utf8(err).unwrap().contains("slash command"));
    // `resume`: the daemon's `prompt_rejected` carries no reason, so the explanation is
    // named for a Claude thread and printed only for a text the shared check refuses as
    // `lossy_text` (`"/clear\u{1b}"` is `control_character` first).
    for (prompt, explained) in [
        (" /clear", true),
        ("a\u{1b}b", false),
        ("/clear\u{1b}", false),
    ] {
        let stub = Stub::start(vec![
            ok(exited_l()),
            Reply::Json(400, error("prompt_rejected")),
        ]);
        let (code, _, err) = run(&stub, |c, o, e| {
            c.resume(T, Some(prompt.to_owned()), None, o, e)
        });
        assert_eq!(code, ExitCode::Failed, "{err}");
        assert!(err.contains("prompt_rejected"), "{err}");
        assert_eq!(
            err.contains("for a Claude thread:") && err.contains("slash command"),
            explained,
            "{err}"
        );
    }
}

/// A1 D10: where the host has no agy row the CLI checks nothing locally and sends, so the
/// daemon answers `agent_unsupported`, which the CLI reports; on macOS agy's positional prompt
/// is checked as Codex's.
#[test]
fn agy_prompt_admission() {
    use chaldea_core::ids::Agent;
    for prompt in [
        "a\u{1b}b",
        &"a".repeat(chaldea_core::input::MAX_PROMPT_BYTES + 1),
    ] {
        let mut err = Vec::new();
        assert!(super::admit_prompt(
            Some(Agent::Agy),
            Some(HostOs::Windows),
            Some(prompt),
            &mut err
        ));
        assert!(err.is_empty());
    }
    let mut err = Vec::new();
    assert!(!super::admit_prompt(
        Some(Agent::Agy),
        Some(HostOs::Macos),
        Some("a\u{1b}b"),
        &mut err
    ));
    assert!(
        String::from_utf8(err)
            .unwrap()
            .contains("control_character")
    );
    let mut err = Vec::new();
    assert!(super::admit_prompt(
        Some(Agent::Agy),
        Some(HostOs::Macos),
        Some("--version \t/x\u{7f}"),
        &mut err
    ));
    let stub = Stub::start(vec![Reply::Json(400, error("agent_unsupported"))]);
    let args = chaldea_core::command::SpawnArgs {
        agent: Agent::Agy,
        cwd: "/work/repo".to_owned(),
        prompt: Some("hi".to_owned()),
        task: None,
        worktree: None,
        name: None,
    };
    let (code, _, err) = run(&stub, |c, o, e| c.spawn(&args, None, o, e));
    assert_eq!(code, ExitCode::Failed, "{err}");
    assert!(err.contains("agent_unsupported"), "{err}");
}

/// Esc orphan card EC-18: `--dismiss-card` requires `--launch`; the cards go out as
/// `dismiss_approval_ids` pinned to that launch with no summary read; `card_open` is exit 1
/// with the recovery steps naming the thread and the launch.
#[test]
fn ready_dismisses_cards() {
    use chaldea_core::ids::ApprovalId;
    const A: ApprovalId = ApprovalId::from_u128(0xa);
    const B: ApprovalId = ApprovalId::from_u128(0xb);
    let (t, l, a) = (T.to_string(), L.to_string(), A.to_string());
    let parsed = |args: &[&str]| {
        let mut v: Vec<std::ffi::OsString> = vec!["chaldea".into()];
        v.extend(args.iter().map(std::ffi::OsString::from));
        crate::check_args(&v)
    };
    let e = parsed(&["ready", &t, "--dismiss-card", &a]).unwrap_err();
    assert!(e.contains("--launch"), "{e}");
    assert!(parsed(&["ready", &t, "--launch", &l, "--dismiss-card", &a]).is_ok());
    assert!(
        parsed(&["ready", &t]).is_ok(),
        "a plain ready keeps auto-pinning"
    );

    let result = format!(r#"{{"launch_id":"{L}"}}"#);
    let stub = Stub::start(vec![ok(result)]);
    let (code, out, err) = run(&stub, |c, o, e| c.ready(T, Some(L), vec![B, A], o, e));
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert!(out.contains(&l), "{out}");
    assert_eq!(stub.gets(), 0, "the given launch is the pin");
    let posts = stub.posts();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].path, "/api/commands/ready");
    let args = &posts[0].body["args"];
    assert_eq!(args["expected_launch_id"], serde_json::to_value(L).unwrap());
    assert_eq!(
        args["dismiss_approval_ids"],
        serde_json::to_value([B, A]).unwrap()
    );

    let stub = Stub::start(vec![ok(running()), Reply::Json(409, error("card_open"))]);
    let (code, _, err) = run(&stub, |c, o, e| c.ready(T, None, Vec::new(), o, e));
    assert_eq!(code, ExitCode::Failed);
    let posts = stub.posts();
    assert_eq!(posts.len(), 1, "nothing sent again");
    assert!(
        posts[0].body["args"].get("dismiss_approval_ids").is_none(),
        "a plain ready keeps its canonical form: {:?}",
        posts[0].body
    );
    assert_eq!(
        err,
        format!(
            "chaldea: a permission card of launch {l} is open, or the open cards are not the \
             ones named; nothing was done. A queued input can be written as soon as the cards \
             close, so go on only while the terminal shows no dialog and an empty composer in \
             normal edit mode. List the open cards with `chaldea inspect {t} --json` and keep \
             those whose `launch_id` is {l}; run `chaldea ready {t} --launch {l} --dismiss-card \
             <card> [--dismiss-card <card>]...` naming every one, or `chaldea ready {t} --launch \
             {l}` when none is open\n"
        )
    );
}

/// The agent command `args` (after the program name) parse as through the public parser, or
/// clap's error.
fn parsed_verb(args: &[&str]) -> Result<super::Verb, clap::Error> {
    let mut v: Vec<std::ffi::OsString> = vec!["chaldea".into()];
    v.extend(args.iter().map(std::ffi::OsString::from));
    let cli = crate::parse(&v)?;
    Ok(crate::verb(cli.command).unwrap_or_else(|_| panic!("{args:?} is an agent command")))
}

/// Runs the command line `args` against `stub` as the binary would.
fn run_line(
    stub: &Stub,
    discover: &dyn Fn() -> Result<Found, String>,
    fault: &dyn Fn(&str) -> Option<std::io::ErrorKind>,
    args: &[&str],
) -> (ExitCode, String, String) {
    let verb = parsed_verb(args).unwrap();
    run_faulty(stub, discover, fault, |c, o, e| {
        match verb.read_prompt_file(e) {
            Ok(v) => super::run_verb(c, None, v, o, e),
            Err(code) => code,
        }
    })
}

fn spawn_ok() -> String {
    serde_json::json!({
        "thread_id": T, "launch_id": L, "input_id": null, "outcome": "started", "worktree": null
    })
    .to_string()
}

fn send_ok() -> String {
    serde_json::to_string(&chaldea_core::command::SendResult {
        input_id: chaldea_core::ids::InputId::from_u128(9),
        state: chaldea_core::input::InputState::Queued,
        reject_reason: None,
    })
    .unwrap()
}

/// R4-C1 (`docs/design/r4-cross-host.md` D1): through the parser, `spawn` and `send` post the
/// given `--command-id` on every attempt, forced retries (a write-side disconnect, EOF, 503,
/// 408, `in_progress`) included; without it two runs post two ids; an id that is not a UUID,
/// or the flag on `resume`, is a usage error before anything runs.
#[test]
fn command_id_flag() {
    const U: &str = "0b5d6a3e-8f1c-4c2a-9e7d-1a2b3c4d5e6f";
    let t = T.to_string();
    let lines: [(&str, Vec<&str>, String); 2] = [
        (
            "spawn",
            vec!["spawn", "--agent", "codex", "--cwd", "/work/repo"],
            spawn_ok(),
        ),
        ("send", vec!["send", &t, "hi"], send_ok()),
    ];
    for (verb, line, result) in &lines {
        let mut with_id = line.clone();
        with_id.extend(["--command-id", U]);
        let stub = Stub::start(vec![
            Reply::Eof,
            Reply::Json(503, error("outcome_unknown")),
            Reply::Json(408, error("request_timeout")),
            Reply::Json(409, error("in_progress")),
            ok(result.clone()),
        ]);
        let attempts = AtomicUsize::new(0);
        let broken = |_: &str| {
            (attempts.fetch_add(1, Ordering::SeqCst) == 0).then_some(std::io::ErrorKind::BrokenPipe)
        };
        let (code, out, err) = run_line(&stub, &discover_of(&stub), &broken, &with_id);
        assert_eq!(code, ExitCode::Ok, "{verb}: {err}");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(out.trim()).unwrap(),
            serde_json::from_str::<serde_json::Value>(result).unwrap(),
            "{verb}"
        );
        assert_eq!(attempts.load(Ordering::SeqCst), 6, "{verb}");
        let posts = stub.posts();
        assert_eq!(posts.len(), 5, "{verb}");
        for p in &posts {
            assert_eq!(p.path, format!("/api/commands/{verb}"));
            assert_eq!(p.body["command_id"], U, "{verb}: the given id");
        }

        // Without the flag: one new id per run.
        let stub = Stub::start(vec![ok(result.clone()), ok(result.clone())]);
        for _ in 0..2 {
            let (code, _, err) = run_line(&stub, &discover_of(&stub), &|_| None, line);
            assert_eq!(code, ExitCode::Ok, "{verb}: {err}");
        }
        let posts = stub.posts();
        assert_eq!(posts.len(), 2);
        let ids: Vec<&str> = posts
            .iter()
            .map(|p| p.body["command_id"].as_str().unwrap())
            .collect();
        assert_ne!(ids[0], ids[1], "{verb}: two runs, two ids");
        assert!(ids.iter().all(|i| uuid::Uuid::parse_str(i).is_ok()));

        // Not a UUID: a usage error, nothing run.
        for bad in ["nope", "", "0b5d6a3e-8f1c-4c2a-9e7d"] {
            let mut bad_line = line.clone();
            bad_line.extend(["--command-id", bad]);
            let e = parsed_verb(&bad_line).err().unwrap();
            assert_eq!(e.exit_code(), 2, "{verb} {bad:?}");
            assert!(e.to_string().contains("--command-id"), "{e}");
        }
    }
    let e = parsed_verb(&["resume", &t, "--command-id", U])
        .err()
        .unwrap();
    assert_eq!(e.exit_code(), 2);
}

fn discover_of(stub: &Stub) -> impl Fn() -> Result<Found, String> + use<> {
    let port = stub.port;
    move || Ok(Found::Port(port, RUN.to_owned()))
}

/// R4-C3 (`docs/design/r4-cross-host.md` D2): `--prompt-file` posts the file's exact bytes
/// as `spawn`'s and `resume`'s `prompt` and `send`'s `text` (CRLF, a composable sequence, an
/// emoji, and quotes kept); an unreadable file, one not UTF-8, or one over
/// `MAX_PROMPT_BYTES` (exit 1 for `send`, 2 otherwise) is refused before any request, `@name`
/// resolution and `resume`'s launch lookup included; with `--prompt` or `send`'s text it is a
/// usage error.
#[test]
fn prompt_file() {
    let dir = tempfile::tempdir().unwrap();
    let text = "D-1: 選ぶ\r\nか\u{3099} \u{1F600} \"q\" 'x'\r\n";
    let file = |name: &str, bytes: &[u8]| {
        let p = dir.path().join(name);
        std::fs::write(&p, bytes).unwrap();
        p.to_str().unwrap().to_owned()
    };
    let good = file("good.txt", text.as_bytes());
    let not_utf8 = file("bad.txt", b"ok \xff\xfe");
    let over = file(
        "over.txt",
        "a".repeat(chaldea_core::input::MAX_PROMPT_BYTES + 1)
            .as_bytes(),
    );
    let limit_text = format!(
        " \n\t{}",
        "a".repeat(chaldea_core::input::MAX_PROMPT_BYTES - 3)
    );
    let at_limit = file("limit.txt", limit_text.as_bytes());
    let missing = dir.path().join("missing.txt").to_str().unwrap().to_owned();
    let t = T.to_string();

    // Exact bytes, for every verb.
    type VerbCase<'a> = (&'a str, Vec<&'a str>, fn() -> Vec<Reply>, &'a str);
    let cases: [VerbCase<'_>; 3] = [
        (
            "spawn",
            vec!["spawn", "--agent", "claude", "--cwd", "/work/repo"],
            || vec![ok(spawn_ok())],
            "prompt",
        ),
        (
            "resume",
            vec!["resume", &t],
            || vec![ok(exited_l()), ok(resume_ok())],
            "prompt",
        ),
        ("send", vec!["send", &t], || vec![ok(send_ok())], "text"),
    ];
    for (verb, line, replies, field) in cases {
        let mut l = line.clone();
        l.extend(["--prompt-file", &good]);
        let stub = Stub::start(replies());
        let (code, _, err) = run_line(&stub, &discover_of(&stub), &|_| None, &l);
        assert_eq!(code, ExitCode::Ok, "{verb}: {err}");
        let posts = stub.posts();
        assert_eq!(posts.len(), 1, "{verb}");
        assert_eq!(posts[0].path, format!("/api/commands/{verb}"));
        assert_eq!(posts[0].body["args"][field], text, "{verb}: the exact text");

        // Each refusal: its exit code, no daemon looked up.
        let send_by_name = verb == "send";
        for (path, want, says) in [
            (missing.as_str(), ExitCode::Usage, "cannot be read"),
            (
                dir.path().to_str().unwrap(),
                ExitCode::Usage,
                "cannot be read",
            ),
            (not_utf8.as_str(), ExitCode::Usage, "is not UTF-8"),
            (
                over.as_str(),
                if verb == "send" {
                    ExitCode::Failed
                } else {
                    ExitCode::Usage
                },
                "longer than",
            ),
        ] {
            let mut lines = vec![line.clone()];
            if send_by_name {
                lines.push(vec!["send", "@verifier"]);
            }
            for mut l in lines {
                l.extend(["--prompt-file", path]);
                let looked = AtomicUsize::new(0);
                let discover = || {
                    looked.fetch_add(1, Ordering::SeqCst);
                    Err("no daemon is looked up".to_owned())
                };
                let stub = Stub::start(vec![]);
                let (code, out, err) = run_line(&stub, &discover, &|_| None, &l);
                assert_eq!(code, want, "{l:?}: {err}");
                assert!(out.is_empty());
                assert!(err.contains(says), "{l:?}: {err}");
                assert_eq!(looked.load(Ordering::SeqCst), 0, "{l:?}: no request");
            }
        }

        // Exactly `MAX_PROMPT_BYTES`, leading whitespace included, is sent as is.
        let mut l = line.clone();
        l.extend(["--prompt-file", &at_limit]);
        let stub = Stub::start(replies());
        let (code, _, err) = run_line(&stub, &discover_of(&stub), &|_| None, &l);
        assert_eq!(code, ExitCode::Ok, "{verb}: {err}");
        assert_eq!(
            stub.posts()[0].body["args"][field],
            limit_text.as_str(),
            "{verb}: the text at the limit"
        );

        // With the inline prompt: a usage error.
        let mut both = line.clone();
        if verb == "send" {
            both.push("hi");
        } else {
            both.extend(["--prompt", "hi"]);
        }
        both.extend(["--prompt-file", &good]);
        let e = parsed_verb(&both).err().unwrap();
        assert_eq!(e.exit_code(), 2, "{verb}");
    }
    // `send` needs its text or a file.
    assert_eq!(parsed_verb(&["send", &t]).err().unwrap().exit_code(), 2);
}
