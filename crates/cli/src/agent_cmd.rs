//! `chaldea spawn`, `resume`, `stop`, `close`, and `wait` (docs/design/supervisor.md §2.2,
//! SD16), and `send`, `ready`, `key`, `input resolve`, and `input cancel`
//! (docs/design/supervisor-send.md §2.2): each command is one `POST /api/commands/{name}` with one
//! `command_id`, sent again unchanged on a transport failure, `408`, `503`, or `409 in_progress`
//! until one cutoff; the reads are `GET /api/threads/{thread_id}` under the same rules.
//!
//! `inspect` (C1 D2) sends no command: it reads the thread's snapshot with one
//! `GET /api/events`, its summary only when the snapshot cannot be read, then
//! `GET /api/threads/{thread_id}/screen`.
//!
//! `send`, `wait`, `inspect`, and `stop` take `@<name>` for a thread id
//! (`docs/design/r2-role-tag.md` D4), resolved before the command's first request.
//!
//! `task set` is `task_set` (`docs/design/o1-orchestration.md` D2). Inside a launched agent
//! (D1) every command uses the launch's agent token and URL from its environment, never the
//! state directory or the owner token file.

use std::cell::Cell;
use std::io::{self, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use chaldea_core::adapter::{HostOs, capabilities};
use chaldea_core::command::{
    CloseArgs, CloseResult, InputCancelArgs, InputCommandResult, InputResolveArgs, KeyArgs,
    KeyOutcome, KeyResult, LaunchOutcome, MAX_TASK_SUMMARY_BYTES, ReadyArgs, ReadyResult,
    ResumeArgs, ResumeResult, SendArgs, SendResult, SpawnArgs, SpawnResult, StopArgs, StopOutcome,
    StopResult, TaskSetArgs, TaskSetResult,
};
use chaldea_core::http::{ErrorBody, ErrorCode};
use chaldea_core::ids::{Agent, ApprovalId, CommandId, InputId, LaunchId, ThreadId, ThreadName};
use chaldea_core::input::encode::{Purpose, check};
use chaldea_core::input::key::KeyToken;
use chaldea_core::input::{MAX_PROMPT_BYTES, RejectReason};
use chaldea_core::payload::{ExitReason, InputEncoding};
use chaldea_core::state::{ProcessState, TaskState, TurnState};
use chaldea_core::sync::ThreadSummary;
use chaldea_daemon::lifecycle::{ExitCode, diag};
use serde::Serialize;

use crate::client::{self, Discovery, Response};
use crate::poll::poll_until_with;

pub use names::ThreadRef;
pub(crate) use names::thread_ref;

/// How long a command is sent again before the CLI gives up: the daemon's own deadline (30 s)
/// plus its reply grace, with room for a retry.
const COMMAND_CUTOFF: Duration = Duration::from_secs(60);
/// `spawn --worktree`'s cutoff (`docs/design/o1-orchestration.md` D5): the daemon's git
/// bounds (10 s and 120 s) and [`COMMAND_CUTOFF`].
const WORKTREE_CUTOFF: Duration = Duration::from_secs(10 + 120 + 60);
/// The pause between attempts and between a wait's polls.
const PERIOD: Duration = Duration::from_millis(250);

/// `chaldea wait`'s condition.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum Until {
    /// The process exited.
    Exited,
    /// The process runs and its turn is idle.
    Idle,
    /// The thread has unresolved attention.
    Attention,
    /// The thread has unresolved attention or an open permission card.
    NeedsOwner,
    /// The task is `blocked`, `completed`, `failed`, or `cancelled`, or `needs-owner` holds.
    Task,
}

impl Until {
    fn name(self) -> &'static str {
        match self {
            Until::Exited => "exited",
            Until::Idle => "idle",
            Until::Attention => "attention",
            Until::NeedsOwner => "needs-owner",
            Until::Task => "task",
        }
    }
}

/// The general `death_unconfirmed` line.
const UNCONFIRMED: &str = "The thread's last process could not be confirmed to have ended.";
const UNCONFIRMED_RESTART: &str = "The previous process of this thread could not be confirmed to have ended after the daemon restarted.";
const UNCONFIRMED_STOPPED: &str =
    "The previous process of this thread could not be confirmed to have ended when it stopped.";
/// The tail of the `death_unconfirmed` lines; `<thread>` is the thread's id.
const UNCONFIRMED_TAIL: &str = "To review what was checked, run `chaldea stop <thread> --assume-dead`; once you have made sure its processes ended, confirm with `chaldea stop <thread> --assume-dead --launch <id>`. Its history is kept, and new threads can be started.";
/// The line of a stop whose death was confirmed after its 5 s, counted from the attempt the
/// daemon accepted.
const CONFIRMED_LATE: &str = "The process ended, but its end was not confirmed within 5 s of the stop request the daemon accepted.";
/// The line of an `already_exited` stop not confirmed within its 5 s: the result does not say
/// whether the owner's assertion confirmed it.
const ALREADY_EXITED_LATE: &str = "The process had already ended, but this stop did not confirm its end within 5 s (its end may have been confirmed by the owner's assertion).";

/// A 401 to a launch's agent token.
const AGENT_TOKEN_INVALID: &str = "the daemon refused CHALDEA_AGENT_TOKEN: the agent token is no longer valid (its launch ended, its thread was closed, or the daemon restarted)";

/// Why a read bound to one run ended when discovery could not re-check that run.
pub(crate) const UNVERIFIED: &str = "the daemon could not be found serving again after the read";

/// Where the daemon is, as one attempt sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Found {
    /// Serving: its port and its run's `instance`.
    Port(u16, String),
    /// Starting, stopping, or not known yet: try again.
    NotYet,
    /// No daemon holds the lock.
    NotRunning,
}

/// Discovery under the liveness rule, as an attempt uses it.
fn found(d: Discovery) -> Result<Found, String> {
    match d {
        Discovery::Serving(r) => r
            .port
            .map(|p| Found::Port(p, r.instance))
            .ok_or_else(|| "the daemon's record names no port".to_owned()),
        Discovery::NotRunning => Ok(Found::NotRunning),
        Discovery::Unknown | Discovery::Starting(_) | Discovery::Stopping(_) => Ok(Found::NotYet),
    }
}

/// The daemon as the commands reach it: discovery, the owner token (or a launch's agent
/// token), and the clock.
pub(crate) struct Client<'a> {
    pub discover: &'a dyn Fn() -> Result<Found, String>,
    pub token: String,
    /// `token` is a launch's agent token: a 401 says it is no longer valid.
    pub agent: bool,
    pub now: &'a dyn Fn() -> Instant,
    pub period: Duration,
    /// An error a test injects in place of the request to this path, at the request's
    /// boundary (unit tests only).
    #[cfg(test)]
    pub fault: &'a dyn Fn(&str) -> Option<io::ErrorKind>,
}

/// Why an exchange ended without a response to adopt.
#[derive(Debug)]
pub(crate) enum End {
    /// The cutoff passed, or a request ended `TimedOut` at it.
    Timeout,
    /// The message to print.
    Fail(String),
    /// A response body over the client's limit (`client::is_body_too_large`).
    TooLarge,
    /// A request bound to one daemon run found another run serving.
    Restarted,
    /// A response read from the bound run, after which discovery found no daemon running.
    Stopped,
    /// A response read from the bound run, after which discovery could not tell whether it
    /// still serves (starting, stopping, or a record not readable yet).
    Unverified,
}

/// Why a command ended without its result.
#[derive(Debug)]
enum CommandEnd {
    Ended(End),
    /// The refusal's status and code.
    Refused(u16, Option<ErrorCode>),
}

impl From<End> for CommandEnd {
    fn from(e: End) -> Self {
        CommandEnd::Ended(e)
    }
}

/// A request to send, the same bytes on every attempt.
enum Req<'a> {
    Get(&'a str),
    /// A `GET` whose response body may be up to this many bytes.
    GetUpTo(&'a str, usize),
    Post(&'a str, &'a [u8]),
}

impl Client<'_> {
    /// Sends `req` until `decide` takes a response, the cutoff, or a failure; `decide`
    /// returns `None` to send it again. With `daemon_required`, no daemon is a failure, else
    /// polled. A response read at or after the cutoff is not adopted.
    fn exchange<T>(
        &self,
        cutoff: Instant,
        req: &Req<'_>,
        daemon_required: bool,
        decide: &mut dyn FnMut(Response) -> Option<Result<T, End>>,
    ) -> Result<T, End> {
        self.exchange_in(cutoff, req, daemon_required, None, decide)
    }

    /// [`Client::exchange`] bound to the daemon run `run` when given: every attempt, a retry
    /// included, is sent only to that run, and a response is adopted only when discovery still
    /// names that run after it was read; another run serving ends the exchange `Restarted`,
    /// and none serving after a response ends it `Stopped`.
    fn exchange_in<T>(
        &self,
        cutoff: Instant,
        req: &Req<'_>,
        daemon_required: bool,
        run: Option<&str>,
        decide: &mut dyn FnMut(Response) -> Option<Result<T, End>>,
    ) -> Result<T, End> {
        self.exchange_noting(cutoff, req, daemon_required, run, &|_| {}, decide)
    }

    /// [`Client::exchange_in`] that shows `note` each transport failure it sends the request
    /// again after.
    fn exchange_noting<T>(
        &self,
        cutoff: Instant,
        req: &Req<'_>,
        daemon_required: bool,
        run: Option<&str>,
        note: &dyn Fn(&io::Error),
        decide: &mut dyn FnMut(Response) -> Option<Result<T, End>>,
    ) -> Result<T, End> {
        let same_run = |found: &Result<Found, String>| match (run, found) {
            (None, _) => true,
            (Some(r), Ok(Found::Port(_, i))) => i == r,
            (Some(_), _) => false,
        };
        let seen = poll_until_with(&Cell::new(cutoff), self.period, self.now, || {
            let found = (self.discover)();
            if run.is_some() && matches!(found, Ok(Found::Port(..))) && !same_run(&found) {
                return Some(Err(End::Restarted));
            }
            let port = match found {
                Ok(Found::Port(p, _)) => p,
                Ok(Found::NotRunning) if daemon_required => {
                    return Some(Err(End::Fail(
                        "daemon not running; run `chaldea daemon start`".to_owned(),
                    )));
                }
                Ok(Found::NotRunning | Found::NotYet) => return None,
                Err(m) => return Some(Err(End::Fail(m))),
            };
            let token = Some(self.token.as_str());
            let send = || match req {
                Req::Get(path) => client::request(port, "GET", path, token, cutoff),
                Req::GetUpTo(path, max) => {
                    client::request_up_to(port, "GET", path, token, cutoff, *max)
                }
                Req::Post(path, body) => client::post_json(port, path, token, body, cutoff),
            };
            #[cfg(test)]
            let send = || {
                let (Req::Get(path) | Req::GetUpTo(path, _) | Req::Post(path, _)) = req;
                (self.fault)(path).map_or_else(send, |kind| Err(io::Error::from(kind)))
            };
            let r = send();
            match r {
                Err(e) if e.kind() == io::ErrorKind::TimedOut => Some(Err(End::Timeout)),
                Err(e) if client::is_body_too_large(&e) => Some(Err(End::TooLarge)),
                Err(e) if transient(e.kind()) => {
                    note(&e);
                    None
                }
                Err(e) => Some(Err(End::Fail(format!("the request failed: {e}")))),
                Ok(r) if self.agent && r.status == 401 => {
                    Some(Err(End::Fail(AGENT_TOKEN_INVALID.to_owned())))
                }
                Ok(r) => {
                    let decided = decide(r);
                    if run.is_some() && matches!(decided, Some(Ok(_))) {
                        match (self.discover)() {
                            Ok(Found::NotRunning) => return Some(Err(End::Stopped)),
                            Ok(Found::NotYet) => return Some(Err(End::Unverified)),
                            Err(m) => return Some(Err(End::Fail(m))),
                            found if !same_run(&found) => return Some(Err(End::Restarted)),
                            Ok(Found::Port(..)) => {}
                        }
                    }
                    decided
                }
            }
        });
        seen.unwrap_or(Err(End::Timeout))
    }

    /// `GET /api/threads/{t}` until `cond` holds of a summary or `decide` ends the read,
    /// under SD16's rules.
    fn summary_until(
        &self,
        cutoff: Instant,
        t: ThreadId,
        daemon_required: bool,
        run: Option<&str>,
        cond: &dyn Fn(&ThreadSummary) -> Option<Result<(), End>>,
    ) -> Result<ThreadSummary, End> {
        let path = format!("/api/threads/{t}");
        self.exchange_in(
            cutoff,
            &Req::Get(&path),
            daemon_required,
            run,
            &mut |r| match r.status {
                408 | 503 => None,
                200 => match serde_json::from_slice::<ThreadSummary>(&r.body) {
                    Ok(s) => cond(&s).map(|c| c.map(|()| s)),
                    Err(e) => Some(Err(End::Fail(format!(
                        "the thread summary is not readable: {e}"
                    )))),
                },
                404 => Some(Err(End::Fail("no such thread or not readable".to_owned()))),
                s => Some(Err(End::Fail(format!(
                    "the daemon answered the read with {s} {}",
                    code_name(&r)
                )))),
            },
        )
    }

    /// One summary.
    fn summary(&self, cutoff: Instant, t: ThreadId) -> Result<ThreadSummary, End> {
        self.summary_until(cutoff, t, true, None, &|_| Some(Ok(())))
    }

    /// One command: its decoded result, or why it ended without one.
    fn command<A: Serialize, T: serde::de::DeserializeOwned>(
        &self,
        cutoff: Instant,
        name: &str,
        args: &A,
    ) -> Result<T, CommandEnd> {
        self.command_as(cutoff, CommandId(uuid::Uuid::new_v4()), name, args)
    }

    /// [`Client::command`] with the given `command_id`, sent again with it on every attempt.
    fn command_as<A: Serialize, T: serde::de::DeserializeOwned>(
        &self,
        cutoff: Instant,
        id: CommandId,
        name: &str,
        args: &A,
    ) -> Result<T, CommandEnd> {
        let body = serde_json::to_vec(&serde_json::json!({
            "command_id": id,
            "args": args,
        }))
        .map_err(|e| End::Fail(format!("the command could not be encoded: {e}")))?;
        let path = format!("/api/commands/{name}");
        let r = self.exchange(cutoff, &Req::Post(&path, &body), true, &mut |r| {
            let again = matches!(r.status, 408 | 503)
                || (r.status == 409 && code(&r) == Some(ErrorCode::InProgress));
            match r.status {
                _ if again => None,
                200 => Some(Ok(Ok(r))),
                s => Some(Ok(Err((s, code(&r))))),
            }
        })?;
        match r {
            Ok(r) => Ok(decode(&r)?),
            Err((s, c)) => Err(CommandEnd::Refused(s, c)),
        }
    }
}

/// A connection refused, reset, or closed before the response was complete, the request's
/// write included (`BrokenPipe`).
fn transient(kind: io::ErrorKind) -> bool {
    matches!(
        kind,
        io::ErrorKind::ConnectionRefused
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::BrokenPipe
            | io::ErrorKind::UnexpectedEof
    )
}

fn code(r: &Response) -> Option<ErrorCode> {
    serde_json::from_slice::<ErrorBody>(&r.body)
        .ok()
        .map(|b| b.code)
}

/// A wire value's text: a string as itself, any other value as JSON.
fn wire<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_owned))
        .unwrap_or_default()
}

fn code_name(r: &Response) -> String {
    code(r)
        .and_then(|c| serde_json::to_value(c).ok())
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "(an unreadable error)".to_owned())
}

fn ended(e: End, err: &mut dyn Write) -> ExitCode {
    match e {
        End::Timeout => {
            say(err, "the daemon did not answer in time");
            ExitCode::Timeout
        }
        End::Fail(m) => {
            say(err, &m);
            ExitCode::Failed
        }
        End::TooLarge => {
            say(err, "the daemon's response is larger than the client reads");
            ExitCode::Failed
        }
        End::Restarted => {
            say(err, "the daemon restarted during the read");
            ExitCode::Failed
        }
        End::Stopped => {
            say(err, "the daemon stopped during the read");
            ExitCode::Failed
        }
        End::Unverified => {
            say(err, UNVERIFIED);
            ExitCode::Failed
        }
    }
}

fn say(err: &mut dyn Write, msg: &str) {
    let _ = writeln!(err, "chaldea: {}", diag(msg));
}

fn print<T: Serialize>(out: &mut dyn Write, v: &T) {
    if let Ok(s) = serde_json::to_string(v) {
        let _ = writeln!(out, "{s}");
    }
}

fn decode<T: serde::de::DeserializeOwned>(r: &Response) -> Result<T, End> {
    serde_json::from_slice(&r.body)
        .map_err(|e| End::Fail(format!("the daemon's result is not readable: {e}")))
}

/// A command's end without its result; `death_unconfirmed` is the caller's.
fn not_done(e: CommandEnd, err: &mut dyn Write) -> ExitCode {
    match e {
        CommandEnd::Ended(e) => ended(e, err),
        CommandEnd::Refused(s, c) => refused(s, c, err),
    }
}

/// `card_open`'s message: a permission card of launch `l` is open, or the named cards
/// are not exactly the open ones.
fn card_open_steps(t: ThreadId, l: LaunchId) -> String {
    format!(
        "a permission card of launch {l} is open, or the open cards are not the ones named; \
         nothing was done. A queued input can be written as soon as the cards close, so go on \
         only while the terminal shows no dialog and an empty composer in normal edit mode. \
         List the open cards with `chaldea inspect {t} --json` and keep those whose \
         `launch_id` is {l}; run `chaldea ready {t} --launch {l} --dismiss-card <card> \
         [--dismiss-card <card>]...` naming every one, or `chaldea ready {t} --launch {l}` \
         when none is open"
    )
}

/// A refusal's message and exit code; `death_unconfirmed` is the caller's.
fn refused(status: u16, c: Option<ErrorCode>, err: &mut dyn Write) -> ExitCode {
    let name = c
        .and_then(|c| serde_json::to_value(c).ok())
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "(an unreadable error)".to_owned());
    let msg = match c {
        Some(ErrorCode::LaunchChanged) => {
            "the thread's current launch changed; nothing was sent again".to_owned()
        }
        Some(ErrorCode::NotFound) => "no such thread or not readable".to_owned(),
        _ => format!("the daemon refused the command: {status} {name}"),
    };
    say(err, &msg);
    ExitCode::Failed
}

/// The `death_unconfirmed` lines (§2.2): the reason's line only when `summary` shows the
/// `pinned` launch exited with death unconfirmed, the general line otherwise.
fn unconfirmed(
    t: ThreadId,
    pinned: Option<LaunchId>,
    summary: Option<&ThreadSummary>,
    err: &mut dyn Write,
) -> ExitCode {
    let launch = summary.and_then(|s| s.launch.as_ref());
    let line = match (pinned, launch) {
        (Some(p), Some(l)) if l.launch_id == p && !l.death_confirmed => match l.exit_reason {
            Some(ExitReason::DaemonRestart | ExitReason::UnknownAfterCrash) => UNCONFIRMED_RESTART,
            Some(ExitReason::Stopped | ExitReason::Exit | ExitReason::SpawnFailed) => {
                UNCONFIRMED_STOPPED
            }
            None => UNCONFIRMED,
        },
        _ => UNCONFIRMED,
    };
    say(err, line);
    say(err, &UNCONFIRMED_TAIL.replace("<thread>", &t.to_string()));
    ExitCode::Failed
}

/// How a stop's result ends the command (§2.2, SD20; `docs/design/supervisor-recovery.md`
/// §2.5 for `asserted` and an `already_exited` not confirmed in time).
fn stop_exit(t: ThreadId, r: &StopResult, err: &mut dyn Write) -> ExitCode {
    if r.outcome == StopOutcome::Asserted {
        say(
            err,
            &format!("The owner confirmed that launch {} has ended.", r.launch_id),
        );
        ExitCode::Ok
    } else if r.confirmed_within_deadline {
        ExitCode::Ok
    } else if r.death_confirmed {
        let line = if r.outcome == StopOutcome::AlreadyExited {
            ALREADY_EXITED_LATE
        } else {
            CONFIRMED_LATE
        };
        say(err, line);
        ExitCode::Timeout
    } else {
        unconfirmed(t, None, None, err)
    }
}

/// Why Claude's `lossy_text` refuses a prompt (C1 D16).
const CLAUDE_COMMAND: &str = "Claude runs a prompt that starts with `!` as a shell command and \
one that starts with `/` (after leading white space) as a slash command, so it is not sent; \
type it through attach";

/// The D16 explanation where the thread's agent is not known (`send`, `resume`): named for a
/// Claude thread, printed when the shared check refuses `text` for Claude as `lossy_text`, so
/// an earlier rule (a control character) takes precedence as it does at `spawn --prompt`.
fn claude_command_hint(text: &str, err: &mut dyn Write) {
    if check(
        Agent::Claude,
        InputEncoding::BracketedPaste,
        Purpose::Send,
        text,
    )
    .is_err_and(|r| r.reason == RejectReason::LossyText)
    {
        say(err, &format!("for a Claude thread: {CLAUDE_COMMAND}"));
    }
}

fn host_os() -> Option<HostOs> {
    HostOs::from_os_str(std::env::consts::OS)
}

/// The prompt checks the daemon makes first, so their reason can be printed. A resumed
/// thread's agent, and an agent `os` has no adapter row for, are the daemon's to check.
fn admit_prompt(
    agent: Option<Agent>,
    os: Option<HostOs>,
    prompt: Option<&str>,
    err: &mut dyn Write,
) -> bool {
    let Some(text) = prompt else {
        return true;
    };
    let row = agent.and_then(|a| capabilities(a, os?));
    if agent.is_some() && row.is_none() {
        return true;
    }
    if text.len() > MAX_PROMPT_BYTES {
        say(
            err,
            &format!("the prompt is longer than {MAX_PROMPT_BYTES} bytes"),
        );
        return false;
    }
    let Some(row) = row else {
        return true;
    };
    let a = row.agent();
    if let Err(r) = check(a, row.first_prompt(), Purpose::Send, text) {
        let reason = serde_json::to_value(r.reason)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default();
        let at = r.at.map(|a| format!(" at byte {a}")).unwrap_or_default();
        say(err, &format!("the prompt is refused: {reason}{at}"));
        if a == Agent::Claude && r.reason == RejectReason::LossyText {
            say(err, CLAUDE_COMMAND);
        }
        return false;
    }
    true
}

fn launch_outcome(o: LaunchOutcome, err: &mut dyn Write) -> ExitCode {
    match o {
        LaunchOutcome::Started => ExitCode::Ok,
        LaunchOutcome::SpawnFailed => {
            say(err, "the agent's program could not be started");
            ExitCode::Failed
        }
    }
}

impl Client<'_> {
    fn cutoff(&self, d: Duration) -> Instant {
        (self.now)() + d
    }

    /// `chaldea spawn`, as command `id` when given, else as a new one.
    pub(crate) fn spawn(
        &self,
        args: &SpawnArgs,
        id: Option<CommandId>,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        if !admit_prompt(Some(args.agent), host_os(), args.prompt.as_deref(), err) {
            return ExitCode::Usage;
        }
        let worktree = args.worktree.is_some();
        let cutoff = self.cutoff(if worktree {
            WORKTREE_CUTOFF
        } else {
            COMMAND_CUTOFF
        });
        let id = id.unwrap_or_else(|| CommandId(uuid::Uuid::new_v4()));
        match self.command_as::<_, SpawnResult>(cutoff, id, "spawn", args) {
            Ok(v) => {
                print(out, &v);
                launch_outcome(v.outcome, err)
            }
            Err(CommandEnd::Refused(_, Some(ErrorCode::NameActive))) => {
                self.name_active(args.name.as_ref(), None, err)
            }
            Err(CommandEnd::Ended(End::Timeout)) if worktree => {
                say(
                    err,
                    &format!(
                        "spawn {id} did not finish in time; its outcome is unknown: a thread or a \
                         worktree may exist. Look for them in `GET /api/threads` and \
                         `GET /api/worktrees`"
                    ),
                );
                ExitCode::Timeout
            }
            Err(e) => not_done(e, err),
        }
    }

    /// The launch a command pins as `expected_launch_id` (or `key`'s `launch_id`): `given`
    /// (`--launch`), else the current launch, read once before the command.
    fn pinned(
        &self,
        cutoff: Instant,
        t: ThreadId,
        given: Option<LaunchId>,
    ) -> Result<LaunchId, End> {
        if let Some(l) = given {
            return Ok(l);
        }
        let s = self.summary(cutoff, t)?;
        s.launch
            .map(|l| l.launch_id)
            .ok_or_else(|| End::Fail("the thread has no launch".to_owned()))
    }

    /// A `death_unconfirmed` refusal of `resume` or `close`: the summary read once more
    /// within the same cutoff decides the line.
    fn pinned_unconfirmed(
        &self,
        cutoff: Instant,
        t: ThreadId,
        pinned: LaunchId,
        err: &mut dyn Write,
    ) -> ExitCode {
        let s = self.summary(cutoff, t).ok();
        unconfirmed(t, Some(pinned), s.as_ref(), err)
    }

    pub(crate) fn resume(
        &self,
        t: ThreadId,
        prompt: Option<String>,
        launch: Option<LaunchId>,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        if !admit_prompt(None, host_os(), prompt.as_deref(), err) {
            return ExitCode::Usage;
        }
        let cutoff = self.cutoff(COMMAND_CUTOFF);
        let l = match self.pinned(cutoff, t, launch) {
            Ok(l) => l,
            Err(e) => return ended(e, err),
        };
        let args = ResumeArgs {
            thread_id: t,
            expected_launch_id: l,
            prompt,
        };
        match self.command::<_, ResumeResult>(cutoff, "resume", &args) {
            Ok(v) => {
                print(out, &v);
                launch_outcome(v.outcome, err)
            }
            Err(CommandEnd::Refused(_, Some(ErrorCode::DeathUnconfirmed))) => {
                self.pinned_unconfirmed(cutoff, t, l, err)
            }
            Err(CommandEnd::Refused(_, Some(ErrorCode::NameActive))) => {
                self.name_active(None, Some(t), err)
            }
            Err(e @ CommandEnd::Refused(_, Some(ErrorCode::PromptRejected))) => {
                let code = not_done(e, err);
                if let Some(p) = args.prompt.as_deref() {
                    claude_command_hint(p, err);
                }
                code
            }
            Err(e) => not_done(e, err),
        }
    }

    /// `chaldea stop`, of launch `launch` only when given; with `assume_dead`, the owner's
    /// assertion for launch `launch` (`docs/design/supervisor-recovery.md` §2.5).
    pub(crate) fn stop(
        &self,
        t: ThreadId,
        launch: Option<LaunchId>,
        assume_dead: bool,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        let cutoff = self.cutoff(COMMAND_CUTOFF);
        let args = StopArgs {
            thread_id: t,
            expected_launch_id: launch,
            assume_dead,
        };
        match self.command::<_, StopResult>(cutoff, "stop", &args) {
            Ok(v) => {
                print(out, &v);
                stop_exit(t, &v, err)
            }
            Err(CommandEnd::Refused(_, Some(ErrorCode::DeathUnconfirmed))) => {
                unconfirmed(t, None, None, err)
            }
            Err(e) => not_done(e, err),
        }
    }

    pub(crate) fn close(
        &self,
        t: ThreadId,
        stop: bool,
        launch: Option<LaunchId>,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        let cutoff = self.cutoff(COMMAND_CUTOFF);
        let l = match self.pinned(cutoff, t, launch) {
            Ok(l) => l,
            Err(e) => return ended(e, err),
        };
        let args = CloseArgs {
            thread_id: t,
            expected_launch_id: l,
            stop,
        };
        match self.command::<_, CloseResult>(cutoff, "close", &args) {
            Ok(v) => {
                print(out, &v);
                v.stop
                    .as_ref()
                    .map_or(ExitCode::Ok, |s| stop_exit(t, s, err))
            }
            Err(CommandEnd::Refused(_, Some(ErrorCode::DeathUnconfirmed))) => {
                self.pinned_unconfirmed(cutoff, t, l, err)
            }
            Err(e) => not_done(e, err),
        }
    }

    /// `chaldea send`, as command `id` when given, else as a new one: the input and its state;
    /// a rejected text exits 1 with its reason.
    pub(crate) fn send(
        &self,
        t: ThreadId,
        text: String,
        id: Option<CommandId>,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        if text.len() > MAX_PROMPT_BYTES {
            say(
                err,
                &format!("the prompt is longer than {MAX_PROMPT_BYTES} bytes"),
            );
            return ExitCode::Failed;
        }
        let cutoff = self.cutoff(COMMAND_CUTOFF);
        let args = SendArgs {
            thread_id: t,
            text,
            origin: None,
        };
        let id = id.unwrap_or_else(|| CommandId(uuid::Uuid::new_v4()));
        match self.command_as::<_, SendResult>(cutoff, id, "send", &args) {
            Ok(v) => {
                print(out, &v);
                if let Some(r) = v.reject_reason {
                    let reason = serde_json::to_value(r)
                        .ok()
                        .and_then(|v| v.as_str().map(str::to_owned))
                        .unwrap_or_default();
                    say(err, &format!("the prompt is refused: {reason}"));
                    if r == RejectReason::LossyText {
                        claude_command_hint(&args.text, err);
                    }
                    return ExitCode::Failed;
                }
                ExitCode::Ok
            }
            Err(e) => not_done(e, err),
        }
    }

    /// `chaldea ready`, pinned to `launch` when given, else to the current launch; with
    /// `dismiss` (which the parser allows only with `launch`), the cards it closes.
    pub(crate) fn ready(
        &self,
        t: ThreadId,
        launch: Option<LaunchId>,
        dismiss: Vec<ApprovalId>,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        let cutoff = self.cutoff(COMMAND_CUTOFF);
        let l = match self.pinned(cutoff, t, launch) {
            Ok(l) => l,
            Err(e) => return ended(e, err),
        };
        let args = ReadyArgs {
            thread_id: t,
            expected_launch_id: Some(l),
            dismiss_approval_ids: (!dismiss.is_empty()).then_some(dismiss),
        };
        match self.command::<_, ReadyResult>(cutoff, "ready", &args) {
            Ok(v) => {
                print(out, &v);
                ExitCode::Ok
            }
            Err(CommandEnd::Refused(_, Some(ErrorCode::CardOpen))) => {
                say(err, &card_open_steps(t, l));
                ExitCode::Failed
            }
            Err(e) => not_done(e, err),
        }
    }

    /// `chaldea key`, to `launch` when given, else to the current launch: 0 once every byte
    /// was written; 1 for `incomplete` or `pending`, whose bytes may or may not have reached
    /// the CLI.
    pub(crate) fn key(
        &self,
        t: ThreadId,
        keys: Vec<KeyToken>,
        approval: Option<ApprovalId>,
        launch: Option<LaunchId>,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        let cutoff = self.cutoff(COMMAND_CUTOFF);
        let l = match self.pinned(cutoff, t, launch) {
            Ok(l) => l,
            Err(e) => return ended(e, err),
        };
        let args = KeyArgs {
            thread_id: t,
            launch_id: l,
            keys,
            approval_id: approval,
        };
        match self.command::<_, KeyResult>(cutoff, "key", &args) {
            Ok(v) => {
                print(out, &v);
                match v.outcome {
                    KeyOutcome::Written => ExitCode::Ok,
                    KeyOutcome::Incomplete => {
                        say(err, "only part of the keys was written");
                        ExitCode::Failed
                    }
                    KeyOutcome::Pending => {
                        say(err, "the keys were not confirmed written in time");
                        ExitCode::Failed
                    }
                }
            }
            Err(e) => not_done(e, err),
        }
    }

    /// `chaldea input resolve` and `chaldea input cancel`.
    pub(crate) fn input(
        &self,
        name: &str,
        args: &impl Serialize,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        let cutoff = self.cutoff(COMMAND_CUTOFF);
        match self.command::<_, InputCommandResult>(cutoff, name, args) {
            Ok(v) => {
                print(out, &v);
                ExitCode::Ok
            }
            Err(e) => not_done(e, err),
        }
    }

    /// `chaldea task set` (o1 D2).
    pub(crate) fn task_set(
        &self,
        args: &TaskSetArgs,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        if args
            .summary
            .as_ref()
            .is_some_and(|s| s.len() > MAX_TASK_SUMMARY_BYTES)
        {
            say(
                err,
                &format!(
                    "the summary is longer than {MAX_TASK_SUMMARY_BYTES} bytes; leave longer detail in the working tree"
                ),
            );
            return ExitCode::Usage;
        }
        let cutoff = self.cutoff(COMMAND_CUTOFF);
        match self.command::<_, TaskSetResult>(cutoff, "task_set", args) {
            Ok(v) => {
                print(out, &v);
                ExitCode::Ok
            }
            Err(e) => not_done(e, err),
        }
    }

    /// `chaldea wait` (SD16, `docs/design/wait-turn.md`): polls the summary until `until`
    /// holds, or with `input` until that input's turn ended (W1), or with `input` and
    /// `Until::Task` until a task report made after that input (`docs/design/r2-role-tag.md`
    /// D5), against one cutoff.
    pub(crate) fn wait(
        &self,
        t: impl Into<ThreadRef>,
        until: Until,
        input: Option<InputId>,
        timeout: Duration,
        out: &mut dyn Write,
        err: &mut dyn Write,
    ) -> ExitCode {
        // Checked again here, where the cutoff is built: the parse checked an earlier now.
        let Some(at) = (self.now)().checked_add(timeout) else {
            say(err, "the timeout is too long");
            return ExitCode::Usage;
        };
        let t = match self.resolve_until(t.into(), at, false, err) {
            Ok(t) => t,
            Err(code) => return code,
        };
        let cond = |s: &ThreadSummary| {
            let exited = s.process_state == ProcessState::Exited;
            let needs_owner = needs_owner(s);
            let holds = match until {
                Until::Exited => exited,
                Until::Idle => {
                    s.process_state == ProcessState::Running && s.turn_state == TurnState::Idle
                }
                Until::Attention => s.attention_count > 0,
                Until::NeedsOwner => needs_owner,
                Until::Task => task_outcome(s.task_state) || needs_owner,
            };
            if holds {
                Some(Ok(()))
            } else if exited {
                Some(Err(End::Fail("the launch exited".to_owned())))
            } else {
                None
            }
        };
        // W3: whether any read was usable, so a timeout can say the condition was not reached.
        let used = Cell::new(false);
        let seen = Cell::new(None);
        let r = loop {
            let r = match input {
                Some(id) if until != Until::Task => self.input_turn(at, t, id, &seen),
                _ => self.summary_until(at, t, false, None, &|s| {
                    used.set(true);
                    cond(s)
                }),
            };
            // D4: a task-state match counts once its report is read from the snapshot that
            // decides it; a snapshot whose state no longer matches polls on.
            match r {
                Ok(s) if until == Until::Task && task_outcome(s.task_state) => {
                    match self.task_report(t, input) {
                        task_report::Report::Matched(s, summary) => {
                            print(
                                out,
                                &TaskWait {
                                    summary: &s,
                                    task_summary: summary.as_deref(),
                                },
                            );
                            return ExitCode::Ok;
                        }
                        task_report::Report::NeedsOwner(s) => break Ok(s),
                        task_report::Report::NoLonger => {}
                        task_report::Report::Stale(s) if needs_owner(&s) => break Ok(s),
                        task_report::Report::Stale(s) => {
                            if s.process_state == ProcessState::Exited {
                                break Err(End::Fail("the launch exited".to_owned()));
                            }
                            let left = at.saturating_duration_since((self.now)());
                            std::thread::sleep(self.period.min(left));
                        }
                        task_report::Report::InputNotFound(id) => {
                            say(err, &format!("input {id} not found on this thread"));
                            return ExitCode::Failed;
                        }
                        task_report::Report::Unavailable(why) => {
                            say(err, &format!("state observed, report unavailable: {why}"));
                            return ExitCode::Failed;
                        }
                    }
                }
                r => break r,
            }
        };
        match r {
            Ok(s) => {
                print(out, &s);
                ExitCode::Ok
            }
            Err(End::Timeout) if used.get() || seen.get().is_some() => {
                let condition = match (input, seen.get()) {
                    (Some(id), _) if until == Until::Task => {
                        format!("a task report after input {id}")
                    }
                    (Some(id), Some(s)) => {
                        format!("the end of input {id}'s turn (input {})", s.describe())
                    }
                    _ => until.name().to_owned(),
                };
                say(
                    err,
                    &format!(
                        "the wait's condition ({condition}) was not reached within {}",
                        show_duration(timeout)
                    ),
                );
                ExitCode::Timeout
            }
            Err(e) => ended(e, err),
        }
    }
}

/// `needs-owner` (W2): attention, or an open card.
fn needs_owner(s: &ThreadSummary) -> bool {
    s.attention_count > 0 || s.turn_state == TurnState::AwaitingApproval
}

/// A task state `wait --until task` matches (D4).
fn task_outcome(s: TaskState) -> bool {
    matches!(
        s,
        TaskState::Blocked | TaskState::Completed | TaskState::Failed | TaskState::Cancelled
    )
}

/// `wait --until task`'s output on a task-state match: the summary and the report.
#[derive(Serialize)]
struct TaskWait<'a> {
    #[serde(flatten)]
    summary: &'a ThreadSummary,
    task_summary: Option<&'a str>,
}

/// `d` as `--timeout` takes it: in the largest whole unit of `h`, `m`, `s`, or `ms`.
fn show_duration(d: Duration) -> String {
    let ms = d.as_millis();
    match ms {
        _ if ms.is_multiple_of(3_600_000) => format!("{}h", ms / 3_600_000),
        _ if ms.is_multiple_of(60_000) => format!("{}m", ms / 60_000),
        _ if ms.is_multiple_of(1000) => format!("{}s", ms / 1000),
        _ => format!("{ms}ms"),
    }
}

/// Parses `--timeout`: a whole number with `ms`, `s`, `m`, or `h` (seconds when bare), no
/// longer than an `Instant` can reach from now.
///
/// # Errors
///
/// The message clap prints.
pub(crate) fn duration(s: &str) -> Result<Duration, String> {
    let split = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    let (n, unit) = s.split_at(split);
    let n: u64 = n
        .parse()
        .map_err(|_| format!("`{s}` is not a duration such as 30s, 10m, or 500ms"))?;
    let d = match unit {
        "ms" => Duration::from_millis(n),
        "" | "s" => Duration::from_secs(n),
        "m" => Duration::from_secs(n.saturating_mul(60)),
        "h" => Duration::from_secs(n.saturating_mul(3600)),
        _ => return Err(format!("`{s}` has an unknown unit (ms, s, m, or h)")),
    };
    if d.is_zero() {
        return Err("the timeout must be above zero".to_owned());
    }
    // The wait's cutoff is an `Instant` this far ahead, which must exist.
    if Instant::now().checked_add(d).is_none() {
        return Err(format!("`{s}` is too long a timeout"));
    }
    Ok(d)
}

/// Parses a thread id.
///
/// # Errors
///
/// The message clap prints.
/// A key name (`enter`, `ctrl_c`, ...) or one printable character.
pub(crate) fn key_token(s: &str) -> Result<KeyToken, String> {
    if let Ok(k) = serde_json::from_value::<KeyToken>(serde_json::Value::String(s.to_owned())) {
        return Ok(k);
    }
    let mut cs = s.chars();
    match (cs.next(), cs.next()) {
        (Some(c), None) if (' '..='~').contains(&c) => Ok(KeyToken::Char(c)),
        _ => Err(format!("not a key: {s}")),
    }
}

pub(crate) fn approval_id(s: &str) -> Result<ApprovalId, String> {
    uuid::Uuid::parse_str(s)
        .map(ApprovalId)
        .map_err(|e| format!("not an approval id: {e}"))
}

pub(crate) fn input_id(s: &str) -> Result<InputId, String> {
    uuid::Uuid::parse_str(s)
        .map(InputId)
        .map_err(|e| format!("not an input id: {e}"))
}

pub(crate) fn launch_id(s: &str) -> Result<LaunchId, String> {
    uuid::Uuid::parse_str(s)
        .map(LaunchId)
        .map_err(|_| format!("`{s}` is not a launch id"))
}

pub(crate) fn command_id(s: &str) -> Result<CommandId, String> {
    uuid::Uuid::parse_str(s)
        .map(CommandId)
        .map_err(|_| format!("`{s}` is not a command id"))
}

pub(crate) fn thread_id(s: &str) -> Result<ThreadId, String> {
    uuid::Uuid::parse_str(s)
        .map(ThreadId)
        .map_err(|_| format!("`{s}` is not a thread id"))
}

/// The launch environment's agent token (o1 D1).
pub(crate) const AGENT_TOKEN_ENV: &str = "CHALDEA_AGENT_TOKEN";
/// The launch environment's daemon URL.
pub(crate) const URL_ENV: &str = "CHALDEA_URL";
/// The launch environment's thread.
pub(crate) const THREAD_ENV: &str = "CHALDEA_THREAD_ID";

/// A launched agent's credentials, from its environment (o1 D1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgentCreds {
    pub port: u16,
    pub token: String,
    /// `CHALDEA_THREAD_ID` when it is a thread id.
    pub thread: Option<ThreadId>,
}

/// The launch context (o1 D1): `None` when none of `CHALDEA_AGENT_TOKEN`, `CHALDEA_THREAD_ID`,
/// and `CHALDEA_URL` is set; else the agent credentials, which need the token and a URL of
/// exactly `http://127.0.0.1:<port>` or `http://localhost:<port>`.
///
/// # Errors
///
/// The message naming the variable that is missing or not usable.
pub(crate) fn launch_context() -> Result<Option<AgentCreds>, String> {
    let get = std::env::var_os;
    let (token, url, thread) = (get(AGENT_TOKEN_ENV), get(URL_ENV), get(THREAD_ENV));
    if token.is_none() && url.is_none() && thread.is_none() {
        return Ok(None);
    }
    let context = "this process runs inside a launched agent (CHALDEA_AGENT_TOKEN, \
                   CHALDEA_THREAD_ID, or CHALDEA_URL is set), where the CLI uses only the \
                   launch's agent token";
    let token = token
        .and_then(|t| t.into_string().ok())
        .filter(|t| !t.is_empty())
        .ok_or_else(|| format!("{AGENT_TOKEN_ENV} is not set: {context}"))?;
    let port = url
        .and_then(|u| u.into_string().ok())
        .and_then(|u| crate::hook_emit::local_url(&u, "").map(|(_, p)| p))
        .ok_or_else(|| {
            format!(
                "{URL_ENV} is not http://127.0.0.1:<port> or http://localhost:<port>: {context}"
            )
        })?;
    let thread = thread
        .and_then(|t| t.into_string().ok())
        .and_then(|t| thread_id(&t).ok());
    Ok(Some(AgentCreds {
        port,
        token,
        thread,
    }))
}

/// Whether this process runs in a launch context: any of the three variables is set.
pub(crate) fn in_launch_context() -> bool {
    [AGENT_TOKEN_ENV, URL_ENV, THREAD_ENV]
        .iter()
        .any(|k| std::env::var_os(k).is_some())
}

/// How the commands reach the daemon.
pub(crate) enum Conn<'a> {
    /// The daemon serving this state directory, with its owner token; `on_credential` runs
    /// before the token file is read (a test seam).
    Owner {
        dir: PathBuf,
        on_credential: Option<&'a dyn Fn(crate::Credential)>,
    },
    /// A launched agent's credentials.
    Agent(AgentCreds),
}

/// A prompt as the command line gave it: inline, or a file's exact bytes (R4 D2).
pub(crate) enum Prompt {
    Text(String),
    File(PathBuf),
}

impl Prompt {
    /// `text`, else the file at `file` (the parser allows at most one).
    pub(crate) fn of(text: Option<String>, file: Option<PathBuf>) -> Option<Prompt> {
        text.map(Prompt::Text).or_else(|| file.map(Prompt::File))
    }

    /// The prompt's text, a file read whole: unreadable or not UTF-8 exits 2, and longer than
    /// [`MAX_PROMPT_BYTES`] exits `too_long`, before any request.
    fn text(self, too_long: ExitCode, err: &mut dyn Write) -> Result<String, ExitCode> {
        use std::io::Read;
        let path = match self {
            Prompt::Text(t) => return Ok(t),
            Prompt::File(p) => p,
        };
        let mut bytes = Vec::new();
        let read = std::fs::File::open(&path)
            .and_then(|f| f.take(MAX_PROMPT_BYTES as u64 + 1).read_to_end(&mut bytes));
        if let Err(e) = read {
            say(
                err,
                &format!("the prompt file {} cannot be read: {e}", path.display()),
            );
            return Err(ExitCode::Usage);
        }
        if bytes.len() > MAX_PROMPT_BYTES {
            say(
                err,
                &format!("the prompt is longer than {MAX_PROMPT_BYTES} bytes"),
            );
            return Err(too_long);
        }
        String::from_utf8(bytes).map_err(|e| {
            say(
                err,
                &format!(
                    "the prompt file {} is not UTF-8: {}",
                    path.display(),
                    e.utf8_error()
                ),
            );
            ExitCode::Usage
        })
    }
}

impl Verb {
    /// `self` with its prompt file read ([`Prompt::text`]), before any credential is loaded or
    /// any daemon reached; an inline prompt stays as given.
    fn read_prompt_file(self, err: &mut dyn Write) -> Result<Verb, ExitCode> {
        let read = |p: Prompt, too_long, err: &mut dyn Write| match p {
            Prompt::File(_) => p.text(too_long, err).map(Prompt::Text),
            Prompt::Text(_) => Ok(p),
        };
        Ok(match self {
            Verb::Spawn {
                agent,
                cwd,
                prompt,
                task,
                worktree,
                name,
                command_id,
            } => Verb::Spawn {
                agent,
                cwd,
                prompt: prompt.map(|p| read(p, ExitCode::Usage, err)).transpose()?,
                task,
                worktree,
                name,
                command_id,
            },
            Verb::Resume {
                thread,
                prompt,
                launch,
            } => Verb::Resume {
                thread,
                prompt: prompt.map(|p| read(p, ExitCode::Usage, err)).transpose()?,
                launch,
            },
            Verb::Send {
                thread,
                text,
                command_id,
            } => Verb::Send {
                thread,
                text: read(text, ExitCode::Failed, err)?,
                command_id,
            },
            v => v,
        })
    }
}

/// The text of `p`, when given ([`Prompt::text`]).
fn prompt_text(
    p: Option<Prompt>,
    too_long: ExitCode,
    err: &mut dyn Write,
) -> Result<Option<String>, ExitCode> {
    p.map(|p| p.text(too_long, err)).transpose()
}

/// What the command line asked for.
pub(crate) enum Verb {
    Spawn {
        agent: Agent,
        cwd: Option<PathBuf>,
        prompt: Option<Prompt>,
        task: Option<String>,
        worktree: Option<chaldea_core::command::WorktreeArgs>,
        name: Option<ThreadName>,
        command_id: Option<CommandId>,
    },
    Resume {
        thread: ThreadId,
        prompt: Option<Prompt>,
        launch: Option<LaunchId>,
    },
    Send {
        thread: ThreadRef,
        text: Prompt,
        command_id: Option<CommandId>,
    },
    Ready {
        thread: ThreadId,
        launch: Option<LaunchId>,
        /// The cards to dismiss (`--dismiss-card`), which requires `launch`.
        dismiss: Vec<ApprovalId>,
    },
    Key {
        thread: ThreadId,
        keys: Vec<KeyToken>,
        approval: Option<ApprovalId>,
        launch: Option<LaunchId>,
    },
    InputResolve {
        input: InputId,
        delivered: bool,
    },
    InputCancel {
        input: InputId,
    },
    /// `stop`, of launch `launch` only when given; with `assume_dead`, the assertion for it,
    /// or the preview without one.
    Stop {
        thread: ThreadRef,
        launch: Option<LaunchId>,
        assume_dead: bool,
    },
    Close {
        thread: ThreadId,
        stop: bool,
        launch: Option<LaunchId>,
    },
    Wait {
        thread: ThreadRef,
        until: Until,
        input: Option<InputId>,
        timeout: Duration,
    },
    Inspect {
        thread: ThreadRef,
        json: bool,
    },
    /// `task set`; without `thread`, the launch's own thread (an agent token only).
    TaskSet {
        thread: Option<ThreadId>,
        to: TaskState,
        summary: Option<String>,
    },
}

/// Runs `verb` against the daemon `conn` reaches.
pub(crate) fn run(conn: &Conn<'_>, verb: Verb) -> ExitCode {
    let (out, err) = (&mut io::stdout(), &mut io::stderr());
    let now = Instant::now;
    let verb = match verb.read_prompt_file(err) {
        Ok(v) => v,
        Err(code) => return code,
    };
    match conn {
        Conn::Owner { dir, on_credential } => {
            let discover = || found(client::discover(dir));
            if let Some(f) = on_credential {
                f(crate::Credential::OwnerToken);
            }
            let token = match client::read_owner_token(dir) {
                Ok(t) => t,
                Err(m) => {
                    say(err, &m);
                    return ExitCode::Failed;
                }
            };
            let c = client_of(&discover, token, false, &now);
            run_verb(&c, None, verb, out, err)
        }
        Conn::Agent(a) => {
            let port = a.port;
            // The launch's URL names the daemon; its run is not known, so every read is
            // bound to the same constant run.
            let discover = move || Ok(Found::Port(port, String::new()));
            let c = client_of(&discover, a.token.clone(), true, &now);
            run_verb(&c, Some(a), verb, out, err)
        }
    }
}

fn client_of<'a>(
    discover: &'a dyn Fn() -> Result<Found, String>,
    token: String,
    agent: bool,
    now: &'a dyn Fn() -> Instant,
) -> Client<'a> {
    Client {
        discover,
        token,
        agent,
        now,
        period: PERIOD,
        #[cfg(test)]
        fault: &|_| None,
    }
}

/// Runs `verb` with the client `c`; `agent` is the launch's credentials in a launch context.
fn run_verb(
    c: &Client<'_>,
    agent: Option<&AgentCreds>,
    verb: Verb,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> ExitCode {
    match verb {
        Verb::Spawn {
            agent,
            cwd,
            prompt,
            task,
            worktree,
            name,
            command_id,
        } => {
            let prompt = match prompt_text(prompt, ExitCode::Usage, err) {
                Ok(p) => p,
                Err(code) => return code,
            };
            let cwd = match cwd.map_or_else(std::env::current_dir, std::path::absolute) {
                Ok(p) => p,
                Err(e) => {
                    say(err, &format!("the working directory cannot be read: {e}"));
                    return ExitCode::Failed;
                }
            };
            let Some(cwd) = cwd.to_str().map(str::to_owned) else {
                say(err, "the working directory's path is not UTF-8");
                return ExitCode::Failed;
            };
            c.spawn(
                &SpawnArgs {
                    agent,
                    cwd,
                    prompt,
                    task,
                    worktree,
                    name,
                },
                command_id,
                out,
                err,
            )
        }
        Verb::Resume {
            thread,
            prompt,
            launch,
        } => match prompt_text(prompt, ExitCode::Usage, err) {
            Ok(prompt) => c.resume(thread, prompt, launch, out, err),
            Err(code) => code,
        },
        Verb::Send {
            thread,
            text,
            command_id,
        } => {
            let text = match text.text(ExitCode::Failed, err) {
                Ok(t) => t,
                Err(code) => return code,
            };
            match c.resolve(thread, err) {
                Ok(t) => c.send(t, text, command_id, out, err),
                Err(code) => code,
            }
        }
        Verb::Ready {
            thread,
            launch,
            dismiss,
        } => c.ready(thread, launch, dismiss, out, err),
        Verb::Key {
            thread,
            keys,
            approval,
            launch,
        } => c.key(thread, keys, approval, launch, out, err),
        Verb::InputResolve { input, delivered } => c.input(
            "input_resolve",
            &InputResolveArgs {
                input_id: input,
                delivered,
            },
            out,
            err,
        ),
        Verb::InputCancel { input } => c.input(
            "input_cancel",
            &InputCancelArgs { input_id: input },
            out,
            err,
        ),
        // `--assume-dead` without a launch is the preview: it reads the summary and event
        // pages and POSTs nothing.
        Verb::Stop {
            thread,
            launch,
            assume_dead,
        } => match (c.resolve(thread, err), launch, assume_dead) {
            (Err(code), ..) => code,
            (Ok(t), None, true) => c.preview(t, out, err),
            (Ok(t), launch, assume_dead) => c.stop(t, launch, assume_dead, out, err),
        },
        Verb::Close {
            thread,
            stop,
            launch,
        } => c.close(thread, stop, launch, out, err),
        Verb::Wait {
            thread,
            until,
            input,
            timeout,
        } => c.wait(thread, until, input, timeout, out, err),
        Verb::Inspect { thread, json } => c.inspect(thread, json, out, err),
        Verb::TaskSet {
            thread,
            to,
            summary,
        } => {
            let thread = match (thread, agent) {
                (Some(t), _) => t,
                (None, Some(a)) => match a.thread {
                    Some(t) => t,
                    None => {
                        say(
                            err,
                            &format!(
                                "{THREAD_ENV} is not set to a thread id; name the thread with --thread"
                            ),
                        );
                        return ExitCode::Usage;
                    }
                },
                (None, None) => {
                    say(err, "name the thread with --thread");
                    return ExitCode::Usage;
                }
            };
            c.task_set(
                &TaskSetArgs {
                    thread_id: thread,
                    to,
                    summary,
                },
                out,
                err,
            )
        }
    }
}

mod input_wait;
mod inspect;
mod names;
mod preview;
mod task_report;

#[cfg(test)]
mod tests;
