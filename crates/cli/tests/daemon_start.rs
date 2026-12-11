//! `chaldea daemon start` (design §2.10): PR8-CL-14, the `daemon_start` cases of PR8-CL-20 and
//! PR8-CL-23. Every start runs this binary as `chaldea` with test seams (support/faults.rs), so
//! its detached child is this binary too (on macOS the default `setsid` path).
//!
//! Literals are the design's: the 15 s readiness deadline, the 2 s EOF follow-up.

mod support;

use std::ffi::OsStr;
use std::path::Path;
use std::time::{Duration, Instant};

use chaldea_daemon::lifecycle::{Discovery, LockProbe, discover, names};
use support::faults::{
    self, DEADLINE_MS, DISCOVERY_MARKS, EOF_CHILD_MS, EXIT_RECORD, EXPIRE_AFTER_ANSWER,
    EXPIRE_AFTER_EOF, Gate, HOLD_READER_MS, LOG_MARKERS, Labels, MARKER_PAUSE, PARK_RECONCILER,
    READY_PAUSE, RECHECK_MARK, SERVE_PAUSE, SHUTDOWN_GATE, TOKEN_FIELD, TOKEN_MSG, TOKEN_SPAN,
    VERDICT_PAUSE, cmd,
};
use support::runner::{Case, main as run_cases};
use support::{Dir, Proc, WAIT, get_status, lock_state, state, token_of, wait_for};

fn main() {
    run_cases(&[
        Case {
            name: "reports_ready_url",
            run: reports_ready_url,
        },
        Case {
            name: "fail_arrives_after_the_lock_decision",
            run: fail_arrives_after_the_lock_decision,
        },
        Case {
            name: "stopped_before_ready",
            run: stopped_before_ready,
        },
        Case {
            name: "concurrent_starts",
            run: concurrent_starts,
        },
        Case {
            name: "concurrent_first_start_at_marker",
            run: concurrent_first_start_at_marker,
        },
        Case {
            name: "loser_sees_winner_exit",
            run: loser_sees_winner_exit,
        },
        Case {
            name: "explicit_port_conflict",
            run: explicit_port_conflict,
        },
        Case {
            name: "eof_follow_up_within_deadline",
            run: eof_follow_up_within_deadline,
        },
        Case {
            name: "timeout_after_15_s_leaves_child",
            run: timeout_after_15_s_leaves_child,
        },
        Case {
            name: "late_child_serves",
            run: late_child_serves,
        },
        Case {
            name: "stopped_after_ready_is_not_reported_started",
            run: stopped_after_ready_is_not_reported_started,
        },
        Case {
            name: "stopping_winner_is_not_reported_running",
            run: stopping_winner_is_not_reported_running,
        },
        Case {
            name: "stopping_after_the_answer_is_not_reported_started",
            run: stopping_after_the_answer_is_not_reported_started,
        },
        Case {
            name: "late_discovery_after_the_answer_claims_no_state",
            run: late_discovery_after_the_answer_claims_no_state,
        },
        Case {
            name: "unconfirmed_winner_claims_no_holder",
            run: unconfirmed_winner_claims_no_holder,
        },
        Case {
            name: "detached_log_is_redacted",
            run: detached_log_is_redacted,
        },
        Case {
            name: "startup_failure_output_is_redacted",
            run: startup_failure_output_is_redacted,
        },
        Case {
            name: "child_receives_the_resolved_dir",
            run: child_receives_the_resolved_dir,
        },
    ]);
}

/// The design's readiness deadline, restated.
const READY_TIMEOUT: Duration = Duration::from_secs(15);

/// A deadline the test holds for a command whose wait spans the test's own steps (a stop, a
/// start): an hour, far beyond the watchdogs that bound each of those steps (at most 60 s), so
/// no slowness of theirs reaches it, and only the test ends the command's wait.
const HELD_DEADLINE: &str = "3600000";

/// Waits (bounded) until the daemon of `dir` serves; when it does not, prints its `daemon.log`
/// and what the OS reports about its pid while the directory still exists.
fn serves(dir: &Path) -> bool {
    if wait_for(|| matches!(discover(dir), Discovery::Serving(_))) {
        return true;
    }
    let identity = |d: &Discovery| match d {
        Discovery::Starting(r) | Discovery::Serving(r) | Discovery::Stopping(r) => {
            Some((r.pid, r.start_time.clone()))
        }
        Discovery::NotRunning | Discovery::Unknown => None,
    };
    let found = discover(dir);
    eprintln!(
        "the daemon of {} did not serve; discovery: {found:?}",
        dir.display()
    );
    let log = log_tail(dir);
    let process = match identity(&found) {
        None => String::new(),
        Some(id) if identity(&discover(dir)).as_ref() == Some(&id) => support::diagnose(id.0),
        Some((pid, _)) => {
            format!("pid {pid}: not reported, the record no longer names that process\n")
        }
    };
    eprintln!("daemon.log:\n{log}{process}");
    false
}

/// The last 64 KiB of `dir`'s `daemon.log`, saying when it was cut, or why it was not read.
fn log_tail(dir: &Path) -> String {
    const TAIL: usize = 64 * 1024;
    match std::fs::read(dir.join(names::LOG)) {
        Ok(b) if b.len() > TAIL => format!(
            "(the last {TAIL} of {} bytes)\n{}",
            b.len(),
            String::from_utf8_lossy(&b[b.len() - TAIL..])
        ),
        Ok(b) => String::from_utf8_lossy(&b).into_owned(),
        Err(e) => format!("({e})\n"),
    }
}

/// Runs `daemon start [extra…]` to its exit (within 30 s): code, stdout, stderr.
fn start(
    labels: &Labels,
    dir: &Path,
    extra: &[&str],
    env: &[(&str, &OsStr)],
) -> (i32, String, String) {
    let mut args = vec!["daemon", "start"];
    args.extend_from_slice(extra);
    let mut p = Proc::spawn(&mut cmd(labels, dir, &args, env));
    let code = p.code();
    (code, p.stdout(), p.stderr())
}

/// The URL of `daemon started: <url> (pid <pid>)` or `daemon already running: …`.
fn url_of(stdout: &str) -> String {
    stdout
        .lines()
        .find_map(|l| {
            l.strip_prefix("daemon started: ")
                .or_else(|| l.strip_prefix("daemon already running: "))
        })
        .and_then(|r| r.split_once(' '))
        .map(|(u, _)| u.to_owned())
        .unwrap_or_else(|| panic!("no URL in {stdout:?}"))
}

/// Stops whatever serves `dir` when the test ends (through `daemon stop`, bounded).
struct StopOnDrop<'a>(&'a Labels, &'a Path);

impl Drop for StopOnDrop<'_> {
    fn drop(&mut self) {
        if matches!(
            discover(self.1),
            Discovery::Serving(_) | Discovery::Starting(_) | Discovery::Unknown
        ) {
            let mut p = Proc::spawn(&mut cmd(self.0, self.1, &["daemon", "stop"], &[]));
            let _ = p.wait_within(Duration::from_secs(30));
        }
    }
}

/// A starter waiting on `gate` (paused there, or waiting for a child paused there): on every
/// ending the gate is abandoned (an undecided gate is decided `dropped`, which ends a waiter
/// with the fixture's exit code; an existing decision, `expired` included, is kept) and the
/// starter given up to 30 s to exit by itself, so it removes its readiness channel, before
/// `Proc`'s drop kills it.
struct Gated<'a> {
    gate: &'a Gate,
    p: Proc,
}

impl Drop for Gated<'_> {
    fn drop(&mut self) {
        self.gate.abandon();
        let end = Instant::now() + WAIT;
        while Instant::now() < end && matches!(self.p.child.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

fn stop(labels: &Labels, dir: &Path) {
    stop_with(labels, dir, &[]);
}

/// [`stop`] with `env` set.
fn stop_with(labels: &Labels, dir: &Path, env: &[(&str, &OsStr)]) {
    let mut p = Proc::spawn(&mut cmd(labels, dir, &["daemon", "stop"], env));
    assert_eq!(p.code(), 0, "stop: {}{}", p.stdout(), p.stderr());
    assert!(p.stdout().contains("stopped"), "{}", p.stdout());
}

/// Whether a daemon held by its shutdown participant published its `stopping` record, observed
/// under a watchdog: `false` once the daemon logged that the rewrite failed or missed its
/// 500 ms (a slow host can make it), the design's best effort. A rewrite issued in time can still
/// land after that log line, so `false` says only that the record may still say `serving`.
fn stopping_published(dir: &Path) -> bool {
    let log = dir.join(names::LOG);
    let mut published = None;
    let decided = wait_for(|| {
        published = if matches!(discover(dir), Discovery::Stopping(_)) {
            Some(true)
        } else if std::fs::read_to_string(&log)
            .is_ok_and(|l| l.contains("marked stopping") || l.contains("mark it stopping"))
        {
            Some(false)
        } else {
            None
        };
        published.is_some()
    });
    assert!(
        decided,
        "the record was never marked stopping, and no miss was logged"
    );
    published.unwrap_or_default()
}

/// The exit code a detached daemon recorded in `dir` through [`EXIT_RECORD`], waited for under a
/// watchdog until the record holds a whole integer (an empty or partial read is not yet one). A
/// daemon that ended any other way, a gate's fixture exit included, records none.
fn recorded_exit(dir: &Path) -> i32 {
    let record = dir.join("daemon-exit");
    let mut code = None;
    let recorded = wait_for(|| {
        code = std::fs::read_to_string(&record)
            .ok()
            .and_then(|r| r.parse().ok());
        code.is_some()
    });
    assert!(recorded, "the daemon recorded no exit");
    code.unwrap_or_default()
}

fn serving(dir: &Path) -> chaldea_daemon::lifecycle::DiscoveryRecord {
    match discover(dir) {
        Discovery::Serving(r) => r,
        other => panic!("not serving: {other:?}"),
    }
}

/// PR8-CL-14: `ready` → the URL and pid on stdout, exit 0; the record agrees. The start, on a
/// fresh state directory without `--port` (built without `faults::cmd`, which would add one),
/// takes the default path: the child chooses from the range and saves that port. The range's
/// turn is held from before the start until the stop is confirmed.
fn reports_ready_url() {
    let _range = support::range_turn();
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let mut p = Proc::spawn(
        faults::chaldea(&labels, &[OsStr::new("--state-dir"), d.path.as_os_str()])
            .args(["daemon", "start"]),
    );
    let code = p.code();
    let (out, err) = (p.stdout(), p.stderr());
    assert_eq!(code, 0, "{out}{err}");
    let r = serving(&d.path);
    assert_eq!(
        out.trim(),
        format!(
            "daemon started: http://127.0.0.1:{} (pid {})",
            r.port.unwrap(),
            r.pid
        )
    );
    // A default start: `setsid` on macOS (never launchd without `--launchd`).
    let expected_detach_path = if cfg!(target_os = "macos") {
        "setsid"
    } else {
        "windows"
    };
    assert_eq!(r.detached.as_deref(), Some(expected_detach_path), "{err}");
    let port = r.port.unwrap();
    assert!(
        chaldea_daemon::lifecycle::PORT_RANGE.contains(&port),
        "{port}"
    );
    assert_eq!(
        std::fs::read_to_string(d.path.join(names::PORT)).unwrap(),
        format!("{port}\n")
    );
    assert_eq!(
        get_status(port, "/api/threads", Some(&token_of(&d.path))),
        200
    );
    stop(&labels, &d.path);
}

/// PR8-CL-14: a start that fails (its port held by the test) prints its verdict only after the
/// child's lock decision: when the starter exits 1, the lock is free and no record is left. A
/// store reader held for 2 s from step 9 keeps the lock decision 2 s behind the failure, so a
/// verdict sent before it would reach the starter while the lock is still held.
fn fail_arrives_after_the_lock_decision() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = held.local_addr().unwrap().port().to_string();
    let (code, out, err) = start(
        &labels,
        &d.path,
        &["--port", &port],
        &[(HOLD_READER_MS, OsStr::new("2000"))],
    );
    // Read at once, before anything else could change them.
    let lock = lock_state(&d.path);
    let record = d.path.join(names::RECORD).exists();
    assert_eq!(code, 1, "{out}{err}");
    assert!(
        err.contains("port_unavailable") && err.contains(&port),
        "{err}"
    );
    assert_ne!(lock, LockProbe::Held, "{err}");
    assert!(!record, "a record outlived the verdict");
    drop(held);
}

/// PR8-CL-14: a stop while the child is parked at step 9: the starter prints the stopped
/// message and exits 1; the daemon itself stops cleanly: its log shows the stop and a store
/// report with both flags, no lock held at exit, the lock is free afterwards, and its exit code
/// (recorded by the test seam just before it exits) is 0.
fn stopped_before_ready() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let gate = Gate::new();
    let exit = tempfile::tempdir().unwrap();
    let mut starter = Gated {
        gate: &gate,
        p: Proc::spawn(&mut cmd(
            &labels,
            &d.path,
            &["daemon", "start"],
            &[
                (PARK_RECONCILER, gate.path().as_os_str()),
                (EXIT_RECORD, exit.path().as_os_str()),
            ],
        )),
    };
    let starter = &mut starter.p;
    assert!(gate.reached(WAIT), "{}", starter.stderr());
    let mut stopper = Proc::spawn(&mut cmd(&labels, &d.path, &["daemon", "stop"], &[]));
    let log = d.path.join(names::LOG);
    assert!(
        wait_for(|| std::fs::read_to_string(&log).is_ok_and(|l| l.contains("stopping:"))),
        "the stop did not arrive"
    );
    gate.release();
    assert_eq!(
        starter.code(),
        1,
        "{}{}",
        starter.stdout(),
        starter.stderr()
    );
    assert!(
        starter
            .stderr()
            .contains("the daemon was stopped before it became ready"),
        "{}",
        starter.stderr()
    );
    assert_eq!(
        stopper.code(),
        0,
        "{}{}",
        stopper.stdout(),
        stopper.stderr()
    );
    let log = std::fs::read_to_string(&log).unwrap();
    assert!(
        log.contains("readers_returned true, writer_exited true"),
        "{log}"
    );
    assert!(
        !log.contains("exiting with the instance lock held"),
        "{log}"
    );
    assert!(!log.contains("ERROR"), "{log}");
    assert_ne!(lock_state(&d.path), LockProbe::Held);
    assert_eq!(recorded_exit(exit.path()), 0);
}

/// PR8-CL-14: two starters at once: one daemon serves, both exit 0 with its URL.
fn concurrent_starts() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let mut a = Proc::spawn(&mut cmd(&labels, &d.path, &["daemon", "start"], &[]));
    let mut b = Proc::spawn(&mut cmd(&labels, &d.path, &["daemon", "start"], &[]));
    assert_eq!(a.code(), 0, "{}{}", a.stdout(), a.stderr());
    assert_eq!(b.code(), 0, "{}{}", b.stdout(), b.stderr());
    let r = serving(&d.path);
    let url = format!("http://127.0.0.1:{}", r.port.unwrap());
    assert_eq!(url_of(&a.stdout()), url);
    assert_eq!(url_of(&b.stdout()), url);
    stop(&labels, &d.path);
}

/// PR8-CL-14: the first starter's child parked between the marker's temporary and its link;
/// the second start publishes the marker and serves; the first resumes, validates the marker,
/// reports `already_running`, and exits 0 with the same URL.
fn concurrent_first_start_at_marker() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let gate = Gate::new();
    let mut first = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["daemon", "start"],
        &[(MARKER_PAUSE, gate.path().as_os_str())],
    ));
    assert!(gate.reached(WAIT), "{}", first.stderr());
    let (code, out, err) = start(&labels, &d.path, &[], &[]);
    assert_eq!(code, 0, "{out}{err}");
    let url = url_of(&out);
    gate.release();
    assert_eq!(first.code(), 0, "{}{}", first.stdout(), first.stderr());
    assert_eq!(url_of(&first.stdout()), url);
    assert!(
        first.stderr().contains("another daemon holds"),
        "{}",
        first.stderr()
    );
    stop(&labels, &d.path);
}

/// PR8-CL-14: the winner (parked at step 9, then failing at bind) exits during its startup;
/// the loser, which the test sees look at the parked winner first, observes the exit and exits
/// 1 (both hold a test deadline, so the test's steps never race 15 s).
fn loser_sees_winner_exit() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let gate = Gate::new();
    let exit = tempfile::tempdir().unwrap();
    let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = held.local_addr().unwrap().port().to_string();
    let mut winner = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["daemon", "start", "--port", &port],
        &[
            (PARK_RECONCILER, gate.path().as_os_str()),
            (DEADLINE_MS, OsStr::new(HELD_DEADLINE)),
            (EXIT_RECORD, exit.path().as_os_str()),
        ],
    ));
    assert!(gate.reached(WAIT), "{}", winner.stderr());
    let marks = Gate::new();
    let mut loser = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["daemon", "start"],
        &[
            (DEADLINE_MS, OsStr::new(HELD_DEADLINE)),
            (DISCOVERY_MARKS, marks.path().as_os_str()),
        ],
    ));
    // The loser has looked at the parked winner (starting) before the winner is released.
    assert!(
        wait_for(|| marks.path().join("starting").exists()),
        "{}",
        loser.stderr()
    );
    gate.release();
    assert_eq!(winner.code(), 1, "{}", winner.stderr());
    // A record proves only that the released winner did not end at its gate (an exit there
    // records none); its value is not asserted.
    let _ = recorded_exit(exit.path());
    // Exit 1, not 4, and after a discovery that found no daemon: the loser saw the exit.
    assert_eq!(loser.code(), 1, "{}{}", loser.stdout(), loser.stderr());
    assert!(loser.stderr().contains("exited"), "{}", loser.stderr());
    assert!(
        marks.path().join("not_running").exists(),
        "the loser reported the exit without observing it"
    );
    drop(held);
}

/// PR8-CL-14: a start with `--port` other than the serving daemon's exits 1.
fn explicit_port_conflict() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let (code, out, err) = start(&labels, &d.path, &[], &[]);
    assert_eq!(code, 0, "{out}{err}");
    let port = serving(&d.path).port.unwrap();
    let other = if port == u16::MAX { port - 1 } else { port + 1 };
    let (code, out, err) = start(&labels, &d.path, &["--port", &other.to_string()], &[]);
    assert_eq!(code, 1, "{out}{err}");
    assert!(
        err.contains(&format!("on port {port}, not {other}")),
        "{err}"
    );
    stop(&labels, &d.path);
}

/// PR8-CL-14: a child that closes the channel without a line at once and exits 5 s later; the
/// starter reads the end and waits at a gate, which the test releases once the child has let
/// the lock go; a fault then brings the follow-up's cutoff forward to that moment. The
/// follow-up is bounded by that cutoff, so it observes nothing and the starter exits 1,
/// reporting the closed channel and that nothing (macOS) or no exit (Windows) was observed
/// before the deadline. A follow-up past the cutoff would see the free lock or the exit. The
/// start holds a test deadline, so its startup never races 15 s.
fn eof_follow_up_within_deadline() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let gate = Gate::new();
    let mut starter = Gated {
        gate: &gate,
        p: Proc::spawn(&mut cmd(
            &labels,
            &d.path,
            &["daemon", "start"],
            &[
                (EOF_CHILD_MS, OsStr::new("0")),
                (EXPIRE_AFTER_EOF, gate.path().as_os_str()),
                (DEADLINE_MS, OsStr::new(HELD_DEADLINE)),
            ],
        )),
    };
    assert!(
        gate.reached(WAIT),
        "the start never read the end of its channel"
    );
    assert!(
        wait_for(|| lock_state(&d.path) != LockProbe::Held),
        "the child kept the lock"
    );
    gate.release();
    let p = &mut starter.p;
    let (code, out, err) = (p.code(), p.stdout(), p.stderr());
    assert_eq!(code, 1, "{out}{err}");
    assert!(
        err.contains("closed its readiness channel without a verdict"),
        "{err}"
    );
    #[cfg(not(windows))]
    {
        assert!(
            err.contains("nothing could be observed before the deadline"),
            "{err}"
        );
        assert!(!err.contains("holds the state directory"), "{err}");
    }
    // The exit wait ends at the cutoff: that end is no observation of the daemon's state.
    #[cfg(windows)]
    {
        assert!(
            err.contains("exit was not observed before the deadline"),
            "{err}"
        );
        assert!(!err.contains("it exited"), "{err}");
        assert!(!err.contains("it is still running"), "{err}");
        assert!(
            !err.contains("the daemon exited before reporting readiness"),
            "{err}"
        );
    }
}

/// PR8-CL-14: a child that never writes: the starter exits 4 at 15 s naming the pending
/// launch, and does not kill it; released, the child serves (its verdict write fails and is
/// ignored) until `daemon stop`.
fn timeout_after_15_s_leaves_child() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let gate = Gate::new();
    let t = Instant::now();
    let (code, out, err) = start(
        &labels,
        &d.path,
        &[],
        &[(PARK_RECONCILER, gate.path().as_os_str())],
    );
    let took = t.elapsed();
    assert_eq!(code, 4, "{out}{err}");
    assert!(took >= READY_TIMEOUT, "{took:?}");
    assert!(
        err.contains("did not report readiness within 15 s"),
        "{err}"
    );
    assert!(err.contains("the pending launch is"), "{err}");
    assert!(gate.reached(Duration::ZERO));
    let pid = match discover(&d.path) {
        Discovery::Starting(r) => r.pid,
        other => panic!("the child is gone: {other:?}"),
    };
    gate.release();
    assert!(serves(&d.path));
    assert_eq!(serving(&d.path).pid, pid);
    stop(&labels, &d.path);
}

/// PR8-CL-14 (D10): a child that starts only after the starter timed out and removed its
/// readiness channel (paused before it opens its writer at step 1) continues and serves.
fn late_child_serves() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let gate = Gate::new();
    let t = Instant::now();
    let (code, out, err) = start(
        &labels,
        &d.path,
        &[],
        &[(READY_PAUSE, gate.path().as_os_str())],
    );
    assert_eq!(code, 4, "{out}{err}");
    assert!(t.elapsed() >= READY_TIMEOUT, "{:?}", t.elapsed());
    assert!(
        gate.reached(Duration::ZERO),
        "the child never reached step 1"
    );
    gate.release();
    assert!(serves(&d.path), "the late child did not serve");
    let r = serving(&d.path);
    assert_eq!(
        get_status(r.port.unwrap(), "/api/threads", Some(&token_of(&d.path))),
        200
    );
    stop(&labels, &d.path);
}

/// PR8-CL-14: the daemon that sent `ready` is stopped, and another started for the same
/// directory, before the starter acts on the verdict: the starter reports the stop (exit 1),
/// never the stopped daemon's URL. The starter, the stop, and the second start hold a test
/// deadline, so none races 15 s.
fn stopped_after_ready_is_not_reported_started() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let gate = Gate::new();
    let mut first = Gated {
        gate: &gate,
        p: Proc::spawn(&mut cmd(
            &labels,
            &d.path,
            &["daemon", "start"],
            &[
                (VERDICT_PAUSE, gate.path().as_os_str()),
                (DEADLINE_MS, OsStr::new(HELD_DEADLINE)),
            ],
        )),
    };
    let first = &mut first.p;
    assert!(gate.reached(WAIT), "{}", first.stderr());
    let stopped = serving(&d.path);
    stop_with(
        &labels,
        &d.path,
        &[(DEADLINE_MS, OsStr::new(HELD_DEADLINE))],
    );
    let (code, out, err) = start(
        &labels,
        &d.path,
        &[],
        &[(DEADLINE_MS, OsStr::new(HELD_DEADLINE))],
    );
    assert_eq!(code, 0, "{out}{err}");
    let second = serving(&d.path);
    assert_ne!(second.instance, stopped.instance);
    gate.release();
    assert_eq!(first.code(), 1, "{}{}", first.stdout(), first.stderr());
    assert!(
        !first.stdout().contains("daemon started"),
        "{}",
        first.stdout()
    );
    assert!(
        first.stderr().contains("stopped before the start finished"),
        "{}",
        first.stderr()
    );
    stop(&labels, &d.path);
}

/// PR8-CL-14: a start that finds the directory held by a daemon whose HTTP surface has shut
/// down (a shutdown participant holds it stopping, with its lock and record, until the test
/// releases it) does not report that daemon running: it gets `already_running` and reads the
/// `stopping` record while the daemon is held; released, the daemon exits, and the start
/// observes that and exits 1. After a logged failure or timeout of the `stopping` rewrite, the
/// start may read the record `serving` without an answer instead, and the same holds.
fn stopping_winner_is_not_reported_running() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let held = Gate::new();
    let exit = tempfile::tempdir().unwrap();
    let (code, out, err) = start(
        &labels,
        &d.path,
        &[],
        &[
            (SHUTDOWN_GATE, held.path().as_os_str()),
            (EXIT_RECORD, exit.path().as_os_str()),
        ],
    );
    assert_eq!(code, 0, "{out}{err}");
    let deadline = [(DEADLINE_MS, OsStr::new(HELD_DEADLINE))];
    let mut stopper = Proc::spawn(&mut cmd(&labels, &d.path, &["daemon", "stop"], &deadline));
    assert!(
        held.reached(WAIT),
        "the shutdown never reached its held participant"
    );
    let published = stopping_published(&d.path);
    let marks = Gate::new();
    let mut second = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["daemon", "start"],
        &[deadline[0], (DISCOVERY_MARKS, marks.path().as_os_str())],
    ));
    // The second start has read the held daemon's record before it is released: `stopping`,
    // or, after a missed rewrite, either state.
    let looked = |m: &str| marks.path().join(m).exists();
    assert!(
        wait_for(|| looked("stopping") || (!published && looked("serving"))),
        "{}",
        second.stderr()
    );
    held.release();
    assert_eq!(second.code(), 1, "{}{}", second.stdout(), second.stderr());
    assert!(
        !second.stdout().contains("already running"),
        "{}",
        second.stdout()
    );
    assert!(second.stderr().contains("exited"), "{}", second.stderr());
    assert!(
        marks.path().join("not_running").exists(),
        "the start reported the exit without observing it"
    );
    assert_eq!(
        stopper.code(),
        0,
        "{}{}",
        stopper.stdout(),
        stopper.stderr()
    );
    assert_eq!(discover(&d.path), Discovery::NotRunning);
    // A record proves only that the released daemon did not end at its gate (an exit there
    // records none); its value is not asserted: a daemon released after its 10 s shutdown
    // budget correctly exits 1 with its lock held at exit.
    let _ = recorded_exit(exit.path());
}

/// PR8-CL-14: the daemon whose serving check answered 200 begins its shutdown before the
/// start's last discovery (paused between them; a shutdown participant holds the daemon
/// stopping, with its lock and its `stopping` record, until the test releases it): that
/// discovery, which the test sees happen while the daemon is held, finds this daemon
/// `stopping`, so the start reports the stop (exit 1) only after it observed the exit, never the
/// URL. The starter and the stop hold a test deadline, so the test's steps never race 15 s. A
/// logged failure or timeout of the `stopping` rewrite can leave the record `serving`: if that
/// discovery found this daemon `serving`, the start reports it started (exit 0), and it may
/// only then.
fn stopping_after_the_answer_is_not_reported_started() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let gate = Gate::new();
    let held = Gate::new();
    let recheck = Gate::new();
    let marks = Gate::new();
    let exit = tempfile::tempdir().unwrap();
    let mut starter = Gated {
        gate: &gate,
        p: Proc::spawn(&mut cmd(
            &labels,
            &d.path,
            &["daemon", "start"],
            &[
                (SERVE_PAUSE, gate.path().as_os_str()),
                (RECHECK_MARK, recheck.path().as_os_str()),
                (DISCOVERY_MARKS, marks.path().as_os_str()),
                (SHUTDOWN_GATE, held.path().as_os_str()),
                (EXIT_RECORD, exit.path().as_os_str()),
                (DEADLINE_MS, OsStr::new(HELD_DEADLINE)),
            ],
        )),
    };
    assert!(gate.reached(WAIT), "the serving check never answered");
    let expected = serving(&d.path).instance;
    let mut stopper = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["daemon", "stop"],
        &[(DEADLINE_MS, OsStr::new(HELD_DEADLINE))],
    ));
    assert!(
        held.reached(WAIT),
        "the shutdown never reached its held participant"
    );
    let published = stopping_published(&d.path);
    gate.release();
    assert!(
        recheck.reached(WAIT),
        "the start's last discovery did not run while the daemon was held"
    );
    let seen = std::fs::read_to_string(recheck.path().join("seen")).unwrap();
    held.release();
    let p = &mut starter.p;
    let (code, out, err) = (p.code(), p.stdout(), p.stderr());
    if seen == format!("serving {expected}") {
        // A record once `stopping` never says `serving` again: only a missed rewrite gets here.
        assert!(
            !published,
            "the last discovery found `serving` after `stopping`"
        );
        assert_eq!(code, 0, "{out}{err}");
        assert!(out.contains("daemon started"), "{out}");
    } else {
        assert_eq!(seen, format!("stopping {expected}"));
        assert_eq!(code, 1, "{out}{err}");
        assert!(!out.contains("daemon started"), "{out}");
        assert!(err.contains("stopped before the start finished"), "{err}");
        assert!(
            marks.path().join("not_running").exists(),
            "the start reported the stop without observing the exit"
        );
    }
    assert_eq!(
        stopper.code(),
        0,
        "{}{}",
        stopper.stdout(),
        stopper.stderr()
    );
    // A record proves only that the released daemon did not end at its gate (an exit there
    // records none); its value is not asserted: a daemon released after its 10 s shutdown
    // budget correctly exits 1 with its lock held at exit.
    let _ = recorded_exit(exit.path());
}

/// PR8-CL-14: the serving check answered 200, and a fault then brings the start's cutoff
/// forward to that moment before its last discovery (and marks that it got there): the start
/// times out (exit 4) saying that serving was not confirmed, never that the daemon did not
/// answer. The start holds a test deadline, so its startup never races 15 s. The daemon serves
/// on.
fn late_discovery_after_the_answer_claims_no_state() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let expired = Gate::new();
    let (code, out, err) = start(
        &labels,
        &d.path,
        &[],
        &[
            (EXPIRE_AFTER_ANSWER, expired.path().as_os_str()),
            (DEADLINE_MS, OsStr::new(HELD_DEADLINE)),
        ],
    );
    assert!(
        expired.reached(Duration::ZERO),
        "the start never brought its cutoff forward after a 200: {out}{err}"
    );
    assert_eq!(code, 4, "{out}{err}");
    assert!(err.contains("was not confirmed within 15 s"), "{err}");
    assert!(!err.contains("did not answer"), "{err}");
    assert!(!out.contains("daemon started"), "{out}");
    let _ = serving(&d.path);
    stop(&labels, &d.path);
}

/// PR8-CL-14: a winner parked at step 9 (starting, the lock held) for longer than a second
/// start's deadline: that start gets `already_running` and times out (exit 4) saying no daemon
/// was confirmed serving, never asserting that a daemon holds the directory.
fn unconfirmed_winner_claims_no_holder() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let gate = Gate::new();
    let _winner = Gated {
        gate: &gate,
        p: Proc::spawn(&mut cmd(
            &labels,
            &d.path,
            &["daemon", "start"],
            &[(PARK_RECONCILER, gate.path().as_os_str())],
        )),
    };
    assert!(gate.reached(WAIT), "the winner never parked");
    let (code, out, err) = start(&labels, &d.path, &[], &[]);
    assert_eq!(code, 4, "{out}{err}");
    assert!(err.contains("another daemon holds"), "{err}");
    assert!(
        err.contains("no daemon was confirmed serving") && err.contains("within 15 s"),
        "{err}"
    );
    assert!(!err.contains("but did not report serving"), "{err}");
    gate.release();
    assert!(serves(&d.path));
    stop(&labels, &d.path);
}

/// PR8-CL-20: `chd_`, `chdt_`, `chdp_` secrets in a message, a field, and a span field of a
/// component's `tracing` call are redacted in `daemon.log`.
fn detached_log_is_redacted() {
    let labels = Labels::new();
    let d = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let (code, out, err) = start(&labels, &d.path, &[], &[(LOG_MARKERS, OsStr::new("1"))]);
    assert_eq!(code, 0, "{out}{err}");
    stop(&labels, &d.path);
    let log = std::fs::read_to_string(d.path.join(names::LOG)).unwrap();
    assert!(log.contains("LOG-MARKER"), "{log}");
    for t in [TOKEN_MSG, TOKEN_FIELD, TOKEN_SPAN] {
        assert!(!log.contains(t), "{t} in {log}");
    }
}

/// PR8-CL-20: starts whose state directory path carries a token: neither the `fail` line the
/// starter repeats (a refused directory) nor the starter's own message naming the log (a child
/// that exits without a verdict) contains it.
fn startup_failure_output_is_redacted() {
    let labels = Labels::new();
    let tmp = support::temp_parent();
    let token = format!("chd_{}", "Q".repeat(43));
    let refused = tmp.path().join(&token);
    std::fs::create_dir(&refused).unwrap();
    std::fs::write(refused.join("unrelated"), b"x").unwrap();
    let (code, out, err) = start(&labels, &refused, &[], &[]);
    assert_eq!(code, 1, "{out}{err}");
    assert!(err.contains("state_dir"), "{err}");
    assert!(err.contains("chd_<redacted>"), "{err}");
    assert!(!out.contains(&token) && !err.contains(&token), "{out}{err}");
    let silent = tmp.path().join("s").join(&token);
    let (code, out, err) = start(&labels, &silent, &[], &[(EOF_CHILD_MS, OsStr::new("0"))]);
    assert_eq!(code, 1, "{out}{err}");
    assert!(
        err.contains("closed its readiness channel without a verdict"),
        "{err}"
    );
    assert!(err.contains("chd_<redacted>"), "{err}");
    assert!(!out.contains(&token) && !err.contains(&token), "{out}{err}");
}

/// PR8-CL-23: a relative `--state-dir` from another working directory: the child serves the
/// absolute directory (its own working directory is the temp directory).
fn child_receives_the_resolved_dir() {
    let labels = Labels::new();
    let d: Dir = state();
    let _stop = StopOnDrop(&labels, &d.path);
    let mut c = faults::chaldea(&labels, &[OsStr::new("--state-dir"), OsStr::new("state")]);
    let port = support::reserve_port().to_string();
    c.args(["daemon", "start", "--port", &port])
        .current_dir(d.tmp.path());
    let mut p = Proc::spawn(&mut c);
    assert_eq!(p.code(), 0, "{}{}", p.stdout(), p.stderr());
    let r = serving(&d.path);
    assert!(
        p.stdout().contains(&format!("(pid {})", r.pid)),
        "{}",
        p.stdout()
    );
    stop(&labels, &d.path);
}
