//! `spawn --worktree` (`docs/design/o1-orchestration.md` D5 to D7): the git runs of step 1
//! (the repository and the base commit) and step 3 (`git worktree add`), and the record's
//! jobs. Each git run is a [`TrackedChild`] under the spawn lock, in its own process tree
//! (`host::own_tree`, which also gives `CREATE_NO_WINDOW`), without git's own variables, held
//! in [`WorktreeChildren`], which the shutdown participant's git step kills and reaps. Nothing
//! here removes a file, a registration, or a branch.

use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use chaldea_core::event::{Source, TypedEvent};
use chaldea_core::ids::{Actor, CommandId, IdempotencyKey, Open, StreamId, WorktreeId};
use chaldea_core::payload::{SourceKind, WorktreeChanged, WorktreeState};
use chaldea_pty_runtime::host::ProcessTree;

use crate::store::{JobError, NewEvent, WriteTx};

use super::tracker::TrackedChild;
use super::workspace::GIT_LOCAL_ENV;
use super::{Supervisor, lock};

/// The base's name in the state directory (D6).
pub(crate) const BASE: &str = "wt";
/// Step 1's bound: both `rev-parse` runs.
pub(crate) const WORKTREE_RESOLVE: Duration = Duration::from_secs(10);
/// Step 3's bound: `git worktree add`.
pub(crate) const WORKTREE_ADD: Duration = Duration::from_secs(120);
/// The most of a git run's stdout that is read; more fails the run.
const MAX_STDOUT: u64 = 64 * 1024;
/// The most of a failed git run's stderr that is logged.
const MAX_STDERR: usize = 1024;
/// The poll period of a git child.
const POLL: Duration = Duration::from_millis(10);

#[derive(Debug, Default)]
struct ChildrenState {
    /// Runs between their start and their end.
    running: usize,
    /// Children killed and not yet reaped, with their tokens.
    left: Vec<TrackedChild>,
}

/// The worktree git children: those running and those killed but not yet reaped. Unlike the
/// probe's `GitSlot`, creations may overlap.
#[derive(Debug, Default)]
pub(crate) struct WorktreeChildren(Mutex<ChildrenState>);

impl WorktreeChildren {
    /// Kills and reaps every child left, keeping those not yet reaped.
    pub(crate) fn reap_left(&self) {
        lock(&self.0).left.retain_mut(|c| {
            c.kill();
            c.try_reap().is_none()
        });
    }

    /// No run in progress and no child left.
    pub(crate) fn idle(&self) -> bool {
        let s = lock(&self.0);
        s.running == 0 && s.left.is_empty()
    }

    fn enter(&self) -> Held<'_> {
        lock(&self.0).running += 1;
        Held {
            set: self,
            child: None,
            tree: None,
        }
    }
}

/// One run's child and tree; its drop, on every path including a panic, kills the tree and
/// the child when unreaped, moves the child with its token into `left` when it cannot be
/// reaped at once, and ends the run. Dropping the tree closes a Windows job, which kills
/// what is left in it.
struct Held<'a> {
    set: &'a WorktreeChildren,
    child: Option<TrackedChild>,
    tree: Option<ProcessTree>,
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        let mut s = lock(&self.set.0);
        if let Some(mut c) = self.child.take()
            && !c.reaped()
        {
            if let Some(t) = &self.tree {
                t.kill();
            }
            c.kill();
            if c.try_reap().is_none() {
                s.left.push(c);
            }
        }
        s.running = s.running.saturating_sub(1);
    }
}

/// `git -C <dir> <args…>` without git's own variables, bounded by `deadline` (supervisor
/// clock): its stdout when it exited 0. `Err` says why not, on one line.
fn run_git(
    sup: &Supervisor,
    dir: &Path,
    args: &[&OsStr],
    deadline: Instant,
) -> Result<Vec<u8>, String> {
    let (program, lead) = sup
        .cfg
        .git
        .split_first()
        .ok_or_else(|| "no git program".to_owned())?;
    let out = tempfile::tempfile().map_err(|e| format!("no output file: {e}"))?;
    let errs = tempfile::tempfile().map_err(|e| format!("no output file: {e}"))?;
    let mut cmd = Command::new(program);
    cmd.args(lead)
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(out.try_clone().map_err(|e| e.to_string())?))
        .stderr(Stdio::from(errs.try_clone().map_err(|e| e.to_string())?));
    #[cfg(test)]
    if let Some(env) = &sup.cfg.git_env {
        cmd.env_clear().envs(env.iter().cloned());
    }
    for name in GIT_LOCAL_ENV {
        cmd.env_remove(name);
    }
    chaldea_pty_runtime::host::own_tree(&mut cmd);
    let real_deadline = sup.real(deadline);
    let mut held = sup.worktree_git.enter();
    let child = match TrackedChild::spawn(&mut cmd, &sup.tracker, real_deadline, sup.pauses()) {
        None => return Err("git was not created (spawn lock, admission, or deadline)".to_owned()),
        Some(Err(e)) => return Err(format!("git could not be spawned: {e}")),
        Some(Ok(c)) => c,
    };
    // The command holds the child's handles to the files: drop it, so only the child keeps them.
    drop(cmd);
    let c = held.child.insert(child);
    // On Windows the child waits suspended until it is in its job; a failure leaves it to
    // `Held`, which kills it.
    let tree = match c.adopt_tree() {
        Some(Ok(t)) => held.tree.insert(t),
        _ => return Err("git's process tree could not be adopted".to_owned()),
    };
    let Some(c) = held.child.as_mut() else {
        return Err("git's child is gone".to_owned());
    };
    loop {
        if !sup.tracker.accepting() {
            return Err("the daemon is shutting down".to_owned());
        }
        // The deadline mapped to real time at each reading, as the supervisor's clock reads.
        match chaldea_pty_runtime::host::observed_before(sup.real(deadline), || c.exited(tree)) {
            Some(true) => {
                // Request the tree's kill (a descendant left behind) and reap the child.
                tree.kill();
                let Some(status) = c.try_reap() else {
                    return Err("git could not be reaped".to_owned());
                };
                if !status.success() {
                    return Err(format!("git exited with {status}: {}", head(&errs)));
                }
                return read_all(&out);
            }
            Some(false) => std::thread::sleep(POLL),
            None => return Err("git did not exit by its deadline".to_owned()),
        }
    }
}

/// The file's content from its start, at most [`MAX_STDOUT`] bytes.
fn read_all(f: &File) -> Result<Vec<u8>, String> {
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    if len > MAX_STDOUT {
        return Err("git printed more than expected".to_owned());
    }
    let mut buf = vec![0; usize::try_from(len).map_err(|e| e.to_string())?];
    let mut n = 0;
    while n < buf.len() {
        let at = u64::try_from(n).map_err(|e| e.to_string())?;
        match read_at(f, &mut buf[n..], at) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) => return Err(e.to_string()),
        }
    }
    buf.truncate(n);
    Ok(buf)
}

/// The start of a failed run's stderr, on one line.
fn head(f: &File) -> String {
    let mut buf = vec![0; MAX_STDERR];
    let n = read_at(f, &mut buf, 0).unwrap_or(0);
    crate::lifecycle::diag_line(String::from_utf8_lossy(&buf[..n]).trim())
}

#[cfg(unix)]
fn read_at(f: &File, buf: &mut [u8], at: u64) -> io::Result<usize> {
    std::os::unix::fs::FileExt::read_at(f, buf, at)
}

#[cfg(windows)]
fn read_at(f: &File, buf: &mut [u8], at: u64) -> io::Result<usize> {
    std::os::windows::fs::FileExt::seek_read(f, buf, at)
}

/// Git's output lines: LF-ended (CRLF on Windows), each kept whole, so a path may hold
/// spaces.
fn lines(out: &[u8]) -> Result<Vec<String>, String> {
    let text = std::str::from_utf8(out).map_err(|_| "git printed a path that is not UTF-8")?;
    let text = text.strip_suffix('\n').unwrap_or(text);
    Ok(text
        .split('\n')
        .map(|l| {
            #[cfg(windows)]
            let l = l.strip_suffix('\r').unwrap_or(l);
            l.to_owned()
        })
        .collect())
}

/// Step 1's result.
#[derive(Debug, Clone)]
pub(crate) struct Resolved {
    /// The canonical top level of `cwd`'s working tree.
    pub(crate) repo: String,
    /// The canonical common git directory, the source of the `workspace_id`.
    pub(crate) common_dir: String,
    pub(crate) base_commit: String,
}

/// Step 1: one `rev-parse` for the top level and the common directory, then `base_ref` to a
/// commit (after `--end-of-options`), both within `deadline` (supervisor clock).
pub(crate) fn resolve(
    sup: &Supervisor,
    cwd: &Path,
    base_ref: &str,
    deadline: Instant,
) -> Result<Resolved, String> {
    let out = run_git(
        sup,
        cwd,
        &[
            OsStr::new("rev-parse"),
            OsStr::new("--path-format=absolute"),
            OsStr::new("--show-toplevel"),
            OsStr::new("--git-common-dir"),
        ],
        deadline,
    )?;
    let [top, common] = <[String; 2]>::try_from(lines(&out)?)
        .map_err(|_| "git printed other than two paths".to_owned())?;
    let canonical = |p: &str| -> Result<String, String> {
        std::fs::canonicalize(p)
            .map_err(|e| format!("{p}: {e}"))?
            .into_os_string()
            .into_string()
            .map_err(|_| "a path that is not UTF-8".to_owned())
    };
    // The common directory as the workspace probe canonicalizes it, so both give one id; the
    // top level, which git and the record use, without a verbatim prefix on Windows.
    let repo = plain(&canonical(&top)?);
    let common_dir = canonical(&common)?;
    let rev = OsString::from(format!("{base_ref}^{{commit}}"));
    let out = run_git(
        sup,
        Path::new(&repo),
        &[
            OsStr::new("rev-parse"),
            OsStr::new("--verify"),
            OsStr::new("--end-of-options"),
            &rev,
        ],
        deadline,
    )?;
    let [commit] = <[String; 1]>::try_from(lines(&out)?)
        .map_err(|_| "git printed other than one commit".to_owned())?;
    if commit.len() < 40 || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("git printed no commit id".to_owned());
    }
    Ok(Resolved {
        repo,
        common_dir,
        base_commit: commit,
    })
}

/// Step 3: `git -C <repo> worktree add -b <branch> <path> <base_commit>`, all three values
/// the daemon's own, within `deadline` (supervisor clock).
pub(crate) fn add(sup: &Supervisor, w: &WorktreeChanged, deadline: Instant) -> Result<(), String> {
    run_git(
        sup,
        Path::new(&w.repo),
        &[
            OsStr::new("worktree"),
            OsStr::new("add"),
            OsStr::new("-b"),
            OsStr::new(&w.branch),
            OsStr::new(&w.path),
            OsStr::new(&w.base_commit),
        ],
        deadline,
    )
    .map(|_| ())
}

/// The base directory `<state_dir>/wt`, created on first use (private), never through a
/// link; then `<base>/<id>`, which must not exist yet.
pub(crate) fn place(base: &Path, id: &WorktreeId) -> Result<PathBuf, String> {
    match std::fs::symlink_metadata(base) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Err(format!("{} is not a directory", base.display())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            match chaldea_pty_runtime::host::create_private_dir(base) {
                Ok(()) => {}
                // A concurrent creation made it: check it again.
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    if !std::fs::symlink_metadata(base).is_ok_and(|m| m.is_dir()) {
                        return Err(format!("{} is not a directory", base.display()));
                    }
                }
                Err(e) => return Err(format!("{} cannot be created: {e}", base.display())),
            }
        }
        Err(e) => return Err(format!("{} cannot be inspected: {e}", base.display())),
    }
    let path = base.join(&id.0);
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(path),
        Ok(_) => Err(format!("{} exists", path.display())),
        Err(e) => Err(format!("{} cannot be inspected: {e}", path.display())),
    }
}

/// `path` without the verbatim prefix `std::fs::canonicalize` gives a drive path on Windows
/// (`\\?\C:\…` → `C:\…`), the form git and the PTY's working directory take; unchanged
/// elsewhere.
pub(crate) fn plain(path: &str) -> String {
    let rest = path.strip_prefix(r"\\?\").filter(|r| {
        cfg!(windows) && r.as_bytes().get(1) == Some(&b':') && r.as_bytes()[0].is_ascii_alphabetic()
    });
    rest.unwrap_or(path).to_owned()
}

/// A new 8-hex worktree id.
pub(crate) fn new_id() -> WorktreeId {
    WorktreeId(uuid::Uuid::new_v4().simple().to_string()[..8].to_owned())
}

/// `worktree:<worktree_id>:<name>`, one per record change.
pub(crate) fn worktree_key(w: &WorktreeId, name: &str) -> IdempotencyKey {
    IdempotencyKey(format!("worktree:{}:{name}", w.0))
}

/// A `worktree_changed` on the host stream, of no thread.
pub(crate) fn changed(
    key: IdempotencyKey,
    record: WorktreeChanged,
    kind: SourceKind,
    command: Option<CommandId>,
) -> NewEvent {
    NewEvent {
        stream_id: StreamId::Host,
        idempotency_key: key,
        event: TypedEvent::WorktreeChanged(record),
        thread_id: None,
        launch_id: None,
        command_id: command,
        source: Source {
            kind: Open::Known(kind),
            agent: None,
            cli_version: None,
            transcript: None,
        },
        occurred_at: None,
        annex: None,
        blobs: Vec::new(),
    }
}

/// Step 2's job: `worktree_changed { creating }` of `record`, refused (nothing written) when
/// the id already has a record.
pub(crate) fn creating_in(
    tx: &mut WriteTx<'_>,
    record: &WorktreeChanged,
    cid: CommandId,
) -> Result<bool, JobError> {
    if tx.read().worktree(&record.worktree_id)?.is_some() {
        return Ok(false);
    }
    tx.append(vec![changed(
        worktree_key(&record.worktree_id, "creating"),
        record.clone(),
        SourceKind::Command,
        Some(cid),
    )])?;
    Ok(true)
}

/// D7: the record of `w` set `uncertain`, owner unchanged, only while it is `creating`.
/// Whether it wrote.
pub(crate) fn uncertain_in(
    tx: &mut WriteTx<'_>,
    w: &WorktreeId,
    kind: SourceKind,
    command: Option<CommandId>,
) -> Result<bool, JobError> {
    let Some(row) = tx.read().worktree(w)? else {
        return Ok(false);
    };
    if row.record.state != WorktreeState::Creating {
        return Ok(false);
    }
    let record = WorktreeChanged {
        state: WorktreeState::Uncertain,
        ..row.record
    };
    tx.append(vec![changed(
        worktree_key(w, "uncertain"),
        record,
        kind,
        command,
    )])?;
    Ok(true)
}

/// Step 4's check before the reservation sets it `active`: the record is `creating`, made by
/// `caller`, with no owner.
pub(crate) fn created_by(row: &WorktreeChanged, caller: Actor) -> bool {
    row.state == WorktreeState::Creating
        && row.created_by == caller
        && row.owner_thread_id.is_none()
}

/// The reservation guard shared by spawn and resume (mvp §2.9): the worktree is `active` or
/// `released` in the job's transaction.
pub(crate) fn usable(tx: &WriteTx<'_>, w: &WorktreeId) -> Result<bool, JobError> {
    let state = tx.read().worktree(w)?.map(|row| row.record.state);
    Ok(matches!(
        state,
        Some(WorktreeState::Active | WorktreeState::Released)
    ))
}
