//! Shared helpers of the `chaldea` binary tests: the binary started through `spawn_locked`,
//! its stderr captured, every wait bounded, and a stop by signal (Unix) or by the instance's
//! stop event (Windows).

#![allow(
    dead_code,
    clippy::missing_panics_doc,
    reason = "each test file uses part of these helpers"
)]

use std::ffi::OsStr;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chaldea_daemon::lifecycle::{
    Discovery, DiscoveryRecord, LockProbe, STATE_DIR_ENV, discover, names, probe, spawn_locked,
};

pub mod faults;
#[path = "../../../daemon/tests/support/lifecycle.rs"]
mod lifecycle;
#[cfg(unix)]
pub mod role;
pub mod runner;
#[allow(unused_imports, reason = "each test file uses part of these helpers")]
pub use lifecycle::{kill_and_reap, open_store, token_of};

/// Every bounded wait of these tests.
pub const WAIT: Duration = Duration::from_secs(30);

/// How long a wait for an exit then waits for the output collectors.
const DRAIN: Duration = Duration::from_secs(10);

thread_local! {
    /// The watchdogs this test's thread has spent (gates, G1 in [`faults`]).
    static SPENT: std::cell::Cell<Duration> = const { std::cell::Cell::new(Duration::ZERO) };
}

/// Adds a test-side wait's watchdog to its thread's total (G1 in [`faults`]).
pub fn spend(watchdog: Duration) {
    SPENT.with(|s| s.set(s.get() + watchdog));
}

/// The watchdogs this thread has spent.
#[must_use]
pub fn spent() -> Duration {
    SPENT.with(std::cell::Cell::get)
}

/// Waits for a write's reply for at most [`WAIT`] (the writer may be parked by a fault) and
/// returns the job's value.
pub fn settle<R: Send + 'static>(ticket: chaldea_daemon::store::WriteTicket<R>) -> R {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(ticket.blocking_wait().map_err(|e| e.to_string()));
    });
    rx.recv_timeout(WAIT)
        .expect("the write's reply did not arrive in time")
        .expect("the write failed")
}
const POLL: Duration = Duration::from_millis(20);

/// A fresh state directory path (absent) under a private temp directory.
pub struct Dir {
    pub tmp: TempParent,
    pub path: PathBuf,
}

/// A test's private directory, removed with its contents when dropped.
pub struct TempParent(PathBuf);

impl TempParent {
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempParent {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Set by the Windows WMI lane (`scripts/windows-tests.ps1`): the run's own directory, under
/// which every test directory of the run is created, so its cleanup finds them all there.
pub const TEST_ROOT_ENV: &str = "CHALDEA_TEST_ROOT";

/// The parent of every test directory: under [`TEST_ROOT_ENV`] when set; otherwise on macOS
/// under the OS temp directory and on Windows under `FOLDERID_LocalAppData` (not `%TEMP%`,
/// which can be redirected). Created with `host::create_private_dir`, as the daemon creates its
/// state directory, so its owner is this account whatever owner the process's token gives new
/// objects (an elevated administrator's token gives them `Administrators`); asserted private.
#[must_use]
pub fn temp_parent() -> TempParent {
    use chaldea_pty_runtime::host::{self, EntryKind, Privacy};
    #[cfg(windows)]
    let default = || host::default_state_base().unwrap();
    #[cfg(not(windows))]
    let default = std::env::temp_dir;
    let base = std::env::var_os(TEST_ROOT_ENV).map_or_else(default, PathBuf::from);
    let path = base.join(format!(".chaldea-test-{}", uuid::Uuid::new_v4().simple()));
    host::create_private_dir(&path).unwrap();
    let tmp = TempParent(path);
    assert_eq!(
        host::privacy(tmp.path(), EntryKind::Directory).unwrap(),
        Privacy::Private,
        "{}",
        tmp.path().display()
    );
    tmp
}

#[must_use]
pub fn state() -> Dir {
    let tmp = temp_parent();
    let path = tmp.path().join("state");
    Dir { tmp, path }
}

/// `name`, opened (created if absent) for a test's file lock, in one directory per account
/// whatever the test's temp directory: on macOS the OS temp directory (`TMPDIR`, per account),
/// on Windows `FOLDERID_LocalAppData` (the WMI lane of `scripts/windows-tests.ps1` sets its
/// own `TEMP` and `TMP`, not the known folder). Exclusive locks on it exclude each other per
/// handle, between threads of one process as between processes (`flock` on Unix, `LockFileEx`
/// on Windows).
#[must_use]
pub fn lock_file(name: &str) -> std::fs::File {
    #[cfg(windows)]
    let base = chaldea_pty_runtime::host::default_state_base().unwrap();
    #[cfg(not(windows))]
    let base = std::env::temp_dir();
    let path = base.join(name);
    // A regular file only: opening a FIFO for writing would wait for a reader.
    if let Ok(m) = std::fs::symlink_metadata(&path) {
        assert!(m.is_file(), "{} is not a regular file", path.display());
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .unwrap();
    assert!(file.metadata().unwrap().is_file(), "{}", path.display());
    file
}

/// The ports [`reserve_port`] hands out: outside the design's range (7373–7472), which a
/// daemon started without `--port` or a saved port scans, and outside 7473–7672, which older
/// revisions of these tests chose from without a lock; below the dynamic port range of macOS
/// and Windows (49152–65535 by default), so the OS does not hand one to an outgoing
/// connection.
const RESERVED: std::ops::RangeInclusive<u16> = 7700..=7899;

/// The lock files of this process's reserved ports, held until it exits.
static RESERVATIONS: Mutex<Vec<std::fs::File>> = Mutex::new(Vec::new());

/// A port for a daemon's `--port` that no other test of this protocol, in this process or
/// another, gives its daemon until this process exits, so it stays this test's across the
/// daemon's restarts on its saved port. A test holds an exclusive lock on
/// `chaldea-test-port-<p>.lock` (see [`lock_file`]) for each port it reserves and skips ports
/// locked by another; a port is taken only if it also binds, which skips one a process
/// outside the protocol holds now (such as a daemon left running by a test process that was
/// killed). The probe's socket exists only under the spawn lock, so no child this process
/// creates meanwhile inherits it.
///
/// Limits, of this and of [`range_turn`]: a process outside the protocol (any program, a test
/// run of a revision before these locks, or on macOS one with another `TMPDIR`, whose lock
/// files are other files) can still bind a reserved port after the probe, before the daemon
/// binds it or between its restarts, or a port of the range during a turn; the daemon then
/// fails `port_unavailable`. A reservation is released only when its process exits, also for
/// a test that already finished, so test processes running at once share the 200 ports of
/// [`RESERVED`]; once every one is locked or bound, this panics. A test whose stop fails
/// releases its turn as it unwinds, without its daemon's exit confirmed (it is failing
/// already).
#[must_use]
pub fn reserve_port() -> u16 {
    for p in RESERVED {
        let file = lock_file(&format!("chaldea-test-port-{p}.lock"));
        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => continue,
            Err(std::fs::TryLockError::Error(e)) => panic!("port {p}'s lock: {e}"),
        }
        let binds = chaldea_pty_runtime::with_spawn_lock(|| {
            std::net::TcpListener::bind(("127.0.0.1", p)).is_ok()
        });
        if binds {
            RESERVATIONS.lock().unwrap().push(file);
            return p;
        }
    }
    panic!(
        "no port of {}–{} is free to reserve",
        RESERVED.start(),
        RESERVED.end()
    );
}

/// The lock file of the port range's turn (see [`range_turn`]).
const RANGE_LOCK: &str = "chaldea-test-port-range.lock";
/// How long a test waits for the range's turn.
const RANGE_WAIT: Duration = Duration::from_secs(600);

/// Waits for the port range's turn and returns it; the turn ends when the returned file
/// closes, on drop or at the process's exit. A test whose daemon chooses from the range
/// (7373–7472) holds it from before the daemon starts until its stop is confirmed, so no other
/// such test, in this process or another, starts or stops a daemon in between: a port of the
/// range a test expects to be free stays so until its daemon binds. Every other daemon of
/// these tests starts on a reserved port ([`reserve_port`]) or its saved one, except the
/// Windows-only `daemon_windows`'s. Its limits are stated at [`reserve_port`].
#[must_use]
pub fn range_turn() -> std::fs::File {
    let end = Instant::now() + RANGE_WAIT;
    let file = lock_file(RANGE_LOCK);
    loop {
        match file.try_lock() {
            Ok(()) => return file,
            Err(std::fs::TryLockError::WouldBlock) => {
                assert!(
                    Instant::now() < end,
                    "no turn on {RANGE_LOCK} within {RANGE_WAIT:?}"
                );
                std::thread::sleep(POLL);
            }
            Err(std::fs::TryLockError::Error(e)) => panic!("{RANGE_LOCK}: {e}"),
        }
    }
}

/// The port [`reserve_port`] reserved for the state directory `dir`, reserved on the first
/// call for it, so every start on one directory (concurrent ones included) gets the same port.
#[must_use]
pub fn dir_port(dir: &Path) -> u16 {
    static PORTS: Mutex<Vec<(PathBuf, u16)>> = Mutex::new(Vec::new());
    let mut ports = PORTS.lock().unwrap();
    if let Some((_, p)) = ports.iter().find(|(d, _)| d == dir) {
        return *p;
    }
    let p = reserve_port();
    ports.push((dir.to_owned(), p));
    p
}

/// `--port` for a daemon start on `dir` whose port choice is not under test: the directory's
/// reserved port ([`dir_port`]) while it has no saved port; none (the saved port) after it.
#[must_use]
pub fn own_port(dir: &Path) -> Option<u16> {
    (!dir.join(chaldea_daemon::lifecycle::names::PORT).exists()).then(|| dir_port(dir))
}

/// `chaldea <args>` with `CHALDEA_STATE_DIR` removed unless `env` sets it.
#[must_use]
pub fn chaldea(args: &[&str], env: &[(&str, &OsStr)]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_chaldea"));
    c.args(args)
        .env_remove(STATE_DIR_ENV)
        // A test run inside a launched agent: its commands keep the owner mode.
        .env_remove("CHALDEA_AGENT_TOKEN")
        .env_remove("CHALDEA_THREAD_ID")
        .env_remove("CHALDEA_URL")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in env {
        c.env(k, v);
    }
    c
}

/// `chaldea --state-dir <dir> daemon run [--port <p>]`.
#[must_use]
pub fn run_cmd(dir: &Path, port: Option<u16>) -> Command {
    let mut c = chaldea(&[], &[]);
    c.arg("--state-dir").arg(dir).args(["daemon", "run"]);
    if let Some(p) = port {
        c.args(["--port", &p.to_string()]);
    }
    c
}

/// A started `chaldea` process with its output collected by threads.
pub struct Proc {
    pub child: Child,
    stderr_lines: Receiver<String>,
    stderr: Arc<Mutex<String>>,
    stdout: Arc<Mutex<String>>,
    /// Collector threads that saw their pipe close.
    collected: Arc<std::sync::atomic::AtomicUsize>,
    status: Option<ExitStatus>,
}

fn collect(
    r: impl Read + Send + 'static,
    into: Arc<Mutex<String>>,
    lines: Option<mpsc::Sender<String>>,
    done: Arc<std::sync::atomic::AtomicUsize>,
) {
    std::thread::spawn(move || {
        let _done = Done(done);
        for line in BufReader::new(r).lines() {
            let Ok(line) = line else { break };
            {
                let mut s = into.lock().unwrap();
                s.push_str(&line);
                s.push('\n');
            }
            if let Some(tx) = &lines {
                let _ = tx.send(line);
            }
        }
    });
}

/// What the OS reports about `pid` for a failure message: its `ps` row (state, wait channel,
/// elapsed time) and, on macOS, a 1 s `sample` of its threads. Each command is bounded; Windows
/// reports nothing.
#[must_use]
pub fn diagnose(pid: u32) -> String {
    #[cfg(unix)]
    {
        let pid = pid.to_string();
        let mut out = bounded_output(
            Command::new("/bin/ps").args(["-o", "pid,ppid,stat,wchan,etime,comm", "-p", &pid]),
            Duration::from_secs(3),
        );
        #[cfg(target_os = "macos")]
        {
            let sample = bounded_output(
                Command::new("/usr/bin/sample").args([&pid, "1", "-file", "/dev/stdout"]),
                Duration::from_secs(8),
            );
            let threads = sample.split("Binary Images:").next().unwrap_or_default();
            out.push_str(threads);
        }
        out
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        String::new()
    }
}

/// `cmd`'s output, headed by the command; past `bound` it is killed and reaped (bounded too),
/// and the text says the diagnostic timed out.
#[cfg(unix)]
fn bounded_output(cmd: &mut Command, bound: Duration) -> String {
    let what = format!("{cmd:?}");
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match spawn_locked(cmd) {
        Ok(c) => c,
        Err(e) => return format!("{what}: diagnostic not started: {e}\n"),
    };
    let text = Arc::new(Mutex::new(String::new()));
    let done = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    collect(
        child.stdout.take().unwrap(),
        text.clone(),
        None,
        done.clone(),
    );
    collect(
        child.stderr.take().unwrap(),
        text.clone(),
        None,
        done.clone(),
    );
    let end = Instant::now() + bound;
    let exited = loop {
        if matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
            break true;
        }
        if Instant::now() >= end {
            break false;
        }
        std::thread::sleep(POLL);
    };
    if !exited {
        let _ = child.kill();
        let reaped = Instant::now() + Duration::from_secs(2);
        while matches!(child.try_wait(), Ok(None)) && Instant::now() < reaped {
            std::thread::sleep(POLL);
        }
        return format!("{what}: diagnostic timed out after {bound:?}\n");
    }
    let drained = Instant::now() + Duration::from_secs(1);
    while Instant::now() < drained && done.load(std::sync::atomic::Ordering::SeqCst) < 2 {
        std::thread::sleep(POLL);
    }
    let text = text.lock().unwrap().clone();
    format!("{what}:\n{text}")
}

/// Counts a collector as finished when its thread ends (also by a panic).
struct Done(Arc<std::sync::atomic::AtomicUsize>);

impl Drop for Done {
    fn drop(&mut self) {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}

impl Proc {
    pub fn spawn(cmd: &mut Command) -> Proc {
        let mut child = spawn_locked(cmd).unwrap();
        let (tx, rx) = mpsc::channel();
        let stderr = Arc::new(Mutex::new(String::new()));
        let stdout = Arc::new(Mutex::new(String::new()));
        let collected = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        collect(
            child.stderr.take().unwrap(),
            stderr.clone(),
            Some(tx),
            collected.clone(),
        );
        collect(
            child.stdout.take().unwrap(),
            stdout.clone(),
            None,
            collected.clone(),
        );
        Proc {
            child,
            stderr_lines: rx,
            stderr,
            stdout,
            collected,
            status: None,
        }
    }

    #[must_use]
    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    #[must_use]
    pub fn stderr(&self) -> String {
        self.stderr.lock().unwrap().clone()
    }

    #[must_use]
    pub fn stdout(&self) -> String {
        self.stdout.lock().unwrap().clone()
    }

    /// Waits (bounded) for the `listening on http://127.0.0.1:<port>` line and returns the
    /// port.
    pub fn serving(&self) -> u16 {
        const PREFIX: &str = "listening on http://127.0.0.1:";
        spend(WAIT);
        let end = Instant::now() + WAIT;
        loop {
            // Checked before each receive, so lines that keep arriving cannot extend the wait.
            let left = end.saturating_duration_since(Instant::now());
            assert!(
                !left.is_zero(),
                "no listening line within {WAIT:?}; stderr:\n{}",
                self.stderr()
            );
            match self.stderr_lines.recv_timeout(left) {
                Ok(line) => {
                    if let Some(i) = line.find(PREFIX) {
                        return line[i + PREFIX.len()..].trim().parse().unwrap();
                    }
                }
                Err(e) => panic!("no listening line ({e}); stderr:\n{}", self.stderr()),
            }
        }
    }

    /// Waits (bounded by `WAIT`) for the exit; kills it and panics past the deadline.
    pub fn wait(&mut self) -> ExitStatus {
        self.wait_within(WAIT)
    }

    /// Waits for the exit within `within`, then for both output collectors to finish (10 s);
    /// kills it and panics past the deadline, with what it printed so far.
    pub fn wait_within(&mut self, within: Duration) -> ExitStatus {
        if let Some(s) = self.status {
            return s;
        }
        spend(within + DRAIN);
        let end = Instant::now() + within;
        loop {
            if let Some(s) = self.child.try_wait().unwrap() {
                self.status = Some(s);
                let drained = Instant::now() + DRAIN;
                while Instant::now() < drained
                    && self.collected.load(std::sync::atomic::Ordering::SeqCst) < 2
                {
                    std::thread::sleep(POLL);
                }
                return s;
            }
            if Instant::now() >= end {
                let context = format!(
                    "pid {} did not exit within {within:?}; stdout:\n{}\nstderr:\n{}",
                    self.pid(),
                    self.stdout(),
                    self.stderr()
                );
                eprintln!("{context}");
                let state = diagnose(self.pid());
                kill_and_reap(&mut self.child);
                panic!("{context}\n{state}");
            }
            std::thread::sleep(POLL);
        }
    }

    /// Whether it has not exited yet.
    pub fn running(&mut self) -> bool {
        self.status.is_none() && matches!(self.child.try_wait(), Ok(None))
    }

    /// The exit code.
    pub fn code(&mut self) -> i32 {
        self.wait().code().expect("exited by a signal")
    }

    /// A graceful stop: `SIGTERM` (Unix) or the instance's stop event (Windows).
    pub fn stop(&mut self, dir: &Path) {
        #[cfg(unix)]
        {
            let _ = dir;
            term(self.pid(), rustix::process::Signal::TERM);
        }
        #[cfg(windows)]
        {
            let r = serving_record(dir);
            let name = chaldea_pty_runtime::host::stop_event_name(&r.instance);
            chaldea_pty_runtime::fake::set_stop_event(&name).unwrap();
        }
    }

    /// Stops and returns the exit code.
    pub fn stop_and_wait(&mut self, dir: &Path) -> i32 {
        self.stop(dir);
        self.code()
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        if self.status.is_none() && matches!(self.child.try_wait(), Ok(None)) {
            kill_and_reap(&mut self.child);
        }
    }
}

/// Sends `sig` to `pid` (a process this test started).
#[cfg(unix)]
pub fn term(pid: u32, sig: rustix::process::Signal) {
    let pid = rustix::process::Pid::from_raw(i32::try_from(pid).unwrap()).unwrap();
    rustix::process::kill_process(pid, sig).unwrap();
}

/// Runs `cmd` to its (bounded) exit and returns the code, stdout, and stderr.
pub fn run_to_exit(cmd: &mut Command) -> (i32, String, String) {
    let mut p = Proc::spawn(cmd);
    let code = p.code();
    (code, p.stdout(), p.stderr())
}

/// The `serving` record (the lock held, the identity alive).
#[must_use]
pub fn serving_record(dir: &Path) -> DiscoveryRecord {
    match discover(dir) {
        Discovery::Serving(r) => r,
        other => panic!("not serving: {other:?}"),
    }
}

/// Polls `cond` until it holds or `WAIT` passes.
pub fn wait_for(mut cond: impl FnMut() -> bool) -> bool {
    spend(WAIT);
    let end = Instant::now() + WAIT;
    while Instant::now() < end {
        if cond() {
            return true;
        }
        std::thread::sleep(POLL);
    }
    cond()
}

/// The lock probe of `dir`.
#[must_use]
pub fn lock_state(dir: &Path) -> LockProbe {
    probe(dir).unwrap()
}

/// `GET <path>` on `127.0.0.1:<port>` with `token` (or none); the status code.
#[must_use]
pub fn get_status(port: u16, path: &str, token: Option<&str>) -> u16 {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(WAIT)).unwrap();
    let auth = token.map_or_else(String::new, |t| format!("Authorization: Bearer {t}\r\n"));
    write!(
        s,
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{auth}Connection: close\r\n\r\n"
    )
    .unwrap();
    let mut head = [0u8; 12];
    s.read_exact(&mut head).unwrap();
    std::str::from_utf8(&head[9..12]).unwrap().parse().unwrap()
}

/// One request on a new connection, read through EOF (the server closes it): the status and
/// the body, whose length matches its `Content-Length`. A body is sent as JSON.
pub fn request_complete(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
) -> (u16, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(WAIT)).unwrap();
    let content = body.map_or_else(String::new, |b| {
        format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            b.len()
        )
    });
    write!(
        s,
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n{content}Connection: close\r\n\r\n{}",
        body.unwrap_or("")
    )
    .unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).unwrap();
    let text = String::from_utf8(raw).unwrap();
    let (head, body) = text.split_once("\r\n\r\n").expect("a complete header");
    let status = head[9..12].parse().unwrap();
    let length = head
        .lines()
        .find_map(|l| {
            l.to_ascii_lowercase()
                .strip_prefix("content-length:")
                .map(|v| v.trim().parse::<usize>().unwrap())
        })
        .expect("a Content-Length");
    assert_eq!(body.len(), length, "{text}");
    (status, body.to_owned())
}

/// Every entry of `dir` with its bytes and modification time. Directories and `daemon.lock`
/// carry no bytes: the lock file is data-less, and Windows refuses reading a byte range
/// another process locked.
#[must_use]
pub fn listing(dir: &Path) -> Vec<(String, Vec<u8>, std::time::SystemTime)> {
    let mut v: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| {
            let e = e.unwrap();
            let m = e.metadata().unwrap();
            let bytes = if m.is_file() && e.file_name() != names::LOCK {
                std::fs::read(e.path()).unwrap()
            } else {
                assert_eq!(m.len(), 0, "{:?} has content", e.file_name());
                Vec::new()
            };
            (
                e.file_name().to_string_lossy().into_owned(),
                bytes,
                m.modified().unwrap(),
            )
        })
        .collect();
    v.sort();
    v
}

/// A `chd_` secret of the token form that no store issued.
#[must_use]
pub fn unknown_token() -> String {
    format!("chd_{}", "A".repeat(43))
}

/// The marker of a Chaldea state directory (design §2.4), restated.
pub const MARKER: &[u8] = b"{\"chaldea_state_dir\":1}\n";

/// Creates `dir` private with only a complete marker (no database yet).
pub fn marked_dir(dir: &Path) {
    use chaldea_pty_runtime::host;
    host::create_private_dir(dir).unwrap();
    write_private(&dir.join(names::MARKER), MARKER);
}

/// Creates `path` owner-only with `bytes`.
pub fn write_private(path: &Path, bytes: &[u8]) {
    let mut f = chaldea_pty_runtime::host::create_private_file(path).unwrap();
    f.write_all(bytes).unwrap();
    f.sync_all().unwrap();
}

/// Shuts the store down and asserts it closed.
pub fn close_store(store: &chaldea_daemon::store::Store) {
    let r = store.shutdown(Instant::now() + WAIT);
    assert!(r.writer_exited && r.readers_returned, "{r:?}");
}

/// The prefix of a helper's report lines (found anywhere in a line: libtest prints
/// `test <name> ... ` first).
const MARK: &str = "@@ ";

/// Prints one report line from a helper.
pub fn report(line: &str) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{MARK}{line}");
    let _ = out.flush();
}

/// `test` of this test binary as a helper process with `env`: stdin null, stdout and stderr
/// piped.
pub fn helper_cmd(test: &str, env: &[(&str, &OsStr)]) -> Command {
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args([test, "--exact", "--nocapture", "--test-threads=1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd
}

/// Runs `test` of this test binary as a helper process with `env` (and `tweak` applied to the
/// command), requires its success within `within`, and returns its first report line.
pub fn run_helper(
    test: &str,
    env: &[(&str, &OsStr)],
    within: Duration,
    tweak: impl FnOnce(&mut Command),
) -> String {
    let mut cmd = helper_cmd(test, env);
    tweak(&mut cmd);
    let mut p = Proc::spawn(&mut cmd);
    let code = p.wait_within(within).code().expect("exited by a signal");
    let out = p.stdout();
    assert_eq!(
        code,
        0,
        "helper {test} failed\nstdout:\n{out}\nstderr:\n{}",
        p.stderr()
    );
    out.lines()
        .find_map(|l| l.find(MARK).map(|i| l[i + MARK.len()..].to_owned()))
        .unwrap_or_else(|| panic!("no report from helper {test}\nstdout:\n{out}"))
}

/// One request a test stub read: method, path, every `Authorization` value in order, and the
/// body as JSON (`Null` when empty), or its text when it is not JSON.
pub struct StubRequest {
    pub method: String,
    pub path: String,
    pub authorization: Vec<String>,
    pub body: Result<serde_json::Value, String>,
}

/// Reads one request from `c` (head, then a `Content-Length` body), within [`WAIT`].
pub fn read_request(c: &mut TcpStream) -> Option<StubRequest> {
    c.set_read_timeout(Some(WAIT)).ok()?;
    let mut r = BufReader::new(c.try_clone().ok()?);
    let mut line = String::new();
    r.read_line(&mut line).ok()?;
    let mut parts = line.split_whitespace();
    let (method, path) = (parts.next()?.to_owned(), parts.next()?.to_owned());
    let (mut len, mut authorization) = (0, Vec::new());
    loop {
        let mut h = String::new();
        r.read_line(&mut h).ok()?;
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().ok()?;
            } else if k.eq_ignore_ascii_case("authorization") {
                authorization.push(v.trim().to_owned());
            }
        }
    }
    let mut body = vec![0; len];
    r.read_exact(&mut body).ok()?;
    let body = if body.is_empty() {
        Ok(serde_json::Value::Null)
    } else {
        serde_json::from_slice(&body).map_err(|_| String::from_utf8_lossy(&body).into_owned())
    };
    Some(StubRequest {
        method,
        path,
        authorization,
        body,
    })
}

/// FakeCli, built by `cargo test --workspace` (testkit's binary) next to the test binaries'
/// `deps/` directory.
#[must_use]
pub fn fake_cli() -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    let dir = exe.parent().unwrap().parent().unwrap();
    let p = dir.join(format!("chaldea-fake-cli{}", std::env::consts::EXE_SUFFIX));
    assert!(
        p.is_file(),
        "{} is missing: build with cargo test --workspace",
        p.display()
    );
    p
}
