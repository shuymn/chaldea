//! Windows binary tests: PR8-CL-9 (Ctrl-C and Ctrl-Break stop a serving daemon, also one that
//! inherited Ctrl-C ignored), the stop listener half of PR8-CL-15 (the stop event is
//! global, owner-only, and stops the daemon; a live target without an event is reported),
//! process setup without a console, PR8-CL-11 and CL-12 (the parent job: `daemon start` breaks
//! away when the job allows it and refuses otherwise; a detached child in any job fails; a
//! foreground daemon in a job warns), CL-13's console half (a detached daemon has none), and
//! the refusal of `daemon start --launchd`.
//!
//! The job cases run `daemon start` in a helper this test assigns to a `fake::TestJob` before
//! telling it to go (on stdin); each prints its steps to stderr, so a CI log names the step a
//! failure stopped at.
#![cfg(windows)]

mod support;

use std::ffi::OsStr;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use chaldea_daemon::lifecycle::{
    Discovery, DiscoveryRecord, Evidence, LockProbe, RecordState, discover, names,
};
use chaldea_pty_runtime::fake::{self, CtrlEvent, TestJob};
use chaldea_pty_runtime::host::{self, JobLimits};
use support::{
    Proc, chaldea, get_status, helper_cmd, lock_state, marked_dir, report, run_cmd, run_helper,
    run_to_exit, serving_record, state, token_of, wait_for,
};

/// `CREATE_NEW_CONSOLE` and `CREATE_NEW_PROCESS_GROUP` (`winbase.h`).
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

const EVENT: &str = "CHALDEA_CL9_EVENT";

/// In a helper on its own console: ignore Ctrl-C (an attribute the daemon inherits, as from
/// `start /b`), start a daemon there, send the event, and report the exit code and the lock.
/// Each step is printed to stderr, so a failure names the step it stopped at.
fn on_new_console(event: &str) {
    let dir = state();
    fake::ignore_ctrl_c().unwrap();
    eprintln!("cl9 {event}: the helper ignores Ctrl-C; the daemon inherits that");
    let mut cmd = run_cmd(&dir.path, None);
    if event == "break" {
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP);
    }
    let mut d = Proc::spawn(&mut cmd);
    eprintln!("cl9 {event}: daemon pid {}", d.pid());
    let port = d.serving();
    eprintln!("cl9 {event}: serving on {port}");
    let attached = fake::console_processes().unwrap();
    eprintln!("cl9 {event}: console processes {attached:?}");
    assert!(
        attached.contains(&d.pid()),
        "{attached:?} lacks {}",
        d.pid()
    );
    match event {
        "c" => fake::send_ctrl_event(CtrlEvent::CtrlC, 0).unwrap(),
        _ => fake::send_ctrl_event(CtrlEvent::CtrlBreak, d.pid()).unwrap(),
    }
    eprintln!("cl9 {event}: event sent");
    let status = d.wait_within(Duration::from_secs(20));
    eprintln!(
        "cl9 {event}: daemon exited {status:?}; its stderr:\n{}",
        d.stderr()
    );
    report(&format!(
        "code={} lock={:?}",
        status.code().unwrap_or(-1),
        lock_state(&dir.path)
    ));
}

#[test]
fn ctrl_c_and_ctrl_break_stop() {
    if let Ok(event) = std::env::var(EVENT) {
        on_new_console(&event);
        return;
    }
    for event in ["c", "break"] {
        let got = run_helper(
            "ctrl_c_and_ctrl_break_stop",
            &[(EVENT, OsStr::new(event))],
            Duration::from_secs(90),
            |c| {
                c.creation_flags(CREATE_NEW_CONSOLE);
            },
        );
        assert_eq!(got, format!("code=0 lock={:?}", LockProbe::Free), "{event}");
    }
}

#[test]
fn stop_event_is_global() {
    let dir = state();
    let mut d = Proc::spawn(&mut run_cmd(&dir.path, None));
    d.serving();
    let r = serving_record(&dir.path);
    let name = host::stop_event_name(&r.instance);
    assert!(name.starts_with("Global\\"), "{name}");
    let (_owner, allows) = fake::event_sids(&name).unwrap();
    assert_eq!(allows, vec![fake::user_sid().unwrap()]);
    fake::set_stop_event(&name).unwrap();
    assert_eq!(d.code(), 0, "{}", d.stderr());
    assert_eq!(lock_state(&dir.path), LockProbe::Free);
}

/// Process setup without a console (`DETACHED_PROCESS`): the daemon starts, and the stop
/// event stops it.
#[test]
fn setup_without_console_can_start_and_stop() {
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    let dir = state();
    let mut cmd = run_cmd(&dir.path, None);
    cmd.creation_flags(DETACHED_PROCESS);
    let mut daemon = Proc::spawn(&mut cmd);

    daemon.serving();
    let record = serving_record(&dir.path);
    assert_eq!(record.pid, daemon.pid());
    fake::set_stop_event(&host::stop_event_name(&record.instance)).unwrap();
    assert_eq!(daemon.code(), 0, "{}", daemon.stderr());
    assert_eq!(lock_state(&dir.path), LockProbe::Free);
}

// ---- The parent job (PR8-CL-11, CL-12) and the console (CL-13) ----

const ROLE: &str = "CHALDEA_JOB_ROLE";
const DIR: &str = "CHALDEA_JOB_DIR";

fn limits(kill_on_close: bool, breakaway_ok: bool, silent_breakaway_ok: bool) -> JobLimits {
    JobLimits {
        kill_on_close,
        breakaway_ok,
        silent_breakaway_ok,
    }
}

/// Waits for `go` on stdin (sent once the parent assigned this helper to its jobs).
fn wait_go() {
    let mut line = String::new();
    let _ = std::io::stdin().read_line(&mut line);
    eprintln!(
        "helper {}: go; job state {:?}",
        std::process::id(),
        host::job_state()
    );
}

/// Runs `test` as a helper with `role` and the state directory `dir`, assigned to `jobs` in
/// order (a second job nests under the first) before it goes; returns its report.
fn helper_in_jobs(test: &str, role: &str, dir: &Path, jobs: &[&TestJob]) -> String {
    let mut cmd = helper_cmd(test, &[(ROLE, OsStr::new(role)), (DIR, dir.as_os_str())]);
    cmd.stdin(Stdio::piped());
    let mut p = Proc::spawn(&mut cmd);
    for j in jobs {
        j.assign(p.pid()).unwrap();
    }
    eprintln!(
        "parent: helper {} assigned to {} job(s)",
        p.pid(),
        jobs.len()
    );
    p.child.stdin.take().unwrap().write_all(b"go\n").unwrap();
    let code = p.wait_within(Duration::from_secs(90)).code();
    let out = p.stdout();
    eprintln!(
        "parent: helper {role} exited {code:?}; stderr:\n{}",
        p.stderr()
    );
    assert_eq!(code, Some(0), "helper {role}\nstdout:\n{out}");
    out.lines()
        .find_map(|l| l.find("@@ ").map(|i| l[i + 3..].to_owned()))
        .unwrap_or_else(|| panic!("no report from helper {role}\nstdout:\n{out}"))
}

/// The helper's `chaldea --state-dir <dir> daemon start`: `code=<n>` and its output.
fn start_in_helper(dir: &Path) {
    wait_go();
    let (code, out, err) = run_to_exit(
        chaldea(&[], &[])
            .arg("--state-dir")
            .arg(dir)
            .args(["daemon", "start"]),
    );
    eprintln!("helper: daemon start exited {code}\nstdout:\n{out}stderr:\n{err}");
    report(&format!("code={code} {}", err.replace('\n', " ")));
}

/// Stops the daemon serving `dir` (through `daemon stop`), if any.
fn stop_dir(dir: &Path) {
    if !matches!(discover(dir), Discovery::NotRunning) {
        let (code, out, err) = run_to_exit(
            chaldea(&[], &[])
                .arg("--state-dir")
                .arg(dir)
                .args(["daemon", "stop"]),
        );
        eprintln!("stop: {code} {out}{err}");
    }
}

struct StopOnDrop<'a>(&'a Path);

impl Drop for StopOnDrop<'_> {
    fn drop(&mut self) {
        stop_dir(self.0);
    }
}

/// PR8-CL-11: the daemon a start from inside `job` launched runs in no job, records so, and
/// keeps serving after the job is closed; then `daemon stop` stops it.
fn assert_broke_away(d: &Path, job: TestJob) {
    let r = serving_record(d);
    eprintln!("parent: daemon pid {}, evidence {:?}", r.pid, r.evidence);
    assert!(
        !job.contains(r.pid).unwrap(),
        "the daemon is in the test's job"
    );
    assert!(
        !fake::process_in_any_job(r.pid).unwrap(),
        "the daemon is in a job"
    );
    let ev = r.evidence.job.clone().expect("job evidence");
    assert_eq!(ev["in_job"], false, "{ev}");
    assert_eq!(r.detached.as_deref(), Some("windows"));
    job.close();
    std::thread::sleep(Duration::from_millis(500));
    let after = serving_record(d);
    assert_eq!(after.instance, r.instance);
    assert_eq!(
        get_status(after.port.unwrap(), "/api/threads", Some(&token_of(d))),
        200
    );
    let (code, out, err) = run_to_exit(
        chaldea(&[], &[])
            .arg("--state-dir")
            .arg(d)
            .args(["daemon", "stop"]),
    );
    assert_eq!(code, 0, "{out}{err}");
}

/// PR8-CL-11: `daemon start` run in a helper inside a kill-on-close job with `BREAKAWAY_OK`
/// launches with the explicit breakaway.
#[test]
fn start_breaks_away_from_a_kill_on_close_job_with_breakaway() {
    if std::env::var(ROLE).as_deref() == Ok("start") {
        start_in_helper(Path::new(&std::env::var_os(DIR).unwrap()));
        return;
    }
    let d = state();
    let _stop = StopOnDrop(&d.path);
    let job = TestJob::new(limits(true, true, false)).unwrap();
    let got = helper_in_jobs(
        "start_breaks_away_from_a_kill_on_close_job_with_breakaway",
        "start",
        &d.path,
        &[&job],
    );
    assert!(got.starts_with("code=0"), "{got}");
    assert_broke_away(&d.path, job);
}

/// `CREATE_SUSPENDED` (`winbase.h`).
const CREATE_SUSPENDED: u32 = 0x0000_0004;

/// PR8-CL-11: the starter itself is in a kill-on-close job with only `SILENT_BREAKAWAY_OK`
/// (created suspended, assigned, its membership checked, then resumed), so its own job check
/// sees that job and launches without the flag; the child breaks away implicitly.
#[test]
fn start_breaks_away_from_a_kill_on_close_job_with_silent_breakaway() {
    let d = state();
    let _stop = StopOnDrop(&d.path);
    let job = TestJob::new(limits(true, false, true)).unwrap();
    let mut c = chaldea(&[], &[]);
    c.arg("--state-dir")
        .arg(&d.path)
        .args(["daemon", "start"])
        .creation_flags(CREATE_SUSPENDED);
    let mut starter = Proc::spawn(&mut c);
    job.assign(starter.pid()).unwrap();
    assert!(
        job.contains(starter.pid()).unwrap(),
        "the starter is not in the job"
    );
    assert!(fake::resume_process(starter.pid()).unwrap() >= 1);
    let code = starter.wait_within(Duration::from_secs(60)).code();
    let (out, err) = (starter.stdout(), starter.stderr());
    eprintln!("parent: starter exited {code:?}\nstdout:\n{out}stderr:\n{err}");
    assert_eq!(code, Some(0), "{out}{err}");
    assert!(err.contains("breakaway: not requested"), "{err}");
    assert_broke_away(&d.path, job);
}

/// The daemon holds no handle of the starter's caller: a caller whose second, inheritable
/// handle to the starter's stdout pipe was inherited by the starter reads stdout to its end
/// once the starter exits, while the daemon still serves (run in a helper, so no other test's
/// child inherits that handle).
#[test]
fn daemon_holds_no_caller_handle() {
    if std::env::var(ROLE).as_deref() == Ok("pipe") {
        let dir = std::path::PathBuf::from(std::env::var_os(DIR).unwrap());
        let (mut r, w) = std::io::pipe().unwrap();
        let extra = w.try_clone().unwrap();
        fake::make_inheritable(&extra).unwrap();
        let mut c = chaldea(&[], &[]);
        c.arg("--state-dir")
            .arg(&dir)
            .args(["daemon", "start"])
            .stdout(Stdio::from(w))
            .stderr(Stdio::null());
        let mut starter = chaldea_daemon::lifecycle::spawn_locked(&mut c).unwrap();
        drop(c);
        drop(extra);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut s = String::new();
            let _ = std::io::Read::read_to_string(&mut r, &mut s);
            let _ = tx.send(s);
        });
        let end = std::time::Instant::now() + Duration::from_secs(60);
        let code = loop {
            if let Some(s) = starter.try_wait().unwrap() {
                break s.code();
            }
            assert!(std::time::Instant::now() < end, "the starter did not exit");
            std::thread::sleep(Duration::from_millis(20));
        };
        let out = rx.recv_timeout(Duration::from_secs(10));
        let serving = matches!(discover(&dir), Discovery::Serving(_));
        report(&format!(
            "code={code:?} eof={} serving={serving} out={}",
            out.is_ok(),
            out.unwrap_or_default().replace('\n', " ")
        ));
        return;
    }
    let d = state();
    let _stop = StopOnDrop(&d.path);
    let got = support::run_helper(
        "daemon_holds_no_caller_handle",
        &[(ROLE, OsStr::new("pipe")), (DIR, d.path.as_os_str())],
        Duration::from_secs(90),
        |_| {},
    );
    assert!(
        got.starts_with("code=Some(0) eof=true serving=true out=daemon started: "),
        "{got}"
    );
}

/// PR8-CL-12: inside a job that allows no breakaway, `daemon start` exits 1 with the refusal
/// before any spawn: no daemon, no state directory.
#[test]
fn start_refuses_a_job_without_breakaway() {
    if std::env::var(ROLE).as_deref() == Ok("start") {
        start_in_helper(Path::new(&std::env::var_os(DIR).unwrap()));
        return;
    }
    let d = state();
    let _stop = StopOnDrop(&d.path);
    let job = TestJob::new(limits(true, false, false)).unwrap();
    let got = helper_in_jobs(
        "start_refuses_a_job_without_breakaway",
        "start",
        &d.path,
        &[&job],
    );
    assert!(got.starts_with("code=1"), "{got}");
    assert!(
        got.contains("runs inside a job that Chaldea cannot leave"),
        "{got}"
    );
    assert!(!d.path.exists(), "the state directory was created");
}

/// PR8-CL-12: a detached child launched directly into a job (no starter) fails with
/// `parent_job`, exits 1, and leaves the lock untaken.
#[test]
fn child_rejects_any_job() {
    if std::env::var(ROLE).as_deref() == Ok("child") {
        wait_go();
        let dir = std::env::var_os(DIR).unwrap();
        let mut c = chaldea(&[], &[]);
        c.arg("--state-dir").arg(&dir).args([
            "daemon",
            "run",
            "--detached-child",
            "--ready",
            "stdout",
        ]);
        let mut p = Proc::spawn(&mut c);
        let code = p.wait_within(Duration::from_secs(30)).code();
        report(&format!(
            "code={code:?} line={}",
            p.stdout().lines().next().unwrap_or("")
        ));
        return;
    }
    let d = state();
    let _stop = StopOnDrop(&d.path);
    let job = TestJob::new(limits(true, false, false)).unwrap();
    let got = helper_in_jobs("child_rejects_any_job", "child", &d.path, &[&job]);
    assert!(
        got.starts_with("code=Some(1) line=fail parent_job "),
        "{got}"
    );
    assert_ne!(lock_state_or_missing(&d.path), LockProbe::Held);
}

fn lock_state_or_missing(dir: &Path) -> LockProbe {
    chaldea_daemon::lifecycle::probe(dir).unwrap_or(LockProbe::Missing)
}

/// PR8-CL-12: an outer kill-on-close job without breakaway and an inner one with
/// `BREAKAWAY_OK`: the start fails (the starter's refusal or the child's `parent_job`), never
/// a daemon left in a job.
#[test]
fn nested_outer_job_refuses() {
    if std::env::var(ROLE).as_deref() == Ok("start") {
        start_in_helper(Path::new(&std::env::var_os(DIR).unwrap()));
        return;
    }
    let d = state();
    let _stop = StopOnDrop(&d.path);
    let outer = TestJob::new(limits(true, false, false)).unwrap();
    let inner = TestJob::new(limits(false, true, false)).unwrap();
    let got = helper_in_jobs(
        "nested_outer_job_refuses",
        "start",
        &d.path,
        &[&outer, &inner],
    );
    assert!(got.starts_with("code=1"), "{got}");
    assert!(
        got.contains("parent_job") || got.contains("cannot leave"),
        "{got}"
    );
    assert!(matches!(discover(&d.path), Discovery::NotRunning));
}

/// PR8-CL-12: a foreground daemon in a job warns and serves.
#[test]
fn foreground_in_a_job_warns() {
    if std::env::var(ROLE).as_deref() == Ok("run") {
        wait_go();
        let dir = std::path::PathBuf::from(std::env::var_os(DIR).unwrap());
        let mut daemon = Proc::spawn(&mut run_cmd(&dir, None));
        daemon.serving();
        let warned = daemon.stderr().contains("runs inside a job");
        let code = daemon.stop_and_wait(&dir);
        report(&format!("warned={warned} code={code}"));
        return;
    }
    let d = state();
    let _stop = StopOnDrop(&d.path);
    let job = TestJob::new(limits(true, false, false)).unwrap();
    let got = helper_in_jobs("foreground_in_a_job_warns", "run", &d.path, &[&job]);
    assert_eq!(got, "warned=true code=0");
}

/// PR8-CL-13 (Windows): a detached daemon has no console and records so.
#[test]
fn detached_child_has_no_console() {
    let d = state();
    let _stop = StopOnDrop(&d.path);
    let (code, out, err) = run_to_exit(
        chaldea(&[], &[])
            .arg("--state-dir")
            .arg(&d.path)
            .args(["daemon", "start"]),
    );
    assert_eq!(code, 0, "{out}{err}");
    let r = serving_record(&d.path);
    assert_eq!(r.evidence.console, Some(false), "{:?}", r.evidence);
    assert_eq!(r.detached.as_deref(), Some("windows"));
}

/// `daemon start --launchd` off macOS: a usage error (exit 2) naming the flag, before the state
/// directory is resolved or created.
#[test]
fn launchd_flag_is_refused() {
    let d = state();
    let (code, out, err) = run_to_exit(chaldea(&[], &[]).arg("--state-dir").arg(&d.path).args([
        "daemon",
        "start",
        "--launchd",
    ]));
    assert_eq!(code, 2, "{out}{err}");
    assert!(
        err.contains("--launchd is available on macOS only"),
        "{err}"
    );
    assert!(!d.path.exists(), "the state directory was created");
}

/// PR8-CL-15: a live process holding the lock with a valid record of itself and no stop event:
/// `daemon stop` reports it and exits 1, signalling nothing.
#[test]
fn no_listener_is_reported() {
    if std::env::var(ROLE).as_deref() == Ok("holder") {
        let dir = std::path::PathBuf::from(std::env::var_os(DIR).unwrap());
        let lock = std::fs::File::create(dir.join(names::LOCK)).unwrap();
        lock.try_lock().unwrap();
        let me = host::current_identity().unwrap();
        let record = DiscoveryRecord {
            version: 1,
            instance: uuid::Uuid::new_v4().to_string(),
            pid: me.pid,
            start_time: me.start_time,
            state: RecordState::Serving,
            port: Some(1),
            url: None,
            started_at: String::new(),
            detached: None,
            evidence: Evidence::default(),
        };
        support::write_private(
            &dir.join(names::RECORD),
            &serde_json::to_vec(&record).unwrap(),
        );
        report("holding");
        let mut line = String::new();
        let _ = std::io::stdin().read_line(&mut line);
        drop(lock);
        return;
    }
    let d = state();
    marked_dir(&d.path);
    let mut cmd = helper_cmd(
        "no_listener_is_reported",
        &[(ROLE, OsStr::new("holder")), (DIR, d.path.as_os_str())],
    );
    cmd.stdin(Stdio::piped());
    let mut holder = Proc::spawn(&mut cmd);
    assert!(
        wait_for(|| holder.stdout().contains("@@ holding")),
        "{}",
        holder.stderr()
    );
    let (code, out, err) = run_to_exit(
        chaldea(&[], &[])
            .arg("--state-dir")
            .arg(&d.path)
            .args(["daemon", "stop"]),
    );
    assert_eq!(code, 1, "{out}{err}");
    assert!(err.contains("without a stop listener"), "{err}");
    assert!(
        holder.child.try_wait().unwrap().is_none(),
        "the holder was stopped"
    );
    drop(holder.child.stdin.take());
    assert_eq!(holder.code(), 0, "{}", holder.stderr());
}
