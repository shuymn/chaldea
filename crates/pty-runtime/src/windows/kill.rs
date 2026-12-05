//! The Windows tree kill (`docs/design/pty-windows.md` §2.5): job termination plus the
//! verified recorded descendants of this call and the processes a walk of the process list
//! finds outside the job (`docs/design/x2c-packaged-escape.md` D1), death proven from the
//! job's own count, the handles held, and a clean walk. It runs over a [`JobOs`], so the unit
//! tests drive it with a synthetic process table and clock on every OS.

use std::collections::{HashMap, HashSet};
use std::io;
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use crate::backend::{KillAttempt, KillReport, ProcessIdentity};

pub(crate) const METHOD: &str = "windows_job";
pub(crate) const METHOD_INCOMPLETE: &str = "windows_job_incomplete";
pub(crate) const METHOD_BUSY: &str = "windows_busy";

/// The longest sleep: lock polls and rounds without progress.
const STEP: Duration = Duration::from_millis(10);
/// The longest wait on one handle in a round whose job count read 0.
const PROOF_WAIT: Duration = Duration::from_millis(100);
const LIST_FIRST: usize = 64;
const LIST_MAX: usize = 4096;

/// Win32 codes the engine distinguishes.
const ERROR_ACCESS_DENIED: i32 = 5;
pub(crate) const ERROR_INVALID_PARAMETER: i32 = 87;
/// The System process.
const SYSTEM_PID: u32 = 4;

/// The rights of an extra's handle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    /// `PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`.
    Kill,
    /// `PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`: waited for, not killed.
    Wait,
}

/// One pid-list query: complete, or the buffer was too small.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PidList {
    Complete(Vec<u32>),
    TooSmall,
}

/// The process calls the kill engine and the unowned kill (`crate::orphan`) share; each
/// method is one OS call, and none names a job.
pub(crate) trait ProcessOs {
    type Held;
    fn now(&self) -> Instant;
    fn sleep(&self, d: Duration);
    fn open_process(&self, pid: u32, access: Access) -> io::Result<Self::Held>;
    fn creation_time(&self, h: &Self::Held) -> io::Result<u64>;
    /// A zero wait polls; the engine passes whole milliseconds.
    fn signalled(&self, h: &Self::Held, wait: Duration) -> io::Result<bool>;
    /// One termination call; its result is never proof (the proof rounds observe the
    /// handle's signal).
    fn terminate(&self, h: &Self::Held) -> io::Result<()>;
}

/// What the kill engine needs from the OS besides [`ProcessOs`]: the launch job's calls;
/// each method is one OS call.
pub(crate) trait JobOs: ProcessOs {
    fn terminate_job(&self) -> io::Result<()>;
    fn active_processes(&self) -> io::Result<u32>;
    fn job_pids(&self, capacity: usize) -> io::Result<PidList>;
    fn in_job(&self, h: &Self::Held) -> io::Result<bool>;
    /// One process snapshot, `(pid, reported parent pid)` rows; no call at or after `until`.
    fn snapshot(&self, until: Instant) -> io::Result<Vec<(u32, u32)>>;
}

/// The leader: its identity and the handle the child holds.
pub(crate) struct Leader<'a, H> {
    pub(crate) identity: &'a ProcessIdentity,
    pub(crate) handle: &'a H,
    /// The daemon's own pid, never opened.
    pub(crate) me: u32,
}

/// Verified extras' and found processes' handles: the only state kept across calls.
pub(crate) struct KillState<H> {
    held: HashMap<(u32, u64), H>,
    /// The keys of `held` a walk found: parents of every walk, kept after they signal until a
    /// clean walk (x2c D1).
    found: HashSet<(u32, u64)>,
}

impl<H> Default for KillState<H> {
    fn default() -> Self {
        KillState {
            held: HashMap::new(),
            found: HashSet::new(),
        }
    }
}

impl<H> KillState<H> {
    #[cfg(test)]
    pub(crate) fn held_count(&self) -> usize {
        self.held.len()
    }
}

/// One candidate of a walk, opened and read.
enum Candidate<H> {
    Read(u64, H),
    /// For a candidate a member of the job, for a member not one: not a process to take.
    Skip,
    /// Gone at the open (`ERROR_INVALID_PARAMETER`): gone, unless the walk's next snapshot
    /// lists a row naming it as parent.
    Gone,
    /// Opened, but its membership or creation time could not be read: the handle keeps its
    /// pid until the walk's next snapshot tells gone from unreadable.
    Unread(H),
    /// Not opened, though not gone.
    Unreadable,
    Cut,
}

/// The result of one `open_verified`.
pub(crate) enum Opened<H> {
    Held(H),
    Gone,
    Stale,
    Unverifiable,
    /// The deadline came between two of its calls.
    Cut,
}

fn code(e: &io::Error) -> Option<i32> {
    e.raw_os_error()
}

pub(crate) fn expired(os: &impl ProcessOs, deadline: Instant) -> bool {
    os.now() >= deadline
}

/// `min(STEP, deadline − now)`; nothing when the deadline has passed.
pub(crate) fn pace(os: &impl ProcessOs, deadline: Instant) {
    let left = deadline.saturating_duration_since(os.now());
    let d = STEP.min(left);
    if !d.is_zero() {
        os.sleep(d);
    }
}

/// A handle wait of at most `cap` within the deadline, from one clock read, floored to
/// whole milliseconds: `None` when the deadline has passed (no call), a zero wait (a poll)
/// when less than 1 ms remains.
pub(crate) fn budget(os: &impl ProcessOs, deadline: Instant, cap: Duration) -> Option<Duration> {
    let now = os.now();
    if now >= deadline {
        return None;
    }
    let left = (deadline - now).min(cap);
    Some(Duration::from_millis(
        u64::try_from(left.as_millis()).unwrap_or(u64::MAX),
    ))
}

/// Opens `pid` and checks its creation time on that same handle, checking the clock before
/// each call.
pub(crate) fn open_verified<O: ProcessOs>(
    os: &O,
    pid: u32,
    start: u64,
    deadline: Instant,
) -> Opened<O::Held> {
    let Some(opened) = open_for_kill(os, pid, deadline) else {
        return Opened::Cut;
    };
    let h = match opened {
        Ok(h) => h,
        Err(e) if code(&e) == Some(ERROR_INVALID_PARAMETER) => return Opened::Gone,
        Err(_) => return Opened::Unverifiable,
    };
    if expired(os, deadline) {
        return Opened::Cut;
    }
    match os.creation_time(&h) {
        Ok(t) if t == start => Opened::Held(h),
        Ok(_) => Opened::Stale,
        Err(_) => Opened::Unverifiable,
    }
}

/// Opens `pid` with terminate rights, falling back to query and wait on
/// `ERROR_ACCESS_DENIED`, checking the clock before each open; `None` when the deadline came
/// first.
fn open_for_kill<O: ProcessOs>(os: &O, pid: u32, deadline: Instant) -> Option<io::Result<O::Held>> {
    if expired(os, deadline) {
        return None;
    }
    match os.open_process(pid, Access::Kill) {
        Err(e) if code(&e) == Some(ERROR_ACCESS_DENIED) => {
            if expired(os, deadline) {
                return None;
            }
            Some(os.open_process(pid, Access::Wait))
        }
        r => Some(r),
    }
}

/// A listed pid's identity, only if its handle confirms membership (the pid may name a
/// new process); an empty start when it cannot be read.
pub(crate) fn member_identity<O: JobOs>(
    os: &O,
    pid: u32,
    group: &str,
    deadline: Instant,
) -> Option<ProcessIdentity> {
    if expired(os, deadline) {
        return None;
    }
    let h = os.open_process(pid, Access::Wait).ok()?;
    if expired(os, deadline) || !os.in_job(&h).ok()? {
        return None;
    }
    let start = if expired(os, deadline) {
        String::new()
    } else {
        os.creation_time(&h)
            .map(|t| t.to_string())
            .unwrap_or_default()
    };
    Some(ProcessIdentity {
        pid,
        start_time: start,
        group: group.to_owned(),
    })
}

/// The job's pids, doubling the capacity on `TooSmall` up to `LIST_MAX`; `None` on an
/// error, an overflow, or the deadline.
pub(crate) fn list_members<O: JobOs>(os: &O, deadline: Instant) -> Option<Vec<u32>> {
    let mut capacity = LIST_FIRST;
    loop {
        if expired(os, deadline) {
            return None;
        }
        match os.job_pids(capacity).ok()? {
            PidList::Complete(v) => return Some(v),
            PidList::TooSmall => {
                capacity *= 2;
                if capacity > LIST_MAX {
                    return None;
                }
            }
        }
    }
}

/// The supplied `extra` of one call, split.
struct Supplied {
    /// Well-formed identities, deduplicated, in the order passed.
    wanted: Vec<(u32, u64, ProcessIdentity)>,
    /// Malformed entries, deduplicated, in the order passed.
    malformed: Vec<ProcessIdentity>,
}

fn split(extra: &[ProcessIdentity], me: u32) -> Supplied {
    let mut seen: HashSet<&ProcessIdentity> = HashSet::new();
    let mut s = Supplied {
        wanted: Vec::new(),
        malformed: Vec::new(),
    };
    for id in extra {
        if !seen.insert(id) {
            continue;
        }
        let start = id.start_time.parse::<u64>().ok();
        match start {
            Some(t) if !reserved(id.pid, me) => {
                s.wanted.push((id.pid, t, id.clone()));
            }
            _ => s.malformed.push(id.clone()),
        }
    }
    s
}

fn reserved(pid: u32, me: u32) -> bool {
    pid == 0 || pid == SYSTEM_PID || pid == me
}

/// An identity whose creation time could not be read.
fn unread(pid: u32) -> ProcessIdentity {
    ProcessIdentity {
        pid,
        start_time: String::new(),
        group: String::new(),
    }
}

fn held_identity(pid: u32, start: u64) -> ProcessIdentity {
    ProcessIdentity {
        pid,
        start_time: start.to_string(),
        group: String::new(),
    }
}

/// One entry per pid, in group order; inside the unresolved group the smallest start wins.
fn dedup(groups: [Vec<ProcessIdentity>; 5]) -> Vec<ProcessIdentity> {
    let [leader, held, members, mut unresolved, malformed] = groups;
    unresolved.sort_by_key(|i| (i.pid, i.start_time.parse::<u64>().unwrap_or(u64::MAX)));
    let mut pids = HashSet::new();
    let mut out = Vec::new();
    for id in leader
        .into_iter()
        .chain(held)
        .chain(members)
        .chain(unresolved)
        .chain(malformed)
    {
        if pids.insert(id.pid) {
            out.push(id);
        }
    }
    out
}

/// A report of a call that did not prove the tree dead.
fn report(method: &str, attempt: KillAttempt, survivors: Vec<ProcessIdentity>) -> KillReport {
    KillReport {
        method: method.to_owned(),
        tree_dead: false,
        survivors,
        attempt,
        proved_at: None,
        outside: Vec::new(),
    }
}

/// The report of a proof: `proved_at` is the clock read right after the clean walk that
/// completed it, taken before any handle is released.
fn proved<O: JobOs>(call: &mut Call<'_, O>, proved_at: Instant) -> KillReport {
    KillReport {
        method: METHOD.to_owned(),
        tree_dead: true,
        survivors: Vec::new(),
        attempt: if call.terminated {
            KillAttempt::Signalled
        } else {
            KillAttempt::AlreadyDead
        },
        proved_at: Some(proved_at),
        outside: std::mem::take(&mut call.outside),
    }
}

fn lock_state<H>(m: &Mutex<KillState<H>>) -> Option<MutexGuard<'_, KillState<H>>> {
    match m.try_lock() {
        Ok(g) => Some(g),
        Err(TryLockError::Poisoned(e)) => Some(e.into_inner()),
        Err(TryLockError::WouldBlock) => None,
    }
}

/// The steps of §2.5. A held kill lock is waited for until `lock_by` (capped at
/// `deadline`); one obtained only at or after it counts as not taken.
pub(crate) fn kill_tree<O: JobOs>(
    os: &O,
    leader: &Leader<'_, O::Held>,
    extra: &[ProcessIdentity],
    lock_by: Instant,
    deadline: Instant,
    state: &Mutex<KillState<O::Held>>,
) -> KillReport {
    let lock_by = lock_by.min(deadline);
    let supplied = split(extra, leader.me);
    let supplied_ids = || {
        supplied
            .wanted
            .iter()
            .map(|w| w.2.clone())
            .collect::<Vec<_>>()
    };
    let busy = || {
        report(
            METHOD_BUSY,
            KillAttempt::NotAttempted,
            dedup([
                vec![leader.identity.clone()],
                Vec::new(),
                Vec::new(),
                supplied_ids(),
                supplied.malformed.clone(),
            ]),
        )
    };

    // 1. Lock.
    let mut st = if expired(os, deadline) {
        let Some(st) = lock_state(state) else {
            return busy();
        };
        let held = st.held.keys().map(|&(p, t)| held_identity(p, t)).collect();
        return report(
            METHOD_INCOMPLETE,
            KillAttempt::NotAttempted,
            dedup([
                vec![leader.identity.clone()],
                held,
                Vec::new(),
                supplied_ids(),
                supplied.malformed.clone(),
            ]),
        );
    } else if let Some(st) = lock_state(state) {
        st
    } else {
        loop {
            if expired(os, lock_by) {
                return busy();
            }
            pace(os, lock_by);
            if let Some(st) = lock_state(state) {
                if expired(os, lock_by) {
                    return busy();
                }
                break st;
            }
        }
    };

    let mut call = Call {
        os,
        deadline,
        leader,
        resolved: HashSet::new(),
        leader_dead: false,
        last_count: None,
        snapshot: None,
        snapshot_taken: false,
        malformed: !supplied.malformed.is_empty(),
        terminated: false,
        members: HashMap::new(),
        found_signalled: HashSet::new(),
        outside: Vec::new(),
        walk_unresolved: Vec::new(),
        walk_failed: false,
        opening_walked: false,
    };
    let wanted: Vec<(u32, u64)> = supplied.wanted.iter().map(|w| (w.0, w.1)).collect();
    for w in &wanted {
        if st.held.contains_key(w) {
            call.resolved.insert(*w);
        }
    }

    // 2. Open.
    for w in &wanted {
        if !call.resolved.contains(w) {
            call.open(&mut st, *w);
        }
    }

    // 3. Opening check: an already dead tree is proven with no termination call.
    if let Some(at) = call.opening_check(&mut st, &wanted) {
        return proved(&mut call, at);
    }

    // 3a. One pre-kill walk, cut off at half the remaining budget so time to signal stays.
    if !call.expired() && !call.opening_walked {
        let cutoff = call.pre_kill_cutoff();
        call.walk(&mut st, cutoff);
    }

    // 4. Terminate. Failures are not recorded as proof either way: step 5 reads.
    if !call.expired() {
        call.terminated = true;
        let _ = os.terminate_job();
    }
    call.terminate_held(&st);

    // 5. Prove, in rounds.
    while !call.expired() {
        let mut progress = false;
        // 5.1 Extras pass.
        for w in &wanted {
            if !call.resolved.contains(w) && call.open(&mut st, *w) {
                progress = true;
            }
        }
        // One termination per held handle, newly opened ones included.
        call.terminate_held(&st);
        // 5.2 Job.
        if call.expired() {
            break;
        }
        let count = os.active_processes();
        call.last_count = count.as_ref().ok().copied();
        match count {
            Ok(0) => {
                call.snapshot = None;
                if call.wait_handles(&mut st) {
                    progress = true;
                }
                if call.all_signalled(&st, &wanted) {
                    // The proof walk: started after every handle was seen signalled.
                    if call.walk(&mut st, deadline) {
                        progress = true;
                    } else if call.walks_clean() {
                        let at = os.now();
                        call.release_found(&mut st);
                        return proved(&mut call, at);
                    }
                }
            }
            Ok(_) => {
                if !call.expired() {
                    call.terminated = true;
                    let _ = os.terminate_job();
                }
                // 5.4 Member snapshot, once, in the first round with a nonzero count.
                if !call.snapshot_taken {
                    call.snapshot_taken = true;
                    let group = format!("job:{}", leader.identity.pid);
                    call.snapshot = list_members(os, deadline).map(|pids| {
                        pids.into_iter()
                            .filter_map(|p| member_identity(os, p, &group, deadline))
                            .collect()
                    });
                }
            }
            Err(_) => {}
        }
        // 5.3 Pace.
        if !progress {
            pace(os, deadline);
        }
    }

    // 6. At the deadline.
    let found_live = st.found.iter().any(|k| !call.found_signalled.contains(k));
    let method = if call.last_count == Some(0) && call.walks_clean() && !found_live {
        METHOD
    } else {
        METHOD_INCOMPLETE
    };
    let leader_group = if call.leader_dead {
        Vec::new()
    } else {
        vec![leader.identity.clone()]
    };
    // A find seen signalled stays held as a parent only: it is no survivor.
    let held = st
        .held
        .keys()
        .filter(|k| !call.found_signalled.contains(k))
        .map(|&(p, t)| held_identity(p, t))
        .collect();
    let unresolved = supplied
        .wanted
        .iter()
        .filter(|w| !call.resolved.contains(&(w.0, w.1)))
        .map(|w| w.2.clone())
        .chain(std::mem::take(&mut call.walk_unresolved))
        .collect();
    let attempt = if call.terminated {
        KillAttempt::Signalled
    } else {
        KillAttempt::NotAttempted
    };
    let mut r = report(
        method,
        attempt,
        dedup([
            leader_group,
            held,
            call.snapshot.take().unwrap_or_default(),
            unresolved,
            supplied.malformed,
        ]),
    );
    r.outside = call.outside;
    r
}

struct Call<'a, O: JobOs> {
    os: &'a O,
    deadline: Instant,
    leader: &'a Leader<'a, O::Held>,
    /// Supplied identities resolved in this call (held, gone, or stale).
    resolved: HashSet<(u32, u64)>,
    leader_dead: bool,
    /// The last `ActiveProcesses` read; `None` when it failed or none was made.
    last_count: Option<u32>,
    snapshot: Option<Vec<ProcessIdentity>>,
    snapshot_taken: bool,
    malformed: bool,
    /// A `terminate_job` or `terminate` call was made in this call.
    terminated: bool,
    /// Job members verified in this call, by pid: start and handle, held to the call's end so
    /// each stays a walk parent after it leaves the job.
    members: HashMap<u32, (u64, O::Held)>,
    /// Found keys seen signalled in this call: not terminated again, released after a clean
    /// walk.
    found_signalled: HashSet<(u32, u64)>,
    /// The processes this call's walks found.
    outside: Vec<ProcessIdentity>,
    /// The candidates and members this call's walks could not resolve: each blocks the
    /// call's proof.
    walk_unresolved: Vec<ProcessIdentity>,
    /// A walk of this call failed or was cut off: the call cannot prove death, though it
    /// goes on terminating within its budget. A walk not attempted is no failure.
    walk_failed: bool,
    /// The opening check walked: that walk is the call's pre-kill walk.
    opening_walked: bool,
}

impl<O: JobOs> Call<'_, O> {
    fn expired(&self) -> bool {
        expired(self.os, self.deadline)
    }

    /// `terminate()` on each held handle not seen signalled while time remains.
    fn terminate_held(&mut self, st: &KillState<O::Held>) {
        for (k, h) in &st.held {
            if self.found_signalled.contains(k) {
                continue;
            }
            if self.expired() {
                break;
            }
            self.terminated = true;
            let _ = self.os.terminate(h);
        }
    }

    /// One `open_verified`; true when it resolved the identity.
    fn open(&mut self, st: &mut KillState<O::Held>, w: (u32, u64)) -> bool {
        match open_verified(self.os, w.0, w.1, self.deadline) {
            Opened::Held(h) => {
                st.held.insert(w, h);
                self.resolved.insert(w);
                true
            }
            Opened::Gone | Opened::Stale => {
                self.resolved.insert(w);
                true
            }
            Opened::Unverifiable | Opened::Cut => false,
        }
    }

    /// Waits on the leader and each held handle under the clock rules; releases each held
    /// extra seen signalled and marks a found one. True when some handle signalled.
    fn wait_handles(&mut self, st: &mut KillState<O::Held>) -> bool {
        let mut any = false;
        if !self.leader_dead {
            let Some(wait) = budget(self.os, self.deadline, PROOF_WAIT) else {
                return any;
            };
            if self.os.signalled(self.leader.handle, wait).unwrap_or(false) {
                self.leader_dead = true;
                any = true;
            }
        }
        let keys: Vec<(u32, u64)> = st.held.keys().copied().collect();
        for k in keys {
            if self.found_signalled.contains(&k) {
                continue;
            }
            let Some(wait) = budget(self.os, self.deadline, PROOF_WAIT) else {
                break;
            };
            if st
                .held
                .get(&k)
                .is_some_and(|h| self.os.signalled(h, wait).unwrap_or(false))
            {
                self.signalled(st, k);
                any = true;
            }
        }
        any
    }

    /// A held handle seen signalled: an extra is released, a found one kept as a parent.
    fn signalled(&mut self, st: &mut KillState<O::Held>, k: (u32, u64)) {
        if st.found.contains(&k) {
            self.found_signalled.insert(k);
        } else {
            st.held.remove(&k);
        }
    }

    /// Releases the found handles seen signalled (after a clean walk).
    fn release_found(&mut self, st: &mut KillState<O::Held>) {
        for k in self.found_signalled.drain() {
            st.held.remove(&k);
            st.found.remove(&k);
        }
    }

    /// Today's proof rule, a found handle counting once seen signalled; the proof also needs
    /// a clean walk after it.
    fn all_signalled(&self, st: &KillState<O::Held>, wanted: &[(u32, u64)]) -> bool {
        self.leader_dead
            && st.held.keys().all(|k| self.found_signalled.contains(k))
            && !self.malformed
            && wanted.iter().all(|w| self.resolved.contains(w))
    }

    /// Half of the remaining budget from now.
    fn pre_kill_cutoff(&self) -> Instant {
        let now = self.os.now();
        now + self.deadline.saturating_duration_since(now) / 2
    }

    /// One walk of x2c D1 until `until` (capped at the deadline): verifies new job members,
    /// then takes the snapshot's descendants of every parent in waves, one post-open snapshot
    /// per wave. Records what it could not resolve and whether it failed; true when it found
    /// a process.
    fn walk(&mut self, st: &mut KillState<O::Held>, until: Instant) -> bool {
        let until = until.min(self.deadline);
        let mut unresolved = Vec::new();
        let mut found = false;
        let finished = self.walk_waves(st, until, &mut unresolved, &mut found);
        for id in unresolved {
            if !self.walk_unresolved.iter().any(|u| u.pid == id.pid) {
                self.walk_unresolved.push(id);
            }
        }
        self.walk_failed |= !finished;
        found
    }

    /// No walk of this call failed or left a candidate or member unresolved.
    fn walks_clean(&self) -> bool {
        !self.walk_failed && self.walk_unresolved.is_empty()
    }

    fn walk_waves(
        &mut self,
        st: &mut KillState<O::Held>,
        until: Instant,
        unresolved: &mut Vec<ProcessIdentity>,
        found: &mut bool,
    ) -> bool {
        let os = self.os;
        let me = self.leader.me;
        let leader_pid = self.leader.identity.pid;
        // The identity's start, else (its read at spawn failed) the leader's own handle; a
        // leader whose creation time cannot be read is no parent, and the walk is unfinished.
        let leader_start = match self.leader.identity.start_time.parse::<u64>() {
            Ok(t) => t,
            Err(_) => {
                if expired(os, until) {
                    return false;
                }
                match os.creation_time(self.leader.handle) {
                    Ok(t) => t,
                    Err(_) => return false,
                }
            }
        };
        // Members.
        let Some(listed) = list_members(os, until) else {
            return false;
        };
        let mut members_unread = Vec::new();
        let mut members_gone = Vec::new();
        for pid in listed {
            if pid == leader_pid || reserved(pid, me) || self.members.contains_key(&pid) {
                continue;
            }
            match self.member(pid, until) {
                Candidate::Read(t, h) => {
                    self.members.insert(pid, (t, h));
                }
                Candidate::Skip => {}
                Candidate::Gone => members_gone.push(pid),
                Candidate::Unread(h) => members_unread.push((pid, h)),
                Candidate::Unreadable => unresolved.push(unread(pid)),
                Candidate::Cut => return false,
            }
        }
        // Parents.
        let mut parents: HashMap<u32, u64> = HashMap::new();
        parents.insert(leader_pid, leader_start);
        for (pid, (t, _)) in &self.members {
            parents.insert(*pid, *t);
        }
        for &(pid, t) in &st.found {
            parents.insert(pid, t);
        }
        // Waves.
        if expired(os, until) {
            return false;
        }
        let Ok(mut rows) = os.snapshot(until) else {
            return false;
        };
        // An unreadable member is gone only when the snapshot lists neither it nor a row
        // naming it as parent.
        for (pid, _h) in members_unread {
            if rows.iter().any(|r| r.0 == pid || r.1 == pid) {
                unresolved.push(unread(pid));
            }
        }
        // A member gone at its open whose child the snapshot lists: that child cannot be
        // placed under a verified parent.
        for pid in members_gone {
            if rows.iter().any(|r| r.1 == pid) {
                unresolved.push(unread(pid));
            }
        }
        let mut seen: HashSet<u32> = HashSet::new();
        loop {
            let wave: Vec<(u32, u32)> = rows
                .iter()
                .filter(|(pid, ppid)| {
                    parents.contains_key(ppid)
                        && !parents.contains_key(pid)
                        && !reserved(*pid, me)
                        && !seen.contains(pid)
                })
                .copied()
                .collect();
            if wave.is_empty() {
                return true;
            }
            // (pid, ppid, start, handle, start equal to the parent's)
            let mut opened = Vec::new();
            let mut unread_open = Vec::new();
            let mut gone_open = Vec::new();
            for (pid, ppid) in wave {
                seen.insert(pid);
                let parent_start = parents[&ppid];
                match self.candidate(pid, until) {
                    Candidate::Read(t, h) if t >= parent_start => {
                        opened.push((pid, ppid, t, h, t == parent_start));
                    }
                    Candidate::Read(..) | Candidate::Skip => {}
                    Candidate::Gone => gone_open.push(pid),
                    Candidate::Unread(h) => unread_open.push((pid, h)),
                    Candidate::Unreadable => unresolved.push(unread(pid)),
                    Candidate::Cut => return false,
                }
            }
            if opened.is_empty() && unread_open.is_empty() && gone_open.is_empty() {
                return true;
            }
            // One post-open snapshot for the wave, taken while each handle reserves its pid.
            if expired(os, until) {
                return false;
            }
            let Ok(next) = os.snapshot(until) else {
                return false;
            };
            let by_pid: HashMap<u32, u32> = next.iter().copied().collect();
            // The same rule for an opened candidate whose reads failed.
            for (pid, _h) in unread_open {
                if by_pid.contains_key(&pid) || next.iter().any(|r| r.1 == pid) {
                    unresolved.push(unread(pid));
                }
            }
            // A candidate gone at its open whose child the snapshot lists.
            for pid in gone_open {
                if next.iter().any(|r| r.1 == pid) {
                    unresolved.push(unread(pid));
                }
            }
            for (pid, ppid, t, h, equal) in opened {
                match by_pid.get(&pid) {
                    // Gone while a listed row still reports it as parent: that child cannot
                    // be placed under a verified parent.
                    None if next.iter().any(|r| r.1 == pid) => {
                        unresolved.push(held_identity(pid, t));
                    }
                    // Gone, or reported with another parent: not a descendant.
                    None => {}
                    Some(&reported) if reported != ppid => {}
                    Some(_) if equal => unresolved.push(held_identity(pid, t)),
                    Some(_) => {
                        st.held.insert((pid, t), h);
                        st.found.insert((pid, t));
                        parents.insert(pid, t);
                        self.outside.push(held_identity(pid, t));
                        *found = true;
                    }
                }
            }
            rows = next;
        }
    }

    /// A listed pid as a member: opened for query and wait, membership and creation time read
    /// on that handle. Not in the job: a pid a new process took.
    fn member(&self, pid: u32, until: Instant) -> Candidate<O::Held> {
        if expired(self.os, until) {
            return Candidate::Cut;
        }
        self.read(self.os.open_process(pid, Access::Wait), until, false)
    }

    /// A walk candidate, opened as `open_verified` opens; a member of the job is skipped.
    fn candidate(&self, pid: u32, until: Instant) -> Candidate<O::Held> {
        let Some(opened) = open_for_kill(self.os, pid, until) else {
            return Candidate::Cut;
        };
        self.read(opened, until, true)
    }

    /// An open's result, then membership and creation time on its handle; `outside` wants a
    /// non-member, else a member.
    fn read(
        &self,
        opened: io::Result<O::Held>,
        until: Instant,
        outside: bool,
    ) -> Candidate<O::Held> {
        let h = match opened {
            Ok(h) => h,
            Err(e) if code(&e) == Some(ERROR_INVALID_PARAMETER) => return Candidate::Gone,
            Err(_) => return Candidate::Unreadable,
        };
        if expired(self.os, until) {
            return Candidate::Cut;
        }
        match self.os.in_job(&h) {
            Ok(member) if member == outside => return Candidate::Skip,
            Ok(_) => {}
            Err(_) => return Candidate::Unread(h),
        }
        if expired(self.os, until) {
            return Candidate::Cut;
        }
        match self.os.creation_time(&h) {
            Ok(t) => Candidate::Read(t, h),
            Err(_) => Candidate::Unread(h),
        }
    }

    /// Step 3: a zero count read, every handle signalled with a zero wait, every supplied
    /// identity resolved, no malformed entry, then a clean walk; the proof's time.
    fn opening_check(
        &mut self,
        st: &mut KillState<O::Held>,
        wanted: &[(u32, u64)],
    ) -> Option<Instant> {
        if self.malformed || !wanted.iter().all(|w| self.resolved.contains(w)) {
            return None;
        }
        if self.expired() {
            return None;
        }
        let count = self.os.active_processes();
        self.last_count = count.as_ref().ok().copied();
        if count.ok() != Some(0) {
            return None;
        }
        if self.expired() {
            return None;
        }
        if !self
            .os
            .signalled(self.leader.handle, Duration::ZERO)
            .unwrap_or(false)
        {
            return None;
        }
        self.leader_dead = true;
        let keys: Vec<(u32, u64)> = st.held.keys().copied().collect();
        for k in keys {
            if self.expired() {
                return None;
            }
            let signalled = st
                .held
                .get(&k)
                .is_some_and(|h| self.os.signalled(h, Duration::ZERO).unwrap_or(false));
            if !signalled {
                return None;
            }
            self.signalled(st, k);
        }
        // A dead leader's or found process's outside child may live: walk before the proof.
        let cutoff = self.pre_kill_cutoff();
        self.opening_walked = true;
        if self.walk(st, cutoff) || !self.walks_clean() {
            return None;
        }
        let at = self.os.now();
        self.release_found(st);
        Some(at)
    }
}

#[cfg(test)]
mod tests {
    //! The real engine and helpers over a scripted process table and clock.

    use std::cell::{Cell, RefCell};
    use std::rc::Rc;

    use super::*;

    const L: u32 = 100;
    const ME: u32 = 7;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum C {
        Sleep(Duration),
        TerminateJob,
        Active,
        JobPids(usize),
        Open(u32, Access),
        Times(u32),
        InJob(u32),
        Signalled(u32, Duration),
        Terminate(u32),
        Snapshot,
    }

    #[derive(Debug, Clone)]
    struct P {
        start: u64,
        alive: bool,
        in_job: bool,
        /// Survives every termination.
        immortal: bool,
        /// Dies at this clock time.
        dies_at: Option<Duration>,
        deny_kill_access: bool,
        open_error: Option<i32>,
        times_error: bool,
        /// Closing a handle opened on it advances the clock this much.
        close_cost: Option<Duration>,
        /// The reported parent's pid (0: none).
        ppid: u32,
        /// `in_job` on it fails.
        in_job_error: bool,
    }

    fn proc(start: u64, in_job: bool) -> P {
        P {
            start,
            alive: true,
            in_job,
            immortal: false,
            dies_at: None,
            deny_kill_access: false,
            open_error: None,
            times_error: false,
            close_cost: None,
            ppid: 0,
            in_job_error: false,
        }
    }

    /// A process outside the job reported as `ppid`'s child.
    fn child(start: u64, ppid: u32) -> P {
        P {
            ppid,
            ..proc(start, false)
        }
    }

    /// A handle: the pid and the start of the process it was opened on, and its rights; with
    /// `drop_cost`, closing it advances the clock.
    #[derive(Debug, Clone)]
    struct H {
        pid: u32,
        start: u64,
        access: Access,
        drop_cost: Option<(Rc<Cell<Duration>>, Duration)>,
    }

    impl Drop for H {
        fn drop(&mut self) {
            if let Some((now, d)) = &self.drop_cost {
                now.set(now.get() + *d);
            }
        }
    }

    type Hook = Box<dyn Fn(&C, &Os)>;
    /// A held kill lock and the clock time a sleep frees it at.
    type HeldLock = (MutexGuard<'static, KillState<H>>, Option<Duration>);

    struct Os {
        base: Instant,
        now: Rc<Cell<Duration>>,
        procs: RefCell<HashMap<u32, P>>,
        calls: RefCell<Vec<C>>,
        count_error: Cell<bool>,
        list_error: Cell<bool>,
        /// `job_pids` answers `TooSmall` below this capacity.
        list_needs: Cell<usize>,
        terminate_job_error: Cell<bool>,
        snapshot_error: Cell<bool>,
        /// Snapshot rows in descending pid order.
        reverse_rows: Cell<bool>,
        /// Clock advance of every OS call (not `now`).
        cost: Cell<Duration>,
        hook: RefCell<Option<Hook>>,
        /// A kill lock "another call" holds, dropped once a sleep reaches the instant.
        held_lock: RefCell<Option<HeldLock>>,
    }

    impl Os {
        fn new() -> Os {
            let os = Os {
                base: Instant::now(),
                now: Rc::new(Cell::new(Duration::ZERO)),
                procs: RefCell::new(HashMap::new()),
                calls: RefCell::new(Vec::new()),
                count_error: Cell::new(false),
                list_error: Cell::new(false),
                list_needs: Cell::new(0),
                terminate_job_error: Cell::new(false),
                snapshot_error: Cell::new(false),
                reverse_rows: Cell::new(false),
                cost: Cell::new(Duration::ZERO),
                hook: RefCell::new(None),
                held_lock: RefCell::new(None),
            };
            os.add(L, proc(1_000, true));
            os
        }

        fn add(&self, pid: u32, p: P) {
            self.procs.borrow_mut().insert(pid, p);
        }

        fn set(&self, pid: u32, f: impl FnOnce(&mut P)) {
            f(self.procs.borrow_mut().get_mut(&pid).unwrap());
        }

        fn at(&self, ms: u64) -> Instant {
            self.base + Duration::from_millis(ms)
        }

        fn alive(&self, p: &P) -> bool {
            p.alive && p.dies_at.is_none_or(|t| self.now.get() < t)
        }

        fn live(&self, pid: u32, start: u64) -> bool {
            self.procs
                .borrow()
                .get(&pid)
                .is_some_and(|p| p.start == start && self.alive(p))
        }

        fn call(&self, c: C) {
            self.now.set(self.now.get() + self.cost.get());
            self.calls.borrow_mut().push(c);
            if let Some(h) = self.hook.borrow().as_ref() {
                h(&c, self);
            }
        }

        fn calls(&self) -> Vec<C> {
            self.calls.borrow().clone()
        }

        fn count(&self, f: impl Fn(&C) -> bool) -> usize {
            self.calls.borrow().iter().filter(|c| f(c)).count()
        }

        fn leader_handle(&self) -> H {
            H {
                pid: L,
                start: 1_000,
                access: Access::Kill,
                drop_cost: None,
            }
        }

        fn kill(
            &self,
            extra: &[ProcessIdentity],
            deadline: Instant,
            st: &Mutex<KillState<H>>,
        ) -> KillReport {
            let identity = id(L, 1_000);
            let identity = ProcessIdentity {
                group: format!("job:{L}"),
                ..identity
            };
            let h = self.leader_handle();
            let leader = Leader {
                identity: &identity,
                handle: &h,
                me: ME,
            };
            kill_tree(self, &leader, extra, deadline, deadline, st)
        }
    }

    fn e(code: i32) -> io::Error {
        io::Error::from_raw_os_error(code)
    }

    impl ProcessOs for Os {
        type Held = H;

        fn now(&self) -> Instant {
            self.base + self.now.get()
        }

        fn sleep(&self, d: Duration) {
            self.calls.borrow_mut().push(C::Sleep(d));
            self.now.set(self.now.get() + d);
            let free = self
                .held_lock
                .borrow()
                .as_ref()
                .is_some_and(|(_, at)| at.is_some_and(|t| self.now.get() >= t));
            if free {
                self.held_lock.borrow_mut().take();
            }
        }

        fn open_process(&self, pid: u32, access: Access) -> io::Result<H> {
            self.call(C::Open(pid, access));
            let procs = self.procs.borrow();
            let Some(p) = procs.get(&pid).filter(|p| self.alive(p)) else {
                return Err(e(ERROR_INVALID_PARAMETER));
            };
            if let Some(c) = p.open_error {
                return Err(e(c));
            }
            if access == Access::Kill && p.deny_kill_access {
                return Err(e(ERROR_ACCESS_DENIED));
            }
            Ok(H {
                pid,
                start: p.start,
                access,
                drop_cost: p.close_cost.map(|d| (self.now.clone(), d)),
            })
        }

        fn creation_time(&self, h: &H) -> io::Result<u64> {
            self.call(C::Times(h.pid));
            if self
                .procs
                .borrow()
                .get(&h.pid)
                .is_some_and(|p| p.times_error)
            {
                return Err(e(ERROR_ACCESS_DENIED));
            }
            Ok(h.start)
        }

        fn signalled(&self, h: &H, wait: Duration) -> io::Result<bool> {
            self.call(C::Signalled(h.pid, wait));
            if !self.live(h.pid, h.start) {
                return Ok(true);
            }
            let dies = self
                .procs
                .borrow()
                .get(&h.pid)
                .and_then(|p| p.dies_at)
                .filter(|t| *t <= self.now.get() + wait);
            if let Some(t) = dies {
                self.now.set(t);
                return Ok(true);
            }
            self.now.set(self.now.get() + wait);
            Ok(false)
        }

        fn terminate(&self, h: &H) -> io::Result<()> {
            self.call(C::Terminate(h.pid));
            if h.access != Access::Kill {
                return Err(e(ERROR_ACCESS_DENIED));
            }
            if let Some(p) = self.procs.borrow_mut().get_mut(&h.pid)
                && p.start == h.start
                && !p.immortal
            {
                p.alive = false;
            }
            Ok(())
        }
    }

    impl JobOs for Os {
        fn terminate_job(&self) -> io::Result<()> {
            self.call(C::TerminateJob);
            if self.terminate_job_error.get() {
                return Err(e(ERROR_ACCESS_DENIED));
            }
            for p in self.procs.borrow_mut().values_mut() {
                if p.in_job && !p.immortal {
                    p.alive = false;
                }
            }
            Ok(())
        }

        fn active_processes(&self) -> io::Result<u32> {
            self.call(C::Active);
            if self.count_error.get() {
                return Err(e(6));
            }
            let n = self
                .procs
                .borrow()
                .values()
                .filter(|p| p.in_job && self.alive(p))
                .count();
            Ok(u32::try_from(n).unwrap())
        }

        fn job_pids(&self, capacity: usize) -> io::Result<PidList> {
            self.call(C::JobPids(capacity));
            if self.list_error.get() {
                return Err(e(6));
            }
            if capacity < self.list_needs.get() {
                return Ok(PidList::TooSmall);
            }
            let mut v: Vec<u32> = self
                .procs
                .borrow()
                .iter()
                .filter(|(_, p)| p.in_job && self.alive(p))
                .map(|(k, _)| *k)
                .collect();
            v.sort_unstable();
            Ok(PidList::Complete(v))
        }

        fn in_job(&self, h: &H) -> io::Result<bool> {
            self.call(C::InJob(h.pid));
            let procs = self.procs.borrow();
            if procs.get(&h.pid).is_some_and(|p| p.in_job_error) {
                return Err(e(ERROR_ACCESS_DENIED));
            }
            Ok(procs
                .get(&h.pid)
                .is_some_and(|p| p.start == h.start && p.in_job))
        }

        fn snapshot(&self, until: Instant) -> io::Result<Vec<(u32, u32)>> {
            assert!(self.now() < until, "snapshot at or after its cutoff");
            self.call(C::Snapshot);
            if self.snapshot_error.get() {
                return Err(e(ERROR_ACCESS_DENIED));
            }
            let mut rows: Vec<(u32, u32)> = self
                .procs
                .borrow()
                .iter()
                .filter(|(_, p)| self.alive(p))
                .map(|(k, p)| (*k, p.ppid))
                .collect();
            rows.sort_unstable();
            if self.reverse_rows.get() {
                rows.reverse();
            }
            Ok(rows)
        }
    }

    fn id(pid: u32, start: u64) -> ProcessIdentity {
        ProcessIdentity {
            pid,
            start_time: start.to_string(),
            group: String::new(),
        }
    }

    fn state() -> Mutex<KillState<H>> {
        Mutex::new(KillState::default())
    }

    fn pids(r: &KillReport) -> Vec<u32> {
        r.survivors.iter().map(|s| s.pid).collect()
    }

    // ---- CL-17: the proof rule ----

    #[test]
    fn job_empty_and_handles_signalled_proves_death() {
        let os = Os::new();
        os.add(200, proc(5, false));
        let r = os.kill(&[id(200, 5)], os.at(5_000), &state());
        assert!(r.tree_dead, "{r:?}");
        assert_eq!((r.method.as_str(), r.survivors.len()), (METHOD, 0));
        assert!(!os.live(L, 1_000));
        assert!(!os.live(200, 5));
    }

    #[test]
    fn nonzero_count_is_not_proof() {
        let os = Os::new();
        os.add(300, proc(9, true));
        os.set(300, |p| p.immortal = true);
        let r = os.kill(&[], os.at(1_000), &state());
        assert!(!r.tree_dead);
        assert_eq!(r.method, METHOD_INCOMPLETE);
        // The leader was never seen signalled (the count never read 0); the member is listed.
        assert_eq!(pids(&r), vec![L, 300], "{r:?}");
    }

    #[test]
    fn unsignalled_held_is_not_proof() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.immortal = true);
        let r = os.kill(&[id(200, 5)], os.at(1_000), &state());
        assert!(!r.tree_dead);
        assert_eq!(r.method, METHOD, "the job count read 0");
        assert_eq!(pids(&r), vec![200]);
    }

    #[test]
    fn unresolved_extra_is_not_proof() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.open_error = Some(31));
        let r = os.kill(&[id(200, 5)], os.at(1_000), &state());
        assert!(!r.tree_dead);
        assert_eq!(r.survivors, vec![id(200, 5)]);
    }

    #[test]
    fn malformed_extra_is_not_proof() {
        for bad in [
            id(0, 5),
            id(SYSTEM_PID, 5),
            id(ME, 5),
            ProcessIdentity {
                pid: 200,
                start_time: "x".into(),
                group: String::new(),
            },
        ] {
            let os = Os::new();
            let r = os.kill(std::slice::from_ref(&bad), os.at(500), &state());
            assert!(!r.tree_dead, "{bad:?}");
            assert_eq!(r.survivors, vec![bad.clone()]);
            assert!(
                !os.calls().iter().any(|c| matches!(c, C::Open(..))),
                "a malformed entry is never opened: {bad:?}"
            );
        }
    }

    #[test]
    fn query_error_is_not_proof() {
        let os = Os::new();
        os.count_error.set(true);
        let r = os.kill(&[], os.at(500), &state());
        assert!(!r.tree_dead);
        assert_eq!(r.method, METHOD_INCOMPLETE);
        assert_eq!(pids(&r), vec![L]);
    }

    #[test]
    fn terminate_failure_does_not_decide() {
        // The job termination fails, but the leader dies by itself: proven.
        let os = Os::new();
        os.terminate_job_error.set(true);
        os.set(L, |p| p.dies_at = Some(Duration::from_millis(30)));
        let r = os.kill(&[], os.at(1_000), &state());
        assert!(r.tree_dead, "{r:?}");
        // And it never succeeds while the leader lives on.
        let os = Os::new();
        os.terminate_job_error.set(true);
        let r = os.kill(&[], os.at(300), &state());
        assert!(!r.tree_dead);
    }

    #[test]
    fn members_left_are_terminated_again() {
        let os = Os::new();
        os.add(300, proc(9, true));
        os.set(300, |p| p.immortal = true);
        let st = state();
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            // The member becomes killable at the third termination.
            if *c == C::TerminateJob
                && os.count(|c| *c == C::TerminateJob) == 3
                && let Some(p) = os.procs.borrow_mut().get_mut(&300)
            {
                p.immortal = false;
            }
        }));
        let r = os.kill(&[], os.at(2_000), &st);
        assert!(os.count(|c| *c == C::TerminateJob) >= 3, "{:?}", os.calls());
        assert!(r.tree_dead, "{r:?}");
    }

    #[test]
    fn opening_check_needs_an_empty_job() {
        // The leader is already dead, but a job member still runs: no opening proof.
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        os.add(300, proc(7, true));
        let r = os.kill(&[], os.at(1_000), &state());
        assert!(r.tree_dead);
        assert!(
            os.count(|c| *c == C::TerminateJob) >= 1,
            "the live member was terminated before the proof: {:?}",
            os.calls()
        );
        assert!(!os.live(300, 7));
    }

    #[test]
    fn malformed_entry_blocks_the_opening_proof() {
        // An already dead tree with an empty job is still not proven with a malformed entry.
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        let bad = id(0, 5);
        let r = os.kill(std::slice::from_ref(&bad), os.at(500), &state());
        assert!(!r.tree_dead);
        assert_eq!(r.survivors, vec![bad]);
    }

    #[test]
    fn dead_tree_returns_without_terminate() {
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        os.add(200, proc(5, false));
        os.set(200, |p| p.alive = false);
        let r = os.kill(&[id(200, 5)], os.at(1_000), &state());
        assert!(r.tree_dead);
        assert_eq!(
            os.count(|c| matches!(c, C::TerminateJob | C::Terminate(_))),
            0,
            "{:?}",
            os.calls()
        );
    }

    #[test]
    fn three_calls() {
        let os = Os::new();
        let st = state();
        // 1: proven.
        assert!(os.kill(&[], os.at(1_000), &st).tree_dead);
        // 2: a live extra outside the job that survives termination times out as a survivor.
        os.add(200, proc(5, false));
        os.set(200, |p| p.immortal = true);
        let r = os.kill(&[id(200, 5)], os.at(2_000), &st);
        assert!(!r.tree_dead);
        assert_eq!(r.survivors, vec![id(200, 5)]);
        // 3: an expired call with the same list still lists it.
        os.now.set(Duration::from_millis(3_000));
        let r = os.kill(&[id(200, 5)], os.at(3_000), &st);
        assert!(!r.tree_dead);
        assert_eq!(r.method, METHOD_INCOMPLETE);
        assert_eq!(pids(&r), vec![L, 200]);
    }

    #[test]
    fn survivors_are_confirmed_members() {
        let os = Os::new();
        os.add(300, proc(9, true));
        os.set(300, |p| p.immortal = true);
        // 301 is listed, but by the time it is opened the pid names a process outside the
        // job.
        os.add(301, proc(10, true));
        os.set(301, |p| p.immortal = true);
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if let C::JobPids(_) = c {
                os.set(301, |p| {
                    p.in_job = false;
                    p.start = 11;
                });
            }
        }));
        let r = os.kill(&[], os.at(500), &state());
        assert!(!r.tree_dead);
        assert!(pids(&r).contains(&300), "{r:?}");
        assert!(!pids(&r).contains(&301), "{r:?}");
        let m = r.survivors.iter().find(|s| s.pid == 300).unwrap();
        assert_eq!(m.group, format!("job:{L}"));
        assert_eq!(m.start_time, "9");
    }

    #[test]
    fn list_failure_is_incomplete() {
        let os = Os::new();
        os.add(300, proc(9, true));
        os.set(300, |p| p.immortal = true);
        os.list_error.set(true);
        let r = os.kill(&[], os.at(500), &state());
        assert_eq!(r.method, METHOD_INCOMPLETE);
        assert!(!pids(&r).contains(&300), "no snapshot: {r:?}");
        // The pre-kill walk's list and the survivor snapshot's, each once.
        assert_eq!(os.count(|c| matches!(c, C::JobPids(_))), 2);
    }

    #[test]
    fn nonzero_last_read_is_incomplete() {
        let os = Os::new();
        os.add(300, proc(9, true));
        os.set(300, |p| p.immortal = true);
        let r = os.kill(&[], os.at(500), &state());
        assert_eq!(r.method, METHOD_INCOMPLETE);
        // A zero last read with an unproven extra is complete.
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.open_error = Some(31));
        let r = os.kill(&[id(200, 5)], os.at(500), &state());
        assert_eq!(r.method, METHOD);
    }

    #[test]
    fn list_grows_by_doubling() {
        let os = Os::new();
        os.list_needs.set(256);
        assert!(list_members(&os, os.at(1_000)).is_some());
        assert_eq!(
            os.calls(),
            vec![C::JobPids(64), C::JobPids(128), C::JobPids(256)]
        );
        let os = Os::new();
        os.list_needs.set(LIST_MAX + 1);
        assert_eq!(list_members(&os, os.at(1_000)), None);
        assert_eq!(os.calls().last(), Some(&C::JobPids(LIST_MAX)));
    }

    #[test]
    fn expiry_inside_a_list_retry_makes_no_further_call() {
        let os = Os::new();
        os.list_needs.set(1_000);
        os.cost.set(Duration::from_millis(10));
        assert_eq!(list_members(&os, os.at(15)), None);
        assert_eq!(os.calls(), vec![C::JobPids(64), C::JobPids(128)]);
    }

    #[test]
    fn expiry_between_the_two_opens_stops() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.deny_kill_access = true);
        os.cost.set(Duration::from_millis(10));
        assert!(matches!(open_verified(&os, 200, 5, os.at(10)), Opened::Cut));
        assert_eq!(os.calls(), vec![C::Open(200, Access::Kill)]);
    }

    #[test]
    fn expiry_between_open_and_creation_time_stops() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.cost.set(Duration::from_millis(10));
        assert!(matches!(open_verified(&os, 200, 5, os.at(10)), Opened::Cut));
        assert_eq!(os.calls(), vec![C::Open(200, Access::Kill)]);
    }

    #[test]
    fn sub_millisecond_budget_polls() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.immortal = true);
        let st = state();
        // Leave 0.5 ms for the handle waits of the first zero-count round.
        let deadline = os.base + Duration::from_micros(500);
        let _ = os.kill(&[id(200, 5)], deadline, &st);
        for c in os.calls() {
            if let C::Signalled(_, w) = c {
                assert_eq!(w, Duration::ZERO, "{:?}", os.calls());
            }
        }
        assert!(os.now() <= deadline, "no wait passed the deadline");
        // A whole budget is floored to milliseconds, then the remainder polls.
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.immortal = true);
        let deadline = os.base + Duration::from_micros(2_700);
        let _ = os.kill(&[id(200, 5)], deadline, &state());
        let waits: Vec<Duration> = os
            .calls()
            .iter()
            .filter_map(|c| match c {
                C::Signalled(200, w) => Some(*w),
                _ => None,
            })
            .collect();
        assert!(
            waits.contains(&Duration::from_millis(2)),
            "{:?}",
            os.calls()
        );
        assert!(waits.contains(&Duration::ZERO), "{:?}", os.calls());
        assert!(os.now() <= deadline);
    }

    /// The wait budget comes from one clock read: an expired deadline makes no call, any
    /// positive remainder under 1 ms polls, a larger one is floored and capped.
    #[test]
    fn budget_separates_expiry_from_a_sub_millisecond_remainder() {
        let os = Os::new();
        let cap = PROOF_WAIT;
        let at = |d: Duration| os.base + d;
        assert_eq!(budget(&os, at(Duration::ZERO), cap), None);
        assert_eq!(
            budget(&os, at(Duration::from_nanos(1)), cap),
            Some(Duration::ZERO)
        );
        assert_eq!(
            budget(&os, at(Duration::from_micros(1_500)), cap),
            Some(Duration::from_millis(1))
        );
        assert_eq!(budget(&os, at(Duration::from_secs(1)), cap), Some(cap));
    }

    /// A deadline reached right before the proof waits makes no wait call at all; one
    /// nanosecond before it, the leader is polled.
    #[test]
    fn proof_waits_at_both_deadline_boundaries() {
        for (left, polls) in [(Duration::ZERO, false), (Duration::from_nanos(1), true)] {
            let os = Os::new();
            os.add(300, proc(7, true));
            let deadline = os.at(1_000);
            // The proof round's count read (the second; the opening check made the first)
            // reads 0, and the clock jumps to `deadline - left` on it.
            let reads = Cell::new(0);
            *os.hook.borrow_mut() = Some(Box::new(move |c, os| {
                if *c == C::Active {
                    reads.set(reads.get() + 1);
                    if reads.get() == 2 {
                        os.now.set(Duration::from_secs(1) - left);
                    }
                }
            }));
            let r = os.kill(&[], deadline, &state());
            let calls = os.calls();
            let after = calls
                .iter()
                .skip_while(|c| **c != C::Active)
                .skip(1)
                .skip_while(|c| **c != C::Active)
                .skip(1);
            let waits: Vec<&C> = after.filter(|c| matches!(c, C::Signalled(..))).collect();
            if polls {
                assert_eq!(
                    waits.first(),
                    Some(&&C::Signalled(L, Duration::ZERO)),
                    "{calls:?}"
                );
            } else {
                assert!(waits.is_empty(), "a wait after the deadline: {calls:?}");
                assert!(!r.tree_dead);
            }
        }
    }

    /// An extra first resolved in a proof round is terminated once in that round.
    #[test]
    fn new_extra_is_terminated_once() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.open_error = Some(31));
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if *c == C::TerminateJob {
                os.set(200, |p| p.open_error = None);
            }
        }));
        let r = os.kill(&[id(200, 5)], os.at(1_000), &state());
        assert!(r.tree_dead, "{r:?}");
        assert_eq!(os.count(|c| *c == C::Terminate(200)), 1, "{:?}", os.calls());
    }

    #[test]
    fn nonzero_job_rounds_retry_an_extra() {
        let os = Os::new();
        os.add(300, proc(9, true));
        os.set(300, |p| p.immortal = true);
        os.add(200, proc(5, false));
        os.set(200, |p| p.open_error = Some(31));
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            // The extra becomes openable while the job stays nonempty.
            if *c == C::Active && os.count(|c| *c == C::Active) == 3 {
                os.set(200, |p| p.open_error = None);
            }
        }));
        let st = state();
        let r = os.kill(&[id(200, 5)], os.at(1_000), &st);
        assert!(!r.tree_dead);
        assert!(os.calls().contains(&C::Terminate(200)), "{:?}", os.calls());
        assert!(!os.live(200, 5), "held and terminated");
    }

    #[test]
    fn zero_job_with_unverifiable_extra_paces() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.open_error = Some(31));
        let r = os.kill(&[id(200, 5)], os.at(200), &state());
        assert!(!r.tree_dead);
        let rounds = os.count(|c| *c == C::Active);
        let sleeps = os.count(|c| matches!(c, C::Sleep(_)));
        assert!(rounds > 2, "{:?}", os.calls());
        // The round that saw the leader signal made progress; every other round slept.
        assert!(sleeps + 1 >= rounds, "rounds {rounds}, sleeps {sleeps}");
        assert!(rounds <= 25, "no spin: {rounds} rounds in 200 ms");
    }

    #[test]
    fn sleeps_never_pass_the_deadline() {
        // Busy poll.
        let os = Os::new();
        let st = state();
        let g = st.lock().unwrap();
        let deadline = os.base + Duration::from_micros(25_500);
        let r = os.kill(&[], deadline, &st);
        drop(g);
        assert_eq!(r.method, METHOD_BUSY);
        assert_eq!(os.now(), deadline);
        // Query-error path.
        let os = Os::new();
        os.count_error.set(true);
        let deadline = os.base + Duration::from_micros(33_300);
        let _ = os.kill(&[], deadline, &state());
        assert!(os.now() <= deadline);
        for c in os.calls() {
            if let C::Sleep(d) = c {
                assert!(d <= STEP, "{d:?}");
            }
        }
    }

    #[test]
    fn expired_call_makes_no_os_call() {
        let os = Os::new();
        os.now.set(Duration::from_millis(10));
        let st = state();
        let r = os.kill(&[id(200, 5)], os.at(10), &st);
        assert!(os.calls().is_empty(), "{:?}", os.calls());
        assert_eq!(r.method, METHOD_INCOMPLETE);
        assert_eq!(pids(&r), vec![L, 200]);
    }

    #[test]
    fn expired_call_with_busy_lock_is_busy() {
        let os = Os::new();
        os.now.set(Duration::from_millis(10));
        let st = state();
        let _g = st.lock().unwrap();
        let r = os.kill(&[id(200, 5)], os.at(10), &st);
        assert_eq!(r.method, METHOD_BUSY);
        assert!(os.calls().is_empty());
        assert_eq!(pids(&r), vec![L, 200]);
    }

    #[test]
    fn busy_returns_the_supplied_identities() {
        let os = Os::new();
        let st = state();
        let _g = st.lock().unwrap();
        let r = os.kill(&[id(200, 5), id(201, 6)], os.at(50), &st);
        assert_eq!(r.method, METHOD_BUSY);
        assert!(!r.tree_dead);
        assert_eq!(pids(&r), vec![L, 200, 201]);
        assert!(
            os.calls().iter().all(|c| matches!(c, C::Sleep(_))),
            "{:?}",
            os.calls()
        );
    }

    #[test]
    fn poisoned_lock_is_taken_over() {
        let os = Os::new();
        let st = state();
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _g = st.lock().unwrap();
            crate::fake::inject_panic("injected panic that poisons the lock");
        }));
        assert!(os.kill(&[], os.at(1_000), &st).tree_dead);
    }

    // ---- CL-18: extras ----

    #[test]
    fn stale_extra_is_not_terminated() {
        let os = Os::new();
        os.add(200, proc(6, false));
        os.set(200, |p| p.immortal = false);
        let r = os.kill(&[id(200, 5)], os.at(1_000), &state());
        assert!(r.tree_dead, "stale resolves: {r:?}");
        assert!(os.live(200, 6), "the process now at the pid survives");
        assert!(!os.calls().contains(&C::Terminate(200)));
    }

    #[test]
    fn gone_extra_is_resolved() {
        let os = Os::new();
        let r = os.kill(&[id(200, 5)], os.at(1_000), &state());
        assert!(r.tree_dead, "{r:?}");
    }

    #[test]
    fn access_denied_extra_is_waited_not_killed() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| {
            p.deny_kill_access = true;
            p.dies_at = Some(Duration::from_millis(300));
        });
        let r = os.kill(&[id(200, 5)], os.at(2_000), &state());
        assert!(r.tree_dead, "{r:?}");
        assert!(os.calls().contains(&C::Open(200, Access::Wait)));
        // It died on its own at 300 ms: the termination through the wait handle failed.
        assert!(os.now() >= os.at(300), "it died on its own");
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.deny_kill_access = true);
        let r = os.kill(&[id(200, 5)], os.at(500), &state());
        assert!(!r.tree_dead);
        assert!(os.live(200, 5), "never killed through a wait-only handle");
        assert_eq!(pids(&r), vec![200]);
    }

    #[test]
    fn unverifiable_extra_is_a_survivor() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.times_error = true);
        let r = os.kill(&[id(200, 5)], os.at(500), &state());
        assert!(!r.tree_dead);
        assert_eq!(r.survivors, vec![id(200, 5)]);
        assert!(
            os.live(200, 5),
            "an unverified handle is never used to kill"
        );
    }

    #[test]
    fn reserved_pids_are_never_opened() {
        let os = Os::new();
        for pid in [0, SYSTEM_PID, ME] {
            os.add(pid, proc(5, false));
        }
        let r = os.kill(
            &[id(0, 5), id(SYSTEM_PID, 5), id(ME, 5)],
            os.at(300),
            &state(),
        );
        assert!(!r.tree_dead);
        assert!(!os.calls().iter().any(|c| matches!(c, C::Open(..))));
        assert_eq!(pids(&r), vec![0, SYSTEM_PID, ME]);
    }

    #[test]
    fn held_handle_blocks_a_later_empty_call() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.immortal = true);
        let st = state();
        let r = os.kill(&[id(200, 5)], os.at(300), &st);
        assert!(!r.tree_dead);
        assert_eq!(st.lock().unwrap().held_count(), 1);
        let r = os.kill(&[], os.at(600), &st);
        assert!(!r.tree_dead, "the held extra still lives");
        assert_eq!(r.survivors, vec![id(200, 5)]);
        os.set(200, |p| p.alive = false);
        let r = os.kill(&[], os.at(900), &st);
        assert!(r.tree_dead, "{r:?}");
        assert_eq!(st.lock().unwrap().held_count(), 0);
    }

    #[test]
    fn busy_then_original_list_retry() {
        let os = Os::new();
        // pid 200 is now a process with start 6; the stale record says 5.
        os.add(200, proc(6, false));
        os.set(200, |p| p.immortal = true);
        let list = [id(200, 5), id(200, 6)];
        let st = state();
        let g = st.lock().unwrap();
        let r = os.kill(&list, os.at(50), &st);
        drop(g);
        assert_eq!(r.method, METHOD_BUSY);
        assert_eq!(r.survivors.iter().filter(|s| s.pid == 200).count(), 1);
        assert_eq!(
            r.survivors
                .iter()
                .find(|s| s.pid == 200)
                .unwrap()
                .start_time,
            "5",
            "the smallest start"
        );
        let r = os.kill(&list, os.at(500), &st);
        assert!(!r.tree_dead, "nothing proven while the current one lives");
        assert_eq!(st.lock().unwrap().held_count(), 1);
        assert_eq!(r.survivors, vec![id(200, 6)]);
        os.set(200, |p| p.alive = false);
        let r = os.kill(&list, os.at(900), &st);
        assert!(r.tree_dead, "{r:?}");
    }

    #[test]
    fn expiry_during_the_first_open_leaves_the_second_a_survivor() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.add(201, proc(6, false));
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if *c == C::Open(200, Access::Kill) {
                os.now.set(Duration::from_millis(100));
            }
        }));
        let r = os.kill(&[id(200, 5), id(201, 6)], os.at(100), &state());
        assert!(!r.tree_dead);
        assert!(!os.calls().iter().any(|c| matches!(c, C::Open(201, _))));
        assert!(pids(&r).contains(&201), "{r:?}");
        assert!(pids(&r).contains(&200), "{r:?}");
    }

    #[test]
    fn unresolved_identity_is_not_retained() {
        let os = Os::new();
        os.add(200, proc(5, false));
        os.set(200, |p| p.open_error = Some(31));
        let st = state();
        let r = os.kill(&[id(200, 5)], os.at(300), &st);
        assert!(!r.tree_dead);
        assert_eq!(st.lock().unwrap().held_count(), 0);
        // A later call without it proves the tree: it was never kept.
        let r = os.kill(&[], os.at(600), &st);
        assert!(r.tree_dead, "{r:?}");
    }

    #[test]
    fn duplicates_report_one_per_pid() {
        let os = Os::new();
        os.set(L, |p| p.immortal = true);
        os.add(201, proc(9, false));
        os.set(201, |p| p.open_error = Some(31));
        let bad = ProcessIdentity {
            pid: 202,
            start_time: "x".into(),
            group: String::new(),
        };
        let r = os.kill(
            &[
                id(L, 1_000),
                id(201, 9),
                id(201, 8),
                id(201, 8),
                bad.clone(),
                bad.clone(),
            ],
            os.at(200),
            &state(),
        );
        assert!(!r.tree_dead);
        assert_eq!(pids(&r), vec![L, 201, 202], "{r:?}");
        assert_eq!(
            r.survivors[0].group,
            format!("job:{L}"),
            "the leader entry wins"
        );
        assert_eq!(r.survivors[1].start_time, "8");
    }

    // ---- PR 10a1: `lock_by`, `attempt`, `proved_at` ----

    /// The kill lock held by "another call", freed once a sleep reaches `free_ms` (never
    /// when `None`).
    fn held_until(os: &Os, free_ms: Option<u64>) -> &'static Mutex<KillState<H>> {
        let st: &'static Mutex<KillState<H>> = Box::leak(Box::new(state()));
        *os.held_lock.borrow_mut() = Some((st.lock().unwrap(), free_ms.map(Duration::from_millis)));
        st
    }

    fn kill_by(
        os: &Os,
        lock_by: Instant,
        deadline: Instant,
        st: &Mutex<KillState<H>>,
    ) -> KillReport {
        let identity = ProcessIdentity {
            group: format!("job:{L}"),
            ..id(L, 1_000)
        };
        let h = os.leader_handle();
        let leader = Leader {
            identity: &identity,
            handle: &h,
            me: ME,
        };
        kill_tree(os, &leader, &[], lock_by, deadline, st)
    }

    fn signal_ops(os: &Os) -> usize {
        os.count(|c| matches!(c, C::TerminateJob | C::Terminate(_)))
    }

    #[test]
    fn busy_at_lock_by() {
        // Freed before `lock_by`: the kill runs.
        let os = Os::new();
        let st = held_until(&os, Some(100));
        let r = kill_by(&os, os.at(250), os.at(5_000), st);
        assert!(r.tree_dead && !r.is_busy(), "{r:?}");
        assert!(signal_ops(&os) > 0);
        // Freed exactly at `lock_by`, and just after it: busy, with zero signal operations.
        for free in [Some(250), Some(260), None] {
            let os = Os::new();
            let st = held_until(&os, free);
            let r = kill_by(&os, os.at(250), os.at(5_000), st);
            assert_eq!(
                (r.method.as_str(), r.tree_dead, r.attempt, r.proved_at),
                (METHOD_BUSY, false, KillAttempt::NotAttempted, None),
                "{free:?}"
            );
            assert!(r.is_busy());
            assert!(
                os.calls().iter().all(|c| matches!(c, C::Sleep(_))),
                "{free:?}: {:?}",
                os.calls()
            );
            assert_eq!(os.now(), os.at(250), "waited to lock_by");
        }
    }

    #[test]
    fn attempt_and_proof_time() {
        // Proven after termination: `Signalled`, `proved_at` the proving read's reading.
        let os = Os::new();
        os.cost.set(Duration::from_millis(1));
        let r = os.kill(&[], os.at(5_000), &state());
        assert_eq!(
            (r.tree_dead, r.attempt),
            (true, KillAttempt::Signalled),
            "{r:?}"
        );
        assert_eq!(r.proved_at, Some(os.now()));
        // A dead tree: `AlreadyDead`, `proved_at` the opening check's reading, no termination.
        let os = Os::new();
        os.cost.set(Duration::from_millis(1));
        os.set(L, |p| p.alive = false);
        let r = os.kill(&[], os.at(5_000), &state());
        assert_eq!(
            (r.tree_dead, r.attempt),
            (true, KillAttempt::AlreadyDead),
            "{r:?}"
        );
        assert_eq!(r.proved_at, Some(os.now()));
        assert_eq!(signal_ops(&os), 0);
        // Expired and busy: `NotAttempted`, no proof time.
        let os = Os::new();
        let r = os.kill(&[], os.at(0), &state());
        assert_eq!((r.attempt, r.proved_at), (KillAttempt::NotAttempted, None));
        let os = Os::new();
        let st = held_until(&os, None);
        let r = os.kill(&[], os.at(300), st);
        assert_eq!((r.attempt, r.proved_at), (KillAttempt::NotAttempted, None));
        // Not proven after termination: `Signalled`, no proof time.
        let os = Os::new();
        os.set(L, |p| p.immortal = true);
        let r = os.kill(&[], os.at(300), &state());
        assert_eq!(
            (r.tree_dead, r.attempt, r.proved_at),
            (false, KillAttempt::Signalled, None)
        );
        // The last observation, the proof walk's snapshot, started before the deadline and
        // finished after it: the proof counts, with a `proved_at` past the deadline.
        let os = Os::new();
        os.cost.set(Duration::from_millis(10));
        let deadline = os.at(75);
        let r = os.kill(&[], deadline, &state());
        assert_eq!(
            (r.tree_dead, r.attempt),
            (true, KillAttempt::Signalled),
            "{r:?}"
        );
        assert_eq!(r.proved_at, Some(os.at(80)), "{r:?}");
        // The proving read is the clean walk's last snapshot, taken after the extra handle
        // signalled and was closed (closing it costs 2 ms here): `proved_at` is the clock
        // right after that snapshot. Once with the tree already dead (the opening check),
        // once in the proof loop after termination, the extra the last to signal.
        for (leader_alive, dies_ms, attempt) in [
            (false, 4, KillAttempt::AlreadyDead),
            (true, 50, KillAttempt::Signalled),
        ] {
            let os = Os::new();
            os.cost.set(Duration::from_millis(1));
            os.set(L, |p| p.alive = leader_alive);
            os.add(200, proc(5, false));
            os.set(200, |p| {
                p.dies_at = Some(Duration::from_millis(dies_ms));
                p.close_cost = Some(Duration::from_millis(2));
            });
            let seen = Rc::new(Cell::new(None));
            let at = seen.clone();
            *os.hook.borrow_mut() = Some(Box::new(move |c, os| {
                if matches!(c, C::Snapshot) {
                    at.set(Some(os.now()));
                }
            }));
            let r = os.kill(&[id(200, 5)], os.at(5_000), &state());
            assert_eq!(
                (r.tree_dead, r.attempt),
                (true, attempt),
                "{r:?} {:?}",
                os.calls()
            );
            assert!(seen.get().is_some(), "{:?}", os.calls());
            assert_eq!(r.proved_at, seen.get(), "{:?}", os.calls());
        }
    }

    // ---- X2c: processes Windows placed outside the job (x2c-packaged-escape.md) ----

    fn outside_pids(r: &KillReport) -> Vec<u32> {
        r.outside.iter().map(|s| s.pid).collect()
    }

    /// X2c-1: member → outside child → no-job grandchild, rows in reverse order.
    #[test]
    fn outside_chain_is_found_and_ended() {
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        os.add(400, child(1_200, 300));
        os.add(500, child(1_300, 400));
        os.reverse_rows.set(true);
        let r = os.kill(&[], os.at(5_000), &state());
        assert!(r.tree_dead, "{r:?}");
        assert_eq!(outside_pids(&r), [400, 500]);
        assert!(!os.live(400, 1_200) && !os.live(500, 1_300));
        // Both waves ran in the pre-kill walk, before the job's termination.
        let calls = os.calls();
        let grandchild = calls.iter().position(|c| matches!(c, C::Open(500, _)));
        let term = calls.iter().position(|c| *c == C::TerminateJob);
        assert!(grandchild < term, "{calls:?}");
    }

    /// X2c-1: a grandchild's pid taken by an unrelated process before its open.
    #[test]
    fn a_pid_replaced_before_its_open_is_not_taken() {
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        os.add(400, child(1_200, 300));
        os.add(500, child(1_300, 400));
        let replaced = Cell::new(false);
        *os.hook.borrow_mut() = Some(Box::new(move |c, os| {
            if matches!(c, C::Open(500, _)) && !replaced.replace(true) {
                os.procs.borrow_mut().insert(500, child(1_400, 999));
            }
        }));
        let r = os.kill(&[], os.at(5_000), &state());
        assert!(r.tree_dead, "{r:?}");
        assert_eq!(outside_pids(&r), [400]);
        assert!(os.live(500, 1_400), "the unrelated process survives");
    }

    /// X2c-1: a member leaves the job list (it ends) while the child it started after the
    /// pre-kill walk lives; the member verified earlier in the call stays a parent.
    #[test]
    fn a_member_that_left_the_job_stays_a_parent() {
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if matches!(c, C::TerminateJob) && !os.procs.borrow().contains_key(&400) {
                os.procs.borrow_mut().insert(400, child(1_200, 300));
            }
        }));
        let r = os.kill(&[], os.at(5_000), &state());
        assert!(r.tree_dead, "{r:?}");
        assert_eq!(outside_pids(&r), [400]);
        assert!(!os.live(400, 1_200));
    }

    /// X2c-2: a dead leader, an empty job, and the leader's live outside child.
    #[test]
    fn the_opening_check_walks_before_already_dead() {
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        os.add(400, child(2_000, L));
        let r = os.kill(&[], os.at(5_000), &state());
        assert_eq!(
            (r.tree_dead, r.attempt),
            (true, KillAttempt::Signalled),
            "{r:?}"
        );
        assert_eq!(outside_pids(&r), [400]);
        assert!(!os.live(400, 2_000));
        // A dead tree with no outside child is still proven without a signal.
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        let r = os.kill(&[], os.at(5_000), &state());
        assert_eq!((r.tree_dead, r.attempt), (true, KillAttempt::AlreadyDead));
        assert_eq!(signal_ops(&os), 0);
    }

    fn incomplete(r: &KillReport) {
        assert_eq!(
            (r.tree_dead, r.method.as_str()),
            (false, METHOD_INCOMPLETE),
            "{r:?}"
        );
    }

    /// X2c-3: a failed snapshot leaves no proof.
    #[test]
    fn a_failed_snapshot_is_unproven() {
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        os.snapshot_error.set(true);
        let r = os.kill(&[], os.at(300), &state());
        incomplete(&r);
        assert!(r.survivors.is_empty(), "no survivor invented: {r:?}");
    }

    /// X2c-3: a member whose membership cannot be read, though it ends with the job (no
    /// reported parent, so it is never a walk candidate).
    #[test]
    fn an_unreadable_member_is_unproven() {
        let os = Os::new();
        os.add(300, proc(1_100, true));
        os.set(300, |p| p.in_job_error = true);
        let r = os.kill(&[], os.at(300), &state());
        incomplete(&r);
        assert!(pids(&r).contains(&300), "{r:?}");
    }

    /// X2c-3: a candidate that cannot be opened is a survivor, never terminated.
    #[test]
    fn an_unreadable_candidate_is_unproven() {
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        os.add(400, child(2_000, L));
        os.set(400, |p| p.open_error = Some(ERROR_ACCESS_DENIED));
        let r = os.kill(&[], os.at(300), &state());
        incomplete(&r);
        assert!(pids(&r).contains(&400), "{r:?}");
        assert!(os.live(400, 2_000));
        assert_eq!(os.count(|c| matches!(c, C::Terminate(400))), 0);
    }

    /// X2c-3: a found process opened without terminate rights, and one whose termination
    /// succeeds but never signals.
    #[test]
    fn a_found_process_that_does_not_end_is_unproven() {
        for deny in [true, false] {
            let os = Os::new();
            os.set(L, |p| p.alive = false);
            os.add(400, child(2_000, L));
            os.set(400, |p| {
                p.deny_kill_access = deny;
                p.immortal = !deny;
            });
            let r = os.kill(&[], os.at(300), &state());
            incomplete(&r);
            assert_eq!(outside_pids(&r), [400]);
            assert!(pids(&r).contains(&400), "{r:?}");
        }
    }

    /// X2c-3: only the pre-kill walk's first snapshot runs past its cutoff. Termination
    /// still runs before the deadline, later walks find and end the member's outside child,
    /// and the unfinished walk keeps the call unproven.
    #[test]
    fn the_pre_kill_walk_leaves_time_to_signal() {
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        os.add(400, child(2_000, 300));
        let stalled = Cell::new(false);
        *os.hook.borrow_mut() = Some(Box::new(move |c, os| {
            if matches!(c, C::Snapshot) && !stalled.replace(true) {
                os.now.set(os.now.get() + Duration::from_millis(300));
            }
        }));
        let r = os.kill(&[], os.at(500), &state());
        incomplete(&r);
        let calls = os.calls();
        let snap = calls.iter().position(|c| *c == C::Snapshot).unwrap();
        let term = calls.iter().position(|c| *c == C::TerminateJob);
        assert!(term.is_some_and(|t| t > snap), "{calls:?}");
        assert!(!os.live(400, 2_000), "{calls:?}");
    }

    /// X2c-3: only the first member census fails; the member dies with the job unverified,
    /// so a later empty census cannot prove death over its live outside child.
    #[test]
    fn a_failed_first_census_keeps_the_call_unproven() {
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        os.add(400, child(1_200, 300));
        let first = Cell::new(true);
        *os.hook.borrow_mut() = Some(Box::new(move |c, os| {
            if matches!(c, C::JobPids(_)) {
                os.list_error.set(first.replace(false));
            }
        }));
        let r = os.kill(&[], os.at(5_000), &state());
        incomplete(&r);
    }

    /// X2c-3: the pre-kill member list alone runs past the cutoff.
    #[test]
    fn a_census_cut_before_member_verification_keeps_the_call_unproven() {
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        os.add(400, child(1_200, 300));
        let stalled = Cell::new(false);
        *os.hook.borrow_mut() = Some(Box::new(move |c, os| {
            if matches!(c, C::JobPids(_)) && !stalled.replace(true) {
                os.now.set(Duration::from_millis(500));
            }
        }));
        let r = os.kill(&[], os.at(1_000), &state());
        assert!(
            os.live(400, 1_200),
            "400 survived because 300 died unverified"
        );
        incomplete(&r);
    }

    /// X2c-4: created before its parent (an older owner's child): neither taken nor a
    /// survivor.
    #[test]
    fn an_older_candidate_is_ignored() {
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        os.add(400, child(500, L));
        let r = os.kill(&[], os.at(5_000), &state());
        assert_eq!(
            (r.tree_dead, r.attempt),
            (true, KillAttempt::AlreadyDead),
            "{r:?}"
        );
        assert!(os.live(400, 500));
    }

    /// X2c-3/4: a creation time equal to the parent's never authorizes termination and
    /// leaves the proof unconfirmed.
    #[test]
    fn an_equal_creation_time_is_unresolved() {
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        os.add(400, child(1_000, L));
        let r = os.kill(&[], os.at(300), &state());
        incomplete(&r);
        assert!(pids(&r).contains(&400), "{r:?}");
        assert!(os.live(400, 1_000));
        assert_eq!(os.count(|c| matches!(c, C::Terminate(400))), 0);
    }

    /// X2c-4: reported with another parent after the open, or gone mid-walk.
    #[test]
    fn reparented_or_gone_candidates_are_ignored() {
        // Another parent in the post-open snapshot.
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        os.add(400, child(2_000, L));
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if matches!(c, C::Times(400)) {
                os.procs.borrow_mut().get_mut(&400).unwrap().ppid = 999;
            }
        }));
        let r = os.kill(&[], os.at(5_000), &state());
        assert!(r.tree_dead && r.outside.is_empty(), "{r:?}");
        assert!(os.live(400, 2_000));
        // Gone before its open, and gone between the open and the post-open snapshot.
        for at_open in [true, false] {
            let os = Os::new();
            os.set(L, |p| p.alive = false);
            os.add(400, child(2_000, L));
            *os.hook.borrow_mut() = Some(Box::new(move |c, os| {
                let hit = if at_open {
                    matches!(c, C::Open(400, _))
                } else {
                    matches!(c, C::Times(400))
                };
                if hit {
                    os.procs.borrow_mut().get_mut(&400).unwrap().alive = false;
                }
            }));
            let r = os.kill(&[], os.at(5_000), &state());
            assert!(r.tree_dead && r.outside.is_empty(), "{r:?}");
            assert!(!pids(&r).contains(&400));
        }
    }

    /// X2c-5: a process found and pinned by one call, a later scan failing, then an
    /// empty-job close that still walks from it.
    #[test]
    fn a_found_process_stays_a_parent_across_calls() {
        let os = Os::new();
        let st = state();
        os.set(L, |p| p.alive = false);
        os.add(400, child(2_000, L));
        os.set(400, |p| p.immortal = true);
        let r = os.kill(&[], os.at(300), &st);
        incomplete(&r);
        assert_eq!(outside_pids(&r), [400]);
        // A failing scan: 400 ends, its proof cannot be completed.
        os.set(400, |p| p.immortal = false);
        os.add(500, child(2_100, 400));
        os.snapshot_error.set(true);
        let r = os.kill(&[], os.at(600), &st);
        incomplete(&r);
        assert!(!os.live(400, 2_000));
        // The close: the job is empty and 400 is dead, yet its child is found and ended.
        os.snapshot_error.set(false);
        let r = os.kill(&[], os.at(5_000), &st);
        assert!(r.tree_dead, "{r:?}");
        assert_eq!(outside_pids(&r), [500]);
        assert!(!os.live(500, 2_100));
        assert_eq!(st.lock().unwrap().held_count(), 0);
    }

    /// A leader identity whose start could not be read at spawn (an empty `start_time`).
    fn kill_unread_leader(os: &Os, deadline: Instant) -> KillReport {
        let identity = ProcessIdentity {
            pid: L,
            start_time: String::new(),
            group: format!("job:{L}"),
        };
        let h = os.leader_handle();
        let leader = Leader {
            identity: &identity,
            handle: &h,
            me: ME,
        };
        kill_tree(os, &leader, &[], deadline, deadline, &state())
    }

    /// A leader start missing from the identity is read on the leader's handle: the tree is
    /// proven, and the leader's outside child is found; when that read fails too, the call
    /// is unproven and the child is not taken.
    #[test]
    fn an_unread_leader_start_comes_from_its_handle() {
        let os = Os::new();
        let r = kill_unread_leader(&os, os.at(5_000));
        assert!(r.tree_dead, "{r:?}");
        let os = Os::new();
        os.add(400, child(2_000, L));
        let r = kill_unread_leader(&os, os.at(5_000));
        assert!(r.tree_dead, "{r:?}");
        assert_eq!(outside_pids(&r), [400]);
        assert!(!os.live(400, 2_000));
        let os = Os::new();
        os.set(L, |p| p.times_error = true);
        os.add(400, child(2_000, L));
        let r = kill_unread_leader(&os, os.at(300));
        incomplete(&r);
        assert!(os.live(400, 2_000));
    }

    /// X2c-4: an opened candidate missing from the post-open snapshot while a row there
    /// still reports it as parent: its child cannot be placed, so no proof.
    #[test]
    fn an_opened_escape_gone_with_a_live_child_cannot_prove() {
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        os.add(400, child(1_200, 300));
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if matches!(c, C::Times(400)) && !os.procs.borrow().contains_key(&500) {
                os.add(500, child(1_300, 400));
                os.set(400, |p| p.alive = false);
            }
        }));
        let r = os.kill(&[], os.at(5_000), &state());
        assert!(
            !r.tree_dead || !os.live(500, 1_300),
            "proved death over a live descendant: {r:?}"
        );
    }

    /// X2c-4: an opened candidate whose reads fail because it exited, absent from the
    /// post-open snapshot, is gone; one still listed stays unresolved.
    #[test]
    fn an_opened_unreadable_candidate_is_resolved_by_the_snapshot() {
        for exits in [true, false] {
            let os = Os::new();
            os.set(L, |p| p.alive = false);
            os.add(400, child(2_000, L));
            *os.hook.borrow_mut() = Some(Box::new(move |c, os| {
                if matches!(c, C::InJob(400)) {
                    os.set(400, |p| {
                        p.in_job_error = true;
                        p.alive = !exits;
                    });
                }
            }));
            let r = os.kill(&[], os.at(300), &state());
            if exits {
                assert!(r.tree_dead && !pids(&r).contains(&400), "{r:?}");
            } else {
                incomplete(&r);
                assert!(pids(&r).contains(&400), "{r:?}");
            }
        }
    }

    /// X2c-3: the same for a listed member: gone from the walk's snapshot, it is gone.
    #[test]
    fn an_opened_unreadable_member_is_resolved_by_the_snapshot() {
        for exits in [true, false] {
            let os = Os::new();
            os.add(300, proc(1_100, true));
            *os.hook.borrow_mut() = Some(Box::new(move |c, os| {
                if matches!(c, C::InJob(300)) {
                    os.set(300, |p| {
                        p.in_job_error = true;
                        if exits {
                            p.alive = false;
                        }
                    });
                }
            }));
            let r = os.kill(&[], os.at(300), &state());
            if exits {
                assert!(r.tree_dead, "{r:?}");
            } else {
                incomplete(&r);
                assert!(pids(&r).contains(&300), "{r:?}");
            }
        }
    }

    /// A found process seen signalled is no survivor, though it stays pinned as a parent
    /// when the proof walk then fails.
    #[test]
    fn a_signalled_find_is_no_survivor() {
        let os = Os::new();
        let st = state();
        os.set(L, |p| p.alive = false);
        os.add(400, child(2_000, L));
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if matches!(c, C::Terminate(400)) {
                os.snapshot_error.set(true);
            }
        }));
        let r = os.kill(&[], os.at(300), &st);
        incomplete(&r);
        assert!(!os.live(400, 2_000));
        assert!(!pids(&r).contains(&400), "{r:?}");
        assert_eq!(st.lock().unwrap().held_count(), 1, "kept as a parent");
    }

    /// The opening check's walk is the call's pre-kill walk: step 3a does not walk again.
    #[test]
    fn the_opening_walk_is_the_pre_kill_walk() {
        let os = Os::new();
        os.set(L, |p| p.alive = false);
        os.add(400, child(2_000, L));
        let r = os.kill(&[], os.at(5_000), &state());
        assert!(r.tree_dead, "{r:?}");
        let calls = os.calls();
        let first_kill = calls
            .iter()
            .position(|c| matches!(c, C::TerminateJob | C::Terminate(_)))
            .unwrap();
        let lists = calls[..first_kill]
            .iter()
            .filter(|c| matches!(c, C::JobPids(_)))
            .count();
        assert_eq!(lists, 1, "{calls:?}");
    }

    /// X2c-3/4: an opened process whose creation time cannot be read exits while the
    /// snapshot still lists its live child: no proof, as a member or as an outside candidate.
    #[test]
    fn an_unreadable_parent_gone_with_a_live_child_cannot_prove() {
        for member in [false, true] {
            let os = Os::new();
            os.add(300, child(1_100, L));
            os.set(300, |p| p.in_job = member);
            *os.hook.borrow_mut() = Some(Box::new(|c, os| {
                if matches!(c, C::Times(300)) {
                    os.add(400, child(1_200, 300));
                    os.set(300, |p| {
                        p.times_error = true;
                        p.alive = false;
                    });
                }
            }));
            let r = os.kill(&[], os.at(5_000), &state());
            assert!(
                !r.tree_dead || !os.live(400, 1_200),
                "proved death over a live child (parent in job: {member}): {r:?}"
            );
        }
    }

    /// X2c-3: the same for a member whose membership read fails.
    #[test]
    fn an_opened_unreadable_member_gone_with_a_live_child_cannot_prove() {
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if matches!(c, C::InJob(300)) && !os.procs.borrow().contains_key(&400) {
                os.add(400, child(1_200, 300));
                os.set(300, |p| {
                    p.in_job_error = true;
                    p.alive = false;
                });
            }
        }));
        let r = os.kill(&[], os.at(5_000), &state());
        assert!(os.live(400, 1_200));
        incomplete(&r);
    }

    /// X2c-3/4: a candidate (`cmd` → packaged `pwsh` → sleeper) or a member that exits
    /// before its open while the snapshot still lists its live child: no proof.
    #[test]
    fn a_parent_gone_at_open_with_a_live_child_cannot_prove() {
        // The outside candidate 400 exits before its open; its child 500 lives.
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        os.add(400, child(1_200, 300));
        os.add(500, child(1_300, 400));
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if matches!(c, C::Open(400, _)) {
                os.set(400, |p| p.alive = false);
            }
        }));
        let r = os.kill(&[], os.at(5_000), &state());
        assert!(
            !r.tree_dead || !os.live(500, 1_300),
            "proved death over a live child of a candidate gone at open: {r:?}"
        );
        // The member 300 exits before its open; its outside child 400 lives.
        let os = Os::new();
        os.add(300, child(1_100, L));
        os.set(300, |p| p.in_job = true);
        os.add(400, child(1_200, 300));
        *os.hook.borrow_mut() = Some(Box::new(|c, os| {
            if matches!(c, C::Open(300, Access::Wait)) {
                os.set(300, |p| p.alive = false);
            }
        }));
        let r = os.kill(&[], os.at(5_000), &state());
        assert!(
            !r.tree_dead || !os.live(400, 1_200),
            "proved death over a live child of a member gone at open: {r:?}"
        );
    }
}
