//! Thread names in the CLI (`docs/design/r2-role-tag.md` D4): `@<name>` in place of a thread
//! id for `send`, `ready`, `wait`, `inspect`, and `stop`, resolved from one `GET /api/threads`;
//! and the diagnostic lines of a `name_active` refusal of `spawn` or `resume`.

use std::io::Write;
use std::time::Instant;

use chaldea_core::http::ThreadsResponse;
use chaldea_core::ids::{ThreadId, ThreadName};
use chaldea_core::state::ProcessState;
use chaldea_core::sync::ThreadInfo;
use chaldea_daemon::lifecycle::ExitCode;

use super::inspect::SNAPSHOT_MAX_BODY;
use super::{COMMAND_CUTOFF, Client, End, Req, code_name, ended, say, thread_id, wire};

/// A thread argument of `send`, `ready`, `wait`, `inspect`, or `stop`: a thread id, or
/// `@<name>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ThreadRef {
    Id(ThreadId),
    Name(ThreadName),
}

impl From<ThreadId> for ThreadRef {
    fn from(t: ThreadId) -> Self {
        ThreadRef::Id(t)
    }
}

/// `@` and a valid name is a name; anything else parses as a thread id.
pub(crate) fn thread_ref(s: &str) -> Result<ThreadRef, String> {
    if let Some(n) = s.strip_prefix('@') {
        return n.parse().map(ThreadRef::Name).map_err(|_| {
            format!("`{s}` is not `@` and a thread name ([a-z0-9][a-z0-9_-]{{0,63}})")
        });
    }
    thread_id(s).map(ThreadRef::Id)
}

/// The thread `name` addresses in `list`: its live thread (in `live_named`), else its newest
/// registration (the list is in registration order).
fn pick<'a>(list: &'a ThreadsResponse, name: &ThreadName) -> Option<&'a ThreadInfo> {
    let mut named = list
        .threads
        .iter()
        .filter(|t| t.name.as_ref() == Some(name));
    let newest = named.clone().next_back();
    named
        .find(|t| list.live_named.contains(&t.thread_id))
        .or(newest)
}

impl Client<'_> {
    /// One `GET /api/threads`, read up to 16 MiB; 408 and 503 read again. With
    /// `daemon_required`, no daemon is a failure, else polled until `cutoff`.
    fn thread_list(&self, cutoff: Instant, daemon_required: bool) -> Result<ThreadsResponse, End> {
        let r = self.exchange(
            cutoff,
            &Req::GetUpTo("/api/threads", SNAPSHOT_MAX_BODY),
            daemon_required,
            &mut |r| match r.status {
                408 | 503 => None,
                200 => Some(
                    serde_json::from_slice::<ThreadsResponse>(&r.body)
                        .map_err(|e| End::Fail(format!("the thread list is not readable: {e}"))),
                ),
                s => Some(Err(End::Fail(format!(
                    "the daemon answered the thread list read with {s} {}",
                    code_name(&r)
                )))),
            },
        );
        match r {
            Err(End::TooLarge) => Err(End::Fail(format!(
                "the thread list is larger than the {} MiB `@<name>` reads",
                SNAPSHOT_MAX_BODY / (1024 * 1024)
            ))),
            r => r,
        }
    }

    pub(super) fn resolve(&self, r: ThreadRef, err: &mut dyn Write) -> Result<ThreadId, ExitCode> {
        self.resolve_until(r, self.cutoff(COMMAND_CUTOFF), true, err)
    }

    pub(super) fn resolve_until(
        &self,
        r: ThreadRef,
        cutoff: Instant,
        daemon_required: bool,
        err: &mut dyn Write,
    ) -> Result<ThreadId, ExitCode> {
        self.resolve_listed(r, cutoff, daemon_required, err)
            .map(|(t, _)| t)
    }

    /// [`Client::resolve_until`] with the resolved thread's entry in the list it read
    /// (`None` for a thread id).
    pub(super) fn resolve_listed(
        &self,
        r: ThreadRef,
        cutoff: Instant,
        daemon_required: bool,
        err: &mut dyn Write,
    ) -> Result<(ThreadId, Option<ThreadInfo>), ExitCode> {
        let name = match r {
            ThreadRef::Id(t) => return Ok((t, None)),
            ThreadRef::Name(n) => n,
        };
        let list = self
            .thread_list(cutoff, daemon_required)
            .map_err(|e| ended(e, err))?;
        match pick(&list, &name) {
            Some(t) => {
                let _ = writeln!(err, "@{name}: {}", t.thread_id);
                Ok((t.thread_id, Some(t.clone())))
            }
            None => {
                say(err, &format!("no thread named {name}"));
                Err(ExitCode::Failed)
            }
        }
    }

    /// After a `name_active` refusal: the live thread of the name (`spawn`'s `name`, or the
    /// name of `resume`'s `target`), found with one list read and printed with its process
    /// state, and the `stop --assume-dead` preview for an exit without confirmed death. A
    /// failed read prints nothing more than the refusal's code. Exits 1.
    pub(super) fn name_active(
        &self,
        name: Option<&ThreadName>,
        target: Option<ThreadId>,
        err: &mut dyn Write,
    ) -> ExitCode {
        say(err, "the daemon refused the command: 409 name_active");
        let cutoff = self.cutoff(COMMAND_CUTOFF);
        let Ok(list) = self.thread_list(cutoff, true) else {
            return ExitCode::Failed;
        };
        let name = match (name, target) {
            (Some(n), _) => Some(n.clone()),
            (None, Some(t)) => list
                .threads
                .iter()
                .find(|i| i.thread_id == t)
                .and_then(|i| i.name.clone()),
            (None, None) => None,
        };
        let Some(name) = name else {
            return ExitCode::Failed;
        };
        let Some(blocker) = list.threads.iter().find(|i| {
            i.name.as_ref() == Some(&name)
                && Some(i.thread_id) != target
                && list.live_named.contains(&i.thread_id)
        }) else {
            say(
                err,
                &format!("found at diagnostic time: no live thread named {name}"),
            );
            return ExitCode::Failed;
        };
        let b = blocker.thread_id;
        say(
            err,
            &format!(
                "found at diagnostic time: {b} is the live thread named {name} (process_state {})",
                wire(&blocker.process_state)
            ),
        );
        // A live thread whose process exited has no launch yet or an exit without confirmed
        // death; the summary tells which.
        if blocker.process_state == ProcessState::Exited
            && let Ok(s) = self.summary(cutoff, b)
            && let Some(l) = s.launch
            && l.exit_reason.is_some()
            && !l.death_confirmed
        {
            say(
                err,
                &format!(
                    "its launch {} exited and its end is unconfirmed: `chaldea stop {b} \
                     --assume-dead` shows the evidence and confirms nothing (confirming needs \
                     `--launch <id>`)",
                    l.launch_id
                ),
            );
        }
        ExitCode::Failed
    }
}
