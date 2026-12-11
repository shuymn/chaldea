//! Test-only fault points of the lifecycle (design §7): parks before and inside steps,
//! injected file and bind failures, the store's own faults, a withheld log acknowledgement,
//! and what a run publishes for its test (the gate, the store, the runtime, the port, and the
//! coordinator's marks).

use std::collections::HashMap;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use super::files::ReplaceStage;
use super::gate::ShutdownGate;
use crate::store::Store;
use crate::store::test_faults;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Listeners the tests bound to `127.0.0.1:0` and keep for the process's lifetime. Step 10
/// takes a clone of the one on its port instead of binding, so a test's port is never
/// released for another process to take between the test's choice and the daemon's bind.
static HELD: Mutex<Vec<std::net::TcpListener>> = Mutex::new(Vec::new());

/// A port of this process's own: bound to `127.0.0.1:0` and never released.
pub(crate) fn hold_port() -> u16 {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    lock(&HELD).push(l);
    port
}

/// Held for its whole run by every test that binds a port of [`super::PORT_RANGE`] (the range
/// scan, or a saved port the scan chose), so no other test of this process binds a range port
/// while that test's port is free between its starts.
static RANGE: Mutex<()> = Mutex::new(());
/// Whether a test holds [`RANGE`]; step 10 refuses a range port without it.
static RANGE_HELD: AtomicBool = AtomicBool::new(false);

/// A test's hold on the port range, released on drop.
pub(crate) struct RangeHold {
    _guard: std::sync::MutexGuard<'static, ()>,
}

/// Waits for and takes the port range for the calling test.
pub(crate) fn hold_range() -> RangeHold {
    let g = lock(&RANGE);
    RANGE_HELD.store(true, Ordering::SeqCst);
    RangeHold { _guard: g }
}

impl Drop for RangeHold {
    fn drop(&mut self) {
        RANGE_HELD.store(false, Ordering::SeqCst);
    }
}

/// Whether a test holds the port range.
pub(crate) fn range_held() -> bool {
    RANGE_HELD.load(Ordering::SeqCst)
}

/// A clone of the held listener on `port`, if a test holds one.
pub(crate) fn held_listener(port: u16) -> Option<io::Result<std::net::TcpListener>> {
    lock(&HELD)
        .iter()
        .find(|l| l.local_addr().is_ok_and(|a| a.port() == port))
        .map(std::net::TcpListener::try_clone)
}

/// A gate a step waits at until the test releases it.
#[derive(Default)]
pub(crate) struct Park {
    /// (reached, released)
    state: Mutex<(bool, bool)>,
    cv: Condvar,
    notify: tokio::sync::Notify,
}

impl Park {
    /// Waits (bounded) until a step reached the park.
    pub(crate) fn wait_reached(&self, within: Duration) -> bool {
        let end = Instant::now() + within;
        let mut s = lock(&self.state);
        while !s.0 {
            let now = Instant::now();
            if now >= end {
                return false;
            }
            s = self
                .cv
                .wait_timeout(s, end - now)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
        true
    }

    pub(crate) fn release(&self) {
        lock(&self.state).1 = true;
        self.cv.notify_all();
        self.notify.notify_waiters();
    }

    fn reach(&self) {
        lock(&self.state).0 = true;
        self.cv.notify_all();
    }

    fn released(&self) -> bool {
        lock(&self.state).1
    }

    /// Parks a blocking step (inside `spawn_blocking`) until released.
    pub(crate) fn hold_blocking(&self) {
        self.reach();
        let mut s = lock(&self.state);
        while !s.1 {
            s = self.cv.wait(s).unwrap_or_else(PoisonError::into_inner);
        }
    }

    /// Parks an async step until released.
    pub(crate) async fn hold(&self) {
        self.reach();
        loop {
            let notified = self.notify.notified();
            if self.released() {
                return;
            }
            notified.await;
        }
    }
}

/// Where a park sits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Point {
    /// At the boundary before step `n`, before its gate check.
    Before(u8),
    /// Inside step `n` (8: inside `Store::open`'s blocking call; 13: after `serve`; 14: before
    /// the readiness line's gate check).
    Inside(u8),
    /// After the `port` rename of step 13.
    AfterPortRename,
    /// The coordinator, before step 2's console-end check and the `stopping` rewrite.
    BeforeStopping,
    /// The `stopping` rewrite's blocking thread (blocking), before it reads the record.
    InsideStopping,
    /// The coordinator, after the `stopping` rewrite and right before HTTP's shutdown.
    BeforeHttp,
    /// The coordinator, after HTTP's shutdown returned and before the participants.
    AfterHttp,
    /// The coordinator, right before it submits `Store::shutdown`.
    BeforeStore,
    /// The coordinator, after the log thread acknowledged leaving `daemon.log` and before the
    /// release.
    AfterLogSwitch,
    /// The coordinator, after the lock decision.
    AfterLockDecision,
    /// The coordinator's thread held (blocking) before it awaits the startup join.
    CoordinatorBeforeJoin,
    /// The coordinator's thread held (blocking) after it submitted `Store::shutdown` and
    /// before it awaits the report.
    CoordinatorBeforeStoreWait,
    /// The coordinator's thread held (blocking) in the wait for the first request, before it
    /// polls the startup task and the gate.
    CoordinatorWaiting,
    /// The coordinator, after a failed removal of its record and before the retry wait.
    RecordRetry,
    /// The coordinator, before it queues the log switch away from `daemon.log`.
    BeforeLogSwitch,
    /// The coordinator's thread held (blocking) in a console-end exit, before it returns.
    CrashExit,
    /// The coordinator, after a re-read found the record ours and before it deletes it.
    AfterRecordVerify,
}

/// What a test injects into one run and what the run publishes back.
#[derive(Default)]
pub(crate) struct Faults {
    parks: Mutex<HashMap<Point, Arc<Park>>>,
    /// Every bind of step 10 fails.
    pub(crate) bind_fails: AtomicBool,
    /// `write_replace` failures, each used once: (file name, stage).
    pub(crate) replace: Mutex<Vec<(String, ReplaceStage)>>,
    /// The owner token's verifying read fails.
    pub(crate) token_read_fails: AtomicBool,
    /// The log thread never acknowledges a target switch.
    pub(crate) withhold_log_ack: AtomicBool,
    /// The rotation cap of `daemon.log` instead of 8 MiB.
    pub(crate) log_cap: Mutex<Option<u64>>,
    /// The store is opened with these fault points.
    pub(crate) store_faults: Mutex<Option<Arc<test_faults::Faults>>>,
    /// Step 2 reads this job state instead of the process's (an isolated run reads
    /// `JobState::NONE` when unset).
    pub(crate) job_state: Mutex<Option<chaldea_pty_runtime::host::JobState>>,
    // Published by the run.
    pub(crate) gate: OnceLock<Arc<ShutdownGate>>,
    pub(crate) store: OnceLock<Store>,
    pub(crate) runtime: OnceLock<(tokio::runtime::Handle, usize)>,
    pub(crate) port: OnceLock<u16>,
    pub(crate) dir: OnceLock<PathBuf>,
    /// The coordinator's steps with the end it passed, in order.
    pub(crate) marks: Mutex<Vec<(String, Option<Instant>)>>,
    /// The thread that ran `Store::shutdown`.
    pub(crate) store_shutdown_thread: OnceLock<std::thread::ThreadId>,
    /// Requests only the coordinator's select loop answers.
    pub(crate) probe:
        Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<std::sync::mpsc::Sender<()>>>>,
    /// When the startup task returned.
    pub(crate) startup_returned: OnceLock<Instant>,
    /// When `Store::shutdown` returned on its blocking thread.
    pub(crate) store_shutdown_done: OnceLock<Instant>,
    /// What that `Store::shutdown` call returned.
    pub(crate) store_shutdown_report: OnceLock<crate::store::ShutdownReport>,
    /// Step 10's bind attempts.
    pub(crate) bind_attempts: AtomicU32,
    /// The run panics before its runtime exists.
    pub(crate) panic_before_runtime: AtomicBool,
    /// The next `n` removals of the record fail (`u32::MAX`: every one).
    pub(crate) record_remove_fails: AtomicU32,
    /// Removals of the record attempted.
    pub(crate) record_remove_attempts: AtomicU32,
    /// The coordinator queued the log switch away from `daemon.log`.
    pub(crate) log_switch_queued: AtomicBool,
    /// The next `n` re-reads of the record before a removal fail (`u32::MAX`: every one).
    pub(crate) record_verify_fails: AtomicU32,
    /// The wait between removal attempts instead of 50 ms.
    pub(crate) record_retry: Mutex<Option<Duration>>,
    /// The record removal's budget instead of 500 ms.
    pub(crate) record_removal: Mutex<Option<Duration>>,
    /// The budget the record removal ran with.
    pub(crate) record_budget: OnceLock<Duration>,
    /// Each budget check before a removal attempt: `true` when it admitted the attempt.
    pub(crate) record_checks: Mutex<Vec<bool>>,
    /// The wait the coordinator's final log flush was given.
    pub(crate) final_flush: OnceLock<Duration>,
    /// When the coordinator started its final log flush.
    pub(crate) final_flush_at: OnceLock<Instant>,
    /// The `stopping` rewrite's budget instead of 500 ms (still within HTTP's).
    pub(crate) stopping_rewrite: Mutex<Option<Duration>>,
    /// The wait between removal attempts was first polled.
    pub(crate) record_sleeping: AtomicBool,
    /// The coordinator took the startup task's result in its wait for the first request.
    pub(crate) first_wait_took_startup: AtomicBool,
    /// Each startup step boundary this run reached, with when.
    pub(crate) steps: Mutex<Vec<(u8, Instant)>>,
    /// The HTTP server's task registry, once step 11 built the server.
    pub(crate) http_registry: OnceLock<crate::http::TaskRegistry>,
}

impl Faults {
    /// Installs a park at `p` and returns it.
    pub(crate) fn park(&self, p: Point) -> Arc<Park> {
        let park = Arc::new(Park::default());
        lock(&self.parks).insert(p, park.clone());
        park
    }

    pub(crate) fn parked(&self, p: Point) -> Option<Arc<Park>> {
        lock(&self.parks).get(&p).cloned()
    }

    /// Fails the next `write_replace` of `name` at `stage`.
    pub(crate) fn fail_replace(&self, name: &str, stage: ReplaceStage) {
        lock(&self.replace).push((name.to_owned(), stage));
    }

    pub(crate) fn replace_hook(&self, name: &str, stage: ReplaceStage) -> io::Result<()> {
        let mut v = lock(&self.replace);
        if let Some(i) = v.iter().position(|(n, s)| n == name && *s == stage) {
            v.remove(i);
            return Err(io::Error::other(format!("injected {stage:?} failure")));
        }
        Ok(())
    }

    pub(crate) fn step(&self, n: u8) {
        lock(&self.steps).push((n, Instant::now()));
    }

    /// The step boundaries reached at or after `since`, as offsets from it; read without
    /// waiting, so a run stuck while recording one cannot hold its reader.
    pub(crate) fn steps_since(&self, since: Instant) -> String {
        let steps = match self.steps.try_lock() {
            Ok(g) => g,
            Err(std::sync::TryLockError::Poisoned(p)) => p.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return "unavailable".to_owned(),
        };
        steps
            .iter()
            .filter(|(_, t)| *t >= since)
            .map(|(n, t)| format!("{n}@{}ms", t.saturating_duration_since(since).as_millis()))
            .collect::<Vec<_>>()
            .join(" ")
    }

    pub(crate) fn mark(&self, what: &str, end: Option<Instant>) {
        lock(&self.marks).push((what.to_owned(), end));
    }

    pub(crate) fn marks(&self) -> Vec<(String, Option<Instant>)> {
        lock(&self.marks).clone()
    }

    /// Records one budget check before a removal attempt.
    pub(crate) fn record_check(&self, admitted: bool) {
        lock(&self.record_checks).push(admitted);
    }

    /// Counts a removal of the record and fails it while injected failures remain.
    pub(crate) fn record_remove(&self) -> io::Result<()> {
        self.record_remove_attempts.fetch_add(1, Ordering::SeqCst);
        let left = self.record_remove_fails.load(Ordering::SeqCst);
        if left == 0 {
            return Ok(());
        }
        if left != u32::MAX {
            self.record_remove_fails.fetch_sub(1, Ordering::SeqCst);
        }
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "injected removal failure",
        ))
    }

    /// Fails a re-read of the record while injected failures remain (a sharing violation).
    pub(crate) fn record_verify(&self) -> io::Result<()> {
        let left = self.record_verify_fails.load(Ordering::SeqCst);
        if left == 0 {
            return Ok(());
        }
        if left != u32::MAX {
            self.record_verify_fails.fetch_sub(1, Ordering::SeqCst);
        }
        Err(io::Error::other("injected sharing violation"))
    }

    pub(crate) fn bind_fails(&self) -> bool {
        self.bind_fails.load(Ordering::SeqCst)
    }
}
