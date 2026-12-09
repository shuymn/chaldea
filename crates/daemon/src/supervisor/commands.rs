//! The four launch commands (design §2.2): `spawn`, `resume`, `stop`, `close`. `prepare`
//! parses the wire args, admits the prompt, and mints ids and the hook and agent tokens; the
//! intent checks the target scope before any other read of the thread; the effect hands its
//! work to a [`super::ops`] task that outlives the runner. Also `task_set`
//! (`docs/design/o1-orchestration.md` D2), which completes in its intent.

use std::sync::Arc;
use std::time::Duration;

use chaldea_core::adapter::{HostOs, capabilities};
use chaldea_core::auth::{Action, Grant, ThreadGraph, grant, may_act_on_thread};
use chaldea_core::canonical::CanonicalJson;
use chaldea_core::command::{
    CloseArgs, CloseResult, MAX_TASK_SUMMARY_BYTES, ResumeArgs, SpawnArgs, StopArgs, StopOutcome,
    StopResult, TaskSetArgs, TaskSetResult,
};
use chaldea_core::event::TypedEvent;
use chaldea_core::http::ErrorCode;
use chaldea_core::ids::{Actor, Agent, CommandId, InputId, LaunchId, ThreadId};
use chaldea_core::input::MAX_PROMPT_BYTES;
use chaldea_core::input::encode::{Purpose, check};
use chaldea_core::payload::{
    LaunchDeathConfirmed, OWNER_ASSERTED, SourceKind, TaskSet, ThreadClosed, WorktreeChanged,
};
use chaldea_core::state::StateInput;
use futures_util::future::BoxFuture;
use serde::Serialize;
use serde_json::value::RawValue;
use uuid::Uuid;

use crate::http::{
    ApiError, Authorized, CommandEffect, CommandHandler, EffectOutcome, EffectRun, Intent,
    Prepared, deny_for, mint_token, refused,
};
use crate::store::{JobError, LaunchRow, ThreadRow, TokenKind, TokenSelector, WriteTx};

use super::events::{ThreadJob, command_key, launch_key, refusal};
use super::ops::{
    LaunchKind, LaunchReq, StopReq, already_exited, code, launch_op, ok, refused_result,
    stop_launch, stop_op,
};
use super::record::{JobOf, Recorded, record};
use super::{COMMAND_DEADLINE, Pause, Supervisor};

pub(crate) fn parse<T: serde::de::DeserializeOwned + Serialize>(
    args: &RawValue,
) -> Result<(T, CanonicalJson), ApiError> {
    let a: T = serde_json::from_str(args.get()).map_err(|_| ApiError::bad_args())?;
    let n = CanonicalJson::of(&a).map_err(|_| ApiError::bad_args())?;
    Ok((a, n))
}

/// Prompt admission (design §2.2, C1; send §2.2) for `agent` on `os`: an agent the host does
/// not run (`agent_unsupported`, A1 D10), the size, then `check` in the row's first-prompt
/// encoding (Codex's and agy's positional argument, Claude's queued input).
fn admit_prompt(agent: Agent, os: HostOs, prompt: Option<&str>) -> Result<(), ApiError> {
    let row = capabilities(agent, os).ok_or_else(|| code(ErrorCode::AgentUnsupported))?;
    let Some(text) = prompt else {
        return Ok(());
    };
    if text.len() > MAX_PROMPT_BYTES {
        return Err(code(ErrorCode::PromptTooLarge));
    }
    check(agent, row.first_prompt(), Purpose::Send, text)
        .map_err(|_| code(ErrorCode::PromptRejected))
}

pub(crate) fn caller(auth: &Authorized) -> Actor {
    match (auth.kind, auth.thread) {
        (TokenKind::Agent, Some(t)) => Actor::Thread(t),
        _ => Actor::Human,
    }
}

/// The target-scope check (design §2.2 "Target scope first"): before any other read of the
/// thread; a refusal is `deny_for`.
pub(crate) fn target(
    tx: &WriteTx<'_>,
    auth: &Authorized,
    action: Action,
    t: ThreadId,
) -> Result<ThreadRow, JobError> {
    let r = tx.read();
    let g = ThreadGraph::new(
        r.threads()?
            .into_iter()
            .map(|row| (row.thread_id, row.parent_thread_id)),
    );
    let allowed = g.contains(t)
        && grant(auth.kind, action).is_some_and(|gr| may_act_on_thread(&g, auth.thread, gr, t));
    if !allowed {
        return Err(refused(deny_for(&g, auth, t)));
    }
    r.thread(t)?.ok_or_else(|| refused(ApiError::not_found()))
}

pub(crate) fn run_op(
    sup: &Arc<Supervisor>,
    fut: impl std::future::Future<Output = EffectOutcome> + Send + 'static,
) -> BoxFuture<'static, EffectOutcome> {
    let h = sup.rt.spawn(fut);
    Box::pin(async move {
        h.await.unwrap_or_else(|e| {
            tracing::error!(error = %e, "a launch op panicked");
            EffectOutcome::Unrecorded
        })
    })
}

// ---- spawn ------------------------------------------------------------------------------------

pub(crate) struct SpawnHandler(pub(crate) Arc<Supervisor>);

impl CommandHandler for SpawnHandler {
    fn name(&self) -> &'static str {
        "spawn"
    }

    fn deadline(&self) -> Option<Duration> {
        Some(COMMAND_DEADLINE)
    }

    fn prepare(&self, args: &RawValue) -> Result<Prepared, ApiError> {
        let (a, normalized) = parse::<SpawnArgs>(args)?;
        admit_prompt(a.agent, self.0.host_os, a.prompt.as_deref())?;
        // Nothing binds a fresh agy launch before its first prompt (A1 D3).
        if a.agent == Agent::Agy && a.prompt.is_none() {
            return Err(ApiError::bad_args());
        }
        let thread = ThreadId(Uuid::new_v4());
        let launch = LaunchId(Uuid::new_v4());
        let input_id = a.prompt.as_ref().map(|_| InputId(Uuid::new_v4()));
        let token = mint_token();
        let agent_token = mint_token();
        Ok(Prepared {
            normalized,
            intent: Box::new(move |tx, auth, ctx| {
                let parent = match grant(auth.kind, Action::Spawn) {
                    Some(Grant::All) => None,
                    Some(Grant::ChildrenOfSelf) => {
                        Some(auth.thread.ok_or_else(|| refused(ApiError::forbidden()))?)
                    }
                    _ => return Err(refused(ApiError::forbidden())),
                };
                if let Some(n) = &a.name {
                    if auth.kind != TokenKind::Owner {
                        return Err(refused(ApiError::forbidden()));
                    }
                    if tx.read().name_blocker(n, None)?.is_some() {
                        return Err(refused(code(ErrorCode::NameActive)));
                    }
                }
                Ok(Intent::Pending(EffectRun::new(LaunchReq {
                    command_id: ctx.command_id(),
                    thread,
                    launch,
                    kind: LaunchKind::Spawn {
                        agent: a.agent,
                        cwd: a.cwd,
                        task: a.task,
                        parent,
                        worktree: a.worktree,
                        name: a.name,
                    },
                    prompt: a.prompt,
                    input_id,
                    hook_token: token,
                    agent_token,
                    caller: caller(auth),
                    worktree: None,
                })))
            }),
        })
    }

    fn effect(&self) -> Option<&dyn CommandEffect> {
        Some(self)
    }
}

impl CommandEffect for SpawnHandler {
    fn run(&self, run: EffectRun) -> BoxFuture<'static, EffectOutcome> {
        launch_effect(&self.0, run)
    }
}

fn launch_effect(sup: &Arc<Supervisor>, run: EffectRun) -> BoxFuture<'static, EffectOutcome> {
    match run.downcast::<LaunchReq>() {
        Ok(req) => run_op(sup, launch_op(sup.clone(), req)),
        Err(_) => Box::pin(async { EffectOutcome::Unrecorded }),
    }
}

// ---- resume -----------------------------------------------------------------------------------

pub(crate) struct ResumeHandler(pub(crate) Arc<Supervisor>);

impl CommandHandler for ResumeHandler {
    fn name(&self) -> &'static str {
        "resume"
    }

    fn deadline(&self) -> Option<Duration> {
        Some(COMMAND_DEADLINE)
    }

    fn prepare(&self, args: &RawValue) -> Result<Prepared, ApiError> {
        let (a, normalized) = parse::<ResumeArgs>(args)?;
        let os = self.0.host_os;
        let launch = LaunchId(Uuid::new_v4());
        let input_id = a.prompt.as_ref().map(|_| InputId(Uuid::new_v4()));
        let token = mint_token();
        let agent_token = mint_token();
        Ok(Prepared {
            normalized,
            intent: Box::new(move |tx, auth, ctx| {
                // The prompt's checks need the thread's agent, so they run here, in CL-1's
                // order (a Claude prompt first); a refusal rolls back the receipt with the job.
                let t = target(tx, auth, Action::Resume, a.thread_id)?;
                if t.name.is_some() && auth.kind != TokenKind::Owner {
                    return Err(refused(ApiError::forbidden()));
                }
                admit_prompt(t.agent, os, a.prompt.as_deref()).map_err(refused)?;
                Ok(Intent::Pending(EffectRun::new(LaunchReq {
                    command_id: ctx.command_id(),
                    thread: a.thread_id,
                    launch,
                    kind: LaunchKind::Resume {
                        expected: a.expected_launch_id,
                    },
                    prompt: a.prompt,
                    input_id,
                    hook_token: token,
                    agent_token,
                    caller: caller(auth),
                    worktree: None,
                })))
            }),
        })
    }

    fn effect(&self) -> Option<&dyn CommandEffect> {
        Some(self)
    }
}

impl CommandEffect for ResumeHandler {
    fn run(&self, run: EffectRun) -> BoxFuture<'static, EffectOutcome> {
        launch_effect(&self.0, run)
    }
}

// ---- stop -------------------------------------------------------------------------------------

pub(crate) struct StopHandler(pub(crate) Arc<Supervisor>);

impl CommandHandler for StopHandler {
    fn name(&self) -> &'static str {
        "stop"
    }

    fn deadline(&self) -> Option<Duration> {
        Some(COMMAND_DEADLINE)
    }

    fn prepare(&self, args: &RawValue) -> Result<Prepared, ApiError> {
        let (a, normalized) = parse::<StopArgs>(args)?;
        if a.assume_dead && a.expected_launch_id.is_none() {
            return Err(ApiError::bad_args());
        }
        Ok(Prepared {
            normalized,
            intent: Box::new(move |tx, auth, ctx| {
                let t = target(tx, auth, Action::Stop, a.thread_id)?;
                if a.assume_dead && auth.kind != TokenKind::Owner {
                    return Err(refused(ApiError::forbidden()));
                }
                let Some(l) = t.current_launch_id else {
                    return Err(refused(ApiError::not_found()));
                };
                if a.expected_launch_id.is_some_and(|e| e != l) {
                    return Err(refused(code(ErrorCode::LaunchChanged)));
                }
                let row = tx
                    .read()
                    .launch(l)?
                    .ok_or_else(|| refusal("the current launch has no row"))?;
                if a.assume_dead {
                    return assert_dead(tx, &t, &row, ctx.command_id()).map(Intent::Completed);
                }
                if row.exit_reason.is_some() {
                    if !row.death_confirmed {
                        return Err(refused(code(ErrorCode::DeathUnconfirmed)));
                    }
                    let r = already_exited(l, &row, ctx.job_start(), ctx.request_start());
                    return Ok(Intent::Completed(ok(&r)));
                }
                Ok(Intent::Pending(EffectRun::new(StopReq {
                    command_id: ctx.command_id(),
                    thread: a.thread_id,
                    launch: l,
                    request_start: ctx.request_start(),
                })))
            }),
        })
    }

    fn effect(&self) -> Option<&dyn CommandEffect> {
        Some(self)
    }
}

/// The owner's assertion (`docs/design/supervisor-recovery.md` §2.5) for the current launch
/// `l` of `t`, in the intent's own job: a running launch is `launch_live`; an unconfirmed one
/// gets `launch_death_confirmed { method: owner_asserted }` with `DeathConfirmed`; a
/// confirmed one is answered `asserted` with nothing written.
fn assert_dead(
    tx: &mut WriteTx<'_>,
    t: &ThreadRow,
    l: &LaunchRow,
    cid: CommandId,
) -> Result<chaldea_core::command::CommandResult, JobError> {
    if l.exit_reason.is_none() {
        return Err(refused(code(ErrorCode::LaunchLive)));
    }
    let launch = l.launch_id;
    if !l.death_confirmed {
        let mut job = ThreadJob::new(
            t.thread_id,
            t.agent,
            t.state.clone(),
            SourceKind::Command,
            Some(cid),
        );
        let key = launch_key(launch, "death_confirmed");
        job.push(
            key.clone(),
            TypedEvent::LaunchDeathConfirmed(LaunchDeathConfirmed {
                launch_id: launch,
                method: OWNER_ASSERTED.to_owned(),
            }),
            Some(launch),
        );
        job.apply(&key, "death", &StateInput::DeathConfirmed, Some(launch))?;
        job.flush(tx)?;
    }
    Ok(ok(&StopResult {
        launch_id: launch,
        outcome: StopOutcome::Asserted,
        death_confirmed: true,
        confirmed_within_deadline: false,
        exit_code: None,
        signal: None,
    }))
}

impl CommandEffect for StopHandler {
    fn run(&self, run: EffectRun) -> BoxFuture<'static, EffectOutcome> {
        match run.downcast::<StopReq>() {
            Ok(req) => run_op(&self.0, stop_op(self.0.clone(), req)),
            Err(_) => Box::pin(async { EffectOutcome::Unrecorded }),
        }
    }
}

// ---- close ------------------------------------------------------------------------------------

pub(crate) struct CloseHandler(pub(crate) Arc<Supervisor>);

/// The close op's data: the stop of the expected launch, then the closing job.
struct CloseReq {
    stop: StopReq,
    by: Actor,
}

/// The closing job (after `close --stop`'s stop): reads the rows afresh, then
/// [`close_launch`]. `Ok(Err(code))` is a refusal that wrote nothing.
fn closing_in(
    tx: &mut WriteTx<'_>,
    thread: ThreadId,
    expected: LaunchId,
    cid: CommandId,
    by: Actor,
) -> Result<Result<(), ErrorCode>, JobError> {
    let r = tx.read();
    let Some(t) = r.thread(thread)? else {
        return Ok(Err(ErrorCode::NotFound));
    };
    if t.closed {
        return Ok(Err(ErrorCode::ThreadClosed));
    }
    if t.current_launch_id != Some(expected) {
        return Ok(Err(ErrorCode::LaunchChanged));
    }
    let l = r.launch(expected)?;
    close_launch(tx, t, l, cid, by)
}

/// The close's launch checks and writes, for an open thread `t` whose current launch has
/// the row `l`, both read in this transaction. `Ok(Err(code))` is a refusal that wrote
/// nothing.
fn close_launch(
    tx: &mut WriteTx<'_>,
    t: ThreadRow,
    l: Option<LaunchRow>,
    cid: CommandId,
    by: Actor,
) -> Result<Result<(), ErrorCode>, JobError> {
    let Some(l) = l else {
        return Ok(Err(ErrorCode::LaunchChanged));
    };
    if l.exit_reason.is_none() {
        return Ok(Err(ErrorCode::LaunchLive));
    }
    if !l.death_confirmed {
        return Ok(Err(ErrorCode::DeathUnconfirmed));
    }
    let thread = t.thread_id;
    let parent = t.parent_thread_id;
    let mut job = ThreadJob::new(thread, t.agent, t.state, SourceKind::Command, Some(cid));
    job.push_host(
        command_key(cid, 0),
        TypedEvent::ThreadClosed(ThreadClosed {
            thread_id: thread,
            by,
        }),
    );
    // Ownership passes to the parent, else the human (mvp §2.6), in `worktree_id` order.
    let owned = tx
        .read()
        .worktrees()?
        .into_iter()
        .filter(|w| w.record.owner_thread_id == Some(thread));
    for (i, w) in owned.enumerate() {
        job.push_host(
            command_key(cid, 1 + i),
            TypedEvent::WorktreeChanged(WorktreeChanged {
                owner_thread_id: parent,
                ..w.record
            }),
        );
    }
    job.flush(tx)?;
    tx.token_revoke(TokenSelector::Thread(thread))?;
    Ok(Ok(()))
}

impl CommandHandler for CloseHandler {
    fn name(&self) -> &'static str {
        "close"
    }

    fn deadline(&self) -> Option<Duration> {
        Some(COMMAND_DEADLINE)
    }

    fn revokes(&self) -> bool {
        true
    }

    fn prepare(&self, args: &RawValue) -> Result<Prepared, ApiError> {
        let (a, normalized) = parse::<CloseArgs>(args)?;
        Ok(Prepared {
            normalized,
            intent: Box::new(move |tx, auth, ctx| {
                let t = target(tx, auth, Action::Close, a.thread_id)?;
                if t.closed {
                    return Err(refused(code(ErrorCode::ThreadClosed)));
                }
                if t.current_launch_id != Some(a.expected_launch_id) {
                    return Err(refused(code(ErrorCode::LaunchChanged)));
                }
                let l = tx.read().launch(a.expected_launch_id)?;
                if a.stop && l.as_ref().is_some_and(|l| l.exit_reason.is_none()) {
                    return Ok(Intent::Pending(EffectRun::new(CloseReq {
                        stop: StopReq {
                            command_id: ctx.command_id(),
                            thread: a.thread_id,
                            launch: a.expected_launch_id,
                            request_start: ctx.request_start(),
                        },
                        by: caller(auth),
                    })));
                }
                match close_launch(tx, t, l, ctx.command_id(), caller(auth))? {
                    Ok(()) => Ok(Intent::Completed(ok(&CloseResult {
                        thread_id: a.thread_id,
                        stop: None,
                    }))),
                    Err(c) => Err(refused(code(c))),
                }
            }),
        })
    }

    fn effect(&self) -> Option<&dyn CommandEffect> {
        Some(self)
    }
}

impl CommandEffect for CloseHandler {
    fn run(&self, run: EffectRun) -> BoxFuture<'static, EffectOutcome> {
        match run.downcast::<CloseReq>() {
            Ok(req) => run_op(&self.0, close_op(self.0.clone(), req)),
            Err(_) => Box::pin(async { EffectOutcome::Unrecorded }),
        }
    }
}

/// `close --stop` of a live launch: Stop for it, reported against the close's
/// `RequestStart`, then the closing job with the same checks and the nudge.
async fn close_op(sup: Arc<Supervisor>, req: CloseReq) -> EffectOutcome {
    let stop = match stop_launch(&sup, req.stop).await {
        Ok(s) => s,
        Err(o) => return o,
    };
    sup.pauses().at(Pause::BeforeClosingJob).await;
    let (thread, launch, cid, by) = (
        req.stop.thread,
        req.stop.launch,
        req.stop.command_id,
        req.by,
    );
    let job: JobOf<Result<(), ErrorCode>> =
        Arc::new(move |tx| closing_in(tx, thread, launch, cid, by));
    match record(&sup, job, true).await {
        Recorded::Done(Ok(())) => EffectOutcome::Done(ok(&CloseResult {
            thread_id: thread,
            stop: Some(stop),
        })),
        Recorded::Done(Err(c)) => EffectOutcome::Done(refused_result(&code(c))),
        Recorded::Refused(e) => {
            tracing::error!(error = ?e, "the closing job refused");
            EffectOutcome::Unrecorded
        }
        Recorded::Unrecorded(_) => EffectOutcome::Unrecorded,
        Recorded::ShuttingDown => EffectOutcome::ShuttingDown,
    }
}

// ---- task_set ---------------------------------------------------------------------------------

/// `task_set` (`docs/design/o1-orchestration.md` D2): the target scope, then `task_set` and
/// the reducer's `status_changed` in the intent's one job. A set to the current state appends
/// `task_set` only.
pub(crate) struct TaskSetHandler;

impl CommandHandler for TaskSetHandler {
    fn name(&self) -> &'static str {
        "task_set"
    }

    fn prepare(&self, args: &RawValue) -> Result<Prepared, ApiError> {
        let (a, normalized) = parse::<TaskSetArgs>(args)?;
        if a.summary
            .as_ref()
            .is_some_and(|s| s.len() > MAX_TASK_SUMMARY_BYTES)
        {
            return Err(ApiError::bad_args());
        }
        Ok(Prepared {
            normalized,
            intent: Box::new(move |tx, auth, ctx| {
                let t = target(tx, auth, Action::TaskSet, a.thread_id)?;
                if t.closed {
                    return Err(refused(code(ErrorCode::ThreadClosed)));
                }
                let by = caller(auth);
                let launch = t.current_launch_id;
                let mut job = ThreadJob::new(
                    t.thread_id,
                    t.agent,
                    t.state,
                    SourceKind::Command,
                    Some(ctx.command_id()),
                );
                let key = command_key(ctx.command_id(), 0);
                job.push(
                    key.clone(),
                    TypedEvent::TaskSet(TaskSet {
                        to: a.to,
                        by,
                        summary: a.summary,
                    }),
                    launch,
                );
                job.apply(&key, "task", &StateInput::TaskSet { to: a.to, by }, launch)?;
                job.flush(tx)?;
                Ok(Intent::Completed(ok(&TaskSetResult {
                    thread_id: a.thread_id,
                    task_state: a.to,
                })))
            }),
        })
    }
}
