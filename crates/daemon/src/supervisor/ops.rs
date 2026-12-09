//! Launch operations (design §2.3): supervisor-owned tasks that outlive their requests and
//! own every `Session`, spawn, kill, and close result. Spawn and resume, stop, natural exit,
//! and the kill task they share.

use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use chaldea_core::adapter::capabilities;
use chaldea_core::command::{
    CommandResult, LaunchOutcome, ResumeResult, SpawnResult, StopOutcome, StopResult, WorktreeArgs,
};
use chaldea_core::event::TypedEvent;
use chaldea_core::http::ErrorCode;
use chaldea_core::ids::{
    Actor, Agent, CommandId, IdempotencyKey, InputId, LaunchId, ThreadId, ThreadName,
};
use chaldea_core::input::{InputInput, InputState, RejectReason};
use chaldea_core::launch::{LaunchInput, plan};
use chaldea_core::payload::{
    EvidenceSource, ExitReason, FailedStart, InputCreated, InputEncoding, InputInitialState,
    InputOrigin, LaunchEvidence, LaunchReserved, LaunchStarted, OWNER_ASSERTED, Observed,
    SourceKind, ThreadRegistered, ThreadRole, Unchecked, WorktreeChanged, WorktreeState,
};
use chaldea_core::state::{AttentionCause, ProcessState, StateInput, ThreadState};
use chaldea_pty_runtime::{
    ChildExit, Cleanup, CloseBounds, CloseOutcome, KillAttempt, KillReport, ProcessIdentity,
    Session, SessionConfig, SessionEvent, SpawnError, SpawnSpec,
};
use serde::Serialize;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::deadline::{Settled, settle_before};
use crate::http::{
    ApiError, COMPLETION_ATTEMPT, EffectOutcome, MintedToken, StoreFatal, TokenService, write_with,
};
use crate::lifecycle::diag_line;
use crate::store::{JobError, LaunchRow, TokenKind, WriteTx};

use super::events::{ThreadJob, command_key, launch_key, refusal, seq_of, thread_row};
use super::exit::{ExitFacts, ExitPlan, exit_in};
use super::live::{CommittedStart, LiveLaunch, OpGuard, Published};
use super::record::{JobOf, Recorded, record};
use super::tracker::TrackedSession;
use super::{
    EXIT_ROUND, EXIT_TOTAL, KILL_LOCK_WAIT, PROOF_CUTOFF, Pause, STOP_LOCK, STOP_REPORT, Supervisor,
};

// ---- results --------------------------------------------------------------------------------

/// A success body.
pub(crate) fn ok<T: Serialize>(v: &T) -> CommandResult {
    CommandResult {
        http_status: 200,
        body: serde_json::to_string(v).unwrap_or_default(),
    }
}

/// A refusal as a stored result.
pub(crate) fn refused_result(e: &ApiError) -> CommandResult {
    CommandResult {
        http_status: e.status().as_u16(),
        body: serde_json::to_string(&e.body()).unwrap_or_default(),
    }
}

/// The launch commands' codes at their statuses (design §2.2 "Codes").
pub(crate) fn code(c: ErrorCode) -> ApiError {
    use axum::http::StatusCode;
    let status = match c {
        ErrorCode::BadArgs
        | ErrorCode::PromptRejected
        | ErrorCode::PromptTooLarge
        | ErrorCode::AgentUnsupported => StatusCode::BAD_REQUEST,
        ErrorCode::LaunchBusy => StatusCode::GATEWAY_TIMEOUT,
        ErrorCode::NotFound => StatusCode::NOT_FOUND,
        ErrorCode::Internal => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::CONFLICT,
    };
    ApiError::new(status, c)
}

fn done_code(c: ErrorCode) -> EffectOutcome {
    EffectOutcome::Done(refused_result(&code(c)))
}

fn outcome_of<R>(r: Recorded<R>) -> Result<R, EffectOutcome> {
    match r {
        Recorded::Done(v) => Ok(v),
        Recorded::Refused(e) => {
            tracing::error!(error = ?e, "a supervisor job refused");
            Err(EffectOutcome::Unrecorded)
        }
        Recorded::Unrecorded(_) => Err(EffectOutcome::Unrecorded),
        Recorded::ShuttingDown => Err(EffectOutcome::ShuttingDown),
    }
}

// ---- spawn and resume -------------------------------------------------------------------------

/// What a spawn's or resume's effect hands to its op.
pub(crate) struct LaunchReq {
    pub command_id: CommandId,
    pub thread: ThreadId,
    pub launch: LaunchId,
    pub kind: LaunchKind,
    pub prompt: Option<String>,
    pub input_id: Option<InputId>,
    pub hook_token: MintedToken,
    /// The launch's `agent` token (o1 D1), persisted only by the reservation job.
    pub agent_token: MintedToken,
    pub caller: Actor,
    /// The worktree record of a `spawn --worktree` once its reservation set it `active`
    /// (`docs/design/o1-orchestration.md` D5), for the result; `None` before.
    pub worktree: Option<WorktreeChanged>,
}

#[derive(Clone)]
pub(crate) enum LaunchKind {
    Spawn {
        agent: Agent,
        cwd: String,
        task: Option<String>,
        parent: Option<ThreadId>,
        worktree: Option<WorktreeArgs>,
        /// The thread's name (`docs/design/r2-role-tag.md` D3), checked again in the
        /// reservation job (D2). Never part of the launch plan.
        name: Option<ThreadName>,
    },
    Resume {
        expected: LaunchId,
    },
}

/// What the reservation job recorded.
struct Reserved {
    agent: Agent,
    cwd: PathBuf,
    /// A spawn's worktree record as the job set it `active`.
    worktree: Option<WorktreeChanged>,
    upgraded: bool,
    args: Vec<String>,
    env: Vec<(OsString, OsString)>,
}

/// The spawn or resume op (design §2.3 "Spawn and resume").
#[allow(
    clippy::result_large_err,
    reason = "the spawn error carries its cleanup evidence by value, as Session::spawn returns it"
)]
pub(crate) async fn launch_op(sup: Arc<Supervisor>, mut req: LaunchReq) -> EffectOutcome {
    // Step 1: inputs.
    let mut workspace = None;
    let mut created = None;
    if let LaunchKind::Spawn { cwd, worktree, .. } = &req.kind {
        let path = PathBuf::from(cwd);
        // Absolute: the PTY backends start the child in exactly this path.
        if !path.is_absolute() || !std::fs::metadata(&path).is_ok_and(|m| m.is_dir()) {
            return done_code(ErrorCode::BadArgs);
        }
        match worktree {
            None => workspace = Some(super::workspace::workspace_of(&sup, &path).await),
            Some(args) => match create_worktree(&sup, &req, &path, args).await {
                Ok(w) => {
                    workspace = Some(w.workspace_id.clone());
                    created = Some(w);
                }
                Err(o) => return o,
            },
        }
    }
    // The CLI version (C1 D11), before the reservation: a spawn's agent is its request's, a
    // resume's its thread's.
    let agent = match &req.kind {
        LaunchKind::Spawn { agent, .. } => Some(*agent),
        LaunchKind::Resume { .. } => thread_agent(&sup, req.thread).await,
    };
    let cli_version = match agent {
        Some(a) => sup.cli_version(a).await,
        None => None,
    };
    sup.pauses().at(Pause::BeforeReserve).await;
    // Step 2: the slot, its op lock taken by this op.
    // Step 3: the reservation job (it builds the plan from the thread it reads).
    let created_id = created.as_ref().map(|w| w.worktree_id.clone());
    let job = reservation_job(&sup, &req, workspace, created, cli_version);
    let reserved = match record(&sup, job, false).await {
        Recorded::Done(Ok((r, entry_guard))) => (r, entry_guard),
        Recorded::Done(Err(c)) => {
            return done_code(c);
        }
        other => {
            sup.remove(req.launch);
            if let Recorded::Refused(JobError::Refused(e)) = &other
                && let Some(refused) = e.downcast_ref::<ApiError>()
            {
                // A guard refused and rolled the job back (the worktree's, or the name's of
                // `docs/design/r2-role-tag.md` D2): nothing is reserved. A record this
                // command left `creating` becomes `uncertain` in a job of its own (D7).
                if let Some(w) = &created_id {
                    set_uncertain(&sup, w, req.command_id).await;
                }
                return EffectOutcome::Done(refused_result(refused));
            }
            return outcome_of(other).err().unwrap_or(EffectOutcome::Unrecorded);
        }
    };
    let (mut r, (entry, mut guard)) = reserved;
    req.worktree = r.worktree.take();
    sup.pauses().at(Pause::AfterReserve).await;
    // Step 4: spawn.
    let program = match sup.program(r.agent) {
        Ok(p) => p,
        Err(e) => {
            tracing::warn!(
                launch = %req.launch,
                agent = ?r.agent,
                error = %diag_line(&e.to_string()),
                "spawn failed: the agent's program lookup failed"
            );
            return spawn_failed(&sup, &req, &entry, guard, SpawnFailure::NeverStarted).await;
        }
    };
    let Some(token) = sup.tracker.admit() else {
        tracing::warn!(launch = %req.launch, "spawn failed: the daemon is shutting down");
        return spawn_failed(&sup, &req, &entry, guard, SpawnFailure::NeverStarted).await;
    };
    entry.set_creation_started();
    sup.pauses().at(Pause::BeforeSpawn).await;
    // The executable only: the arguments after it may hold a Codex prompt.
    let executable = program.first().cloned().unwrap_or_default();
    let mut argv = program;
    argv.extend(r.args.iter().map(OsString::from));
    let spec = SpawnSpec {
        argv,
        cwd: r.cwd.clone(),
        env: r.env.clone(),
        size: sup.cfg.pty_size,
    };
    let config = SessionConfig::new(exit_forwarder(&sup, req.thread, req.launch));
    let runtime = sup.cfg.runtime.clone();
    let spawned = sup
        .rt
        .spawn_blocking(
            move || match Session::spawn(runtime.as_ref(), &spec, config) {
                Ok(s) => Ok(TrackedSession::new(s, token)),
                Err(e) => {
                    if matches!(e.cleanup(), Cleanup::Confirmed) {
                        token.release();
                    }
                    Err(e)
                }
            },
        )
        .await;
    if let Ok(Err(e)) = &spawned {
        // The cause, beside any cleanup diagnostic below: its kind or stage and the
        // backend's text, which never quotes the environment or an argument; on one line,
        // whatever the path holds.
        let program = std::path::Path::new(&executable).display().to_string();
        tracing::warn!(
            launch = %req.launch,
            program = %diag_line(&program),
            error = %diag_line(&e.to_string()),
            "spawn failed"
        );
    }
    let tracked = match spawned {
        Ok(Ok(t)) => t,
        Ok(Err(SpawnError::NeverStarted { .. })) => {
            return spawn_failed(&sup, &req, &entry, guard, SpawnFailure::NeverStarted).await;
        }
        Ok(Err(SpawnError::StartedThenFailed {
            identity, cleanup, ..
        })) => {
            let confirmed = matches!(cleanup, Cleanup::Confirmed);
            let mut evidence = None;
            if let Cleanup::Unresolved { kill, close, .. } = &cleanup {
                tracing::warn!(launch = %req.launch, ?kill, ?close, "spawn cleanup unresolved");
                evidence = Some(spawn_failed_evidence(
                    req.launch,
                    identity.as_ref(),
                    kill.as_ref(),
                ));
            }
            let failed_start = (!confirmed)
                .then_some(identity)
                .flatten()
                .map(|id| FailedStart {
                    pid: id.pid,
                    start_time: (!id.start_time.is_empty()).then_some(id.start_time),
                    pgid_or_job: (!id.group.is_empty()).then_some(id.group),
                });
            return spawn_failed(
                &sup,
                &req,
                &entry,
                guard,
                SpawnFailure::StartedThenFailed {
                    confirmed,
                    failed_start,
                    evidence,
                },
            )
            .await;
        }
        Err(join) => {
            tracing::error!(launch = %req.launch, error = %join, "Session::spawn panicked");
            return spawn_failed(
                &sup,
                &req,
                &entry,
                guard,
                SpawnFailure::StartedThenFailed {
                    confirmed: false,
                    failed_start: None,
                    evidence: Some(spawn_panic_evidence(req.launch)),
                },
            )
            .await;
        }
    };
    sup.pauses().at(Pause::AfterSpawn).await;
    // Step 5: publication.
    let observer = tracked.observer();
    let reference = observer.last_started(chaldea_pty_runtime::ClassSet::ALL);
    let identity = tracked.identity().clone();
    sup.pauses().at(Pause::BeforePublish).await;
    let mut held = Some(tracked);
    let published = sup.tracker.while_accepting(|| {
        sup.pauses().blocking(Pause::InPublish);
        *guard = held.take();
        entry.set_published(Published {
            observer,
            reference,
        });
    });
    if published.is_none() {
        let Some(tracked) = held else {
            return EffectOutcome::ShuttingDown;
        };
        late_creation(&sup, &entry, tracked).await;
        sup.remove(req.launch);
        return EffectOutcome::ShuttingDown;
    }
    sup.pauses().at(Pause::BeforeStartJob).await;
    // Step 6: the start job.
    let started = start_job(&sup, &req, &identity, r.upgraded, entry.cli_version.clone());
    let seq = match outcome_of(record(&sup, started, false).await) {
        Ok(seq) => seq,
        Err(o) => return o,
    };
    entry.set_committed(CommittedStart {
        seq,
        identity,
        at: sup.now(),
    });
    drop(guard);
    launch_result(&req, LaunchOutcome::Started)
}

/// The thread's agent from a read bounded by 1 s; `None` when not read in time or absent
/// (the reservation job decides the refusal).
async fn thread_agent(sup: &Arc<Supervisor>, thread: ThreadId) -> Option<Agent> {
    super::read_bounded(sup, move |r| r.thread(thread))
        .await
        .flatten()
        .map(|t| t.agent)
}

/// D5 steps 1 to 3 for a spawn in `cwd`: the repository and base commit, the `creating`
/// record, and `git worktree add`. The record, still `creating`, for the reservation; or the
/// op's end: `worktree_failed` (with the record set `uncertain` after a step-3 failure, D7),
/// or a job not recorded.
async fn create_worktree(
    sup: &Arc<Supervisor>,
    req: &LaunchReq,
    cwd: &std::path::Path,
    args: &WorktreeArgs,
) -> Result<WorktreeChanged, EffectOutcome> {
    use super::worktree::{
        WORKTREE_ADD, WORKTREE_RESOLVE, add, creating_in, new_id, place, resolve,
    };
    let failed = |stage: &str, why: &str| {
        tracing::warn!(
            launch = %req.launch,
            stage,
            reason = %diag_line(why),
            "spawn --worktree failed"
        );
        done_code(ErrorCode::WorktreeFailed)
    };
    // Step 1.
    let base_ref = args.base_ref.clone().unwrap_or_else(|| "HEAD".to_owned());
    let deadline = sup.now() + WORKTREE_RESOLVE;
    let (s, dir, b) = (sup.clone(), cwd.to_path_buf(), base_ref.clone());
    let task = sup
        .rt
        .spawn_blocking(move || resolve(&s, &dir, &b, deadline));
    let wait = deadline + Duration::from_secs(1);
    let resolved = match settle_before(|| sup.now(), wait, sup.timer(wait), task)
        .await
        .in_time()
    {
        Some(Ok(Ok(r))) => r,
        Some(Ok(Err(why))) => return Err(failed("resolve", &why)),
        _ => return Err(failed("resolve", "the git run did not return")),
    };
    let id = new_id();
    let Some(base) = sup.cfg.worktree_base.as_deref() else {
        return Err(failed("place", "no worktree base"));
    };
    let path = match place(base, &id) {
        Ok(p) => p.into_os_string().into_string(),
        Err(why) => return Err(failed("place", &why)),
    };
    let Ok(path) = path else {
        return Err(failed("place", "the worktree path is not UTF-8"));
    };
    let creating = WorktreeChanged {
        branch: format!("chaldea/{}", id.0),
        worktree_id: id,
        repo: resolved.repo,
        workspace_id: chaldea_core::launch::workspace_id(&resolved.common_dir),
        path,
        base_ref,
        base_commit: resolved.base_commit,
        owner_thread_id: None,
        created_by: req.caller,
        state: WorktreeState::Creating,
    };
    // Step 2.
    let (r, cid) = (creating.clone(), req.command_id);
    let job: JobOf<bool> = Arc::new(move |tx| creating_in(tx, &r, cid));
    match outcome_of(record(sup, job, false).await)? {
        true => {}
        false => return Err(failed("record", "the worktree id has a record")),
    }
    sup.pauses().at(Pause::WorktreeBeforeAdd).await;
    // Step 3.
    let deadline = sup.now() + WORKTREE_ADD;
    let (s, w) = (sup.clone(), creating.clone());
    let task = sup.rt.spawn_blocking(move || add(&s, &w, deadline));
    let wait = deadline + Duration::from_secs(1);
    let added = match settle_before(|| sup.now(), wait, sup.timer(wait), task)
        .await
        .in_time()
    {
        Some(Ok(r)) => r,
        _ => Err("the git run did not return".to_owned()),
    };
    if let Err(why) = added {
        set_uncertain(sup, &creating.worktree_id, req.command_id).await;
        return Err(failed("add", &why));
    }
    sup.pauses().at(Pause::WorktreeAfterAdd).await;
    Ok(creating)
}

/// D7: the record of `w` set `uncertain` in a job of its own, only while it is `creating`;
/// a job not recorded leaves it to the restart's reconciler.
async fn set_uncertain(sup: &Arc<Supervisor>, w: &chaldea_core::ids::WorktreeId, cid: CommandId) {
    let w2 = w.clone();
    let job: JobOf<bool> =
        Arc::new(move |tx| super::worktree::uncertain_in(tx, &w2, SourceKind::Command, Some(cid)));
    if !matches!(record(sup, job, false).await, Recorded::Done(_)) {
        tracing::warn!(worktree = %w.0, "the worktree's uncertain state was not recorded");
    }
}

fn launch_result(req: &LaunchReq, outcome: LaunchOutcome) -> EffectOutcome {
    EffectOutcome::Done(match req.kind {
        LaunchKind::Spawn { .. } => ok(&SpawnResult {
            thread_id: req.thread,
            launch_id: req.launch,
            input_id: req.input_id,
            outcome,
            worktree: req.worktree.clone(),
        }),
        LaunchKind::Resume { .. } => ok(&ResumeResult {
            launch_id: req.launch,
            input_id: req.input_id,
            outcome,
        }),
    })
}

/// The reservation job (§2.3 step 3). Inserts the slot with its op lock taken before the
/// job's commit can be seen; a refusal or rollback removes it.
#[allow(clippy::type_complexity, reason = "the job's result")]
fn reservation_job(
    sup: &Arc<Supervisor>,
    req: &LaunchReq,
    workspace: Option<chaldea_core::ids::WorkspaceId>,
    created: Option<WorktreeChanged>,
    cli_version: Option<String>,
) -> JobOf<Result<(Reserved, (Arc<LiveLaunch>, OpGuard)), ErrorCode>> {
    let sup2 = sup.clone();
    let thread = req.thread;
    let launch = req.launch;
    let cid = req.command_id;
    let prompt = req.prompt.clone();
    let input_id = req.input_id;
    let caller = req.caller;
    let token =
        TokenService::new_token(&req.hook_token, TokenKind::Hook, Some(thread), Some(launch));
    let secret = req.hook_token.secret.expose().to_owned();
    let agent_row = TokenService::new_token(
        &req.agent_token,
        TokenKind::Agent,
        Some(thread),
        Some(launch),
    );
    let agent_secret = req.agent_token.secret.expose().to_owned();
    let kind = req.kind.clone();
    Arc::new(move |tx: &mut WriteTx<'_>| {
        let mut active = None;
        let (agent, cwd, prev, resume_session, mut job) = match &kind {
            LaunchKind::Spawn {
                agent,
                cwd,
                task,
                parent,
                name,
                ..
            } => {
                if let Some(n) = name
                    && tx.read().name_blocker(n, None)?.is_some()
                {
                    return Err(crate::http::refused(code(ErrorCode::NameActive)));
                }
                let ws = workspace
                    .clone()
                    .ok_or_else(|| refusal("no workspace id"))?;
                // Step 4 of D5: the launch runs at the worktree's root.
                let cwd = created.as_ref().map_or(cwd, |w| &w.path);
                let mut job = ThreadJob::new(
                    thread,
                    *agent,
                    ThreadState::registered(task.is_some()),
                    SourceKind::Command,
                    Some(cid),
                );
                job.push_host(
                    command_key(cid, 0),
                    TypedEvent::ThreadRegistered(ThreadRegistered {
                        thread_id: thread,
                        agent: *agent,
                        cwd: cwd.clone(),
                        workspace_id: ws,
                        parent_thread_id: *parent,
                        role: ThreadRole::Standard,
                        task: task.clone(),
                        name: name.clone(),
                    }),
                );
                if let Some(w) = &created {
                    // This command's `creating` record, set `active` and owned by the thread;
                    // the guard below runs on this transaction's state.
                    let row = tx.read().worktree(&w.worktree_id)?;
                    if !row.is_some_and(|r| super::worktree::created_by(&r.record, caller)) {
                        return Err(crate::http::refused(code(ErrorCode::WorktreeUnavailable)));
                    }
                    let record = WorktreeChanged {
                        state: WorktreeState::Active,
                        owner_thread_id: Some(thread),
                        ..w.clone()
                    };
                    job.push_host(
                        super::worktree::worktree_key(&w.worktree_id, "active"),
                        TypedEvent::WorktreeChanged(record.clone()),
                    );
                    job.flush(tx)?;
                    if !super::worktree::usable(tx, &w.worktree_id)? {
                        return Err(crate::http::refused(code(ErrorCode::WorktreeUnavailable)));
                    }
                    active = Some(record);
                }
                (*agent, cwd.clone(), None, None, job)
            }
            LaunchKind::Resume { expected } => {
                let expected = *expected;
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
                let Some(prev) = r.launch(expected)? else {
                    return Ok(Err(ErrorCode::LaunchChanged));
                };
                if prev.exit_reason.is_none() {
                    return Ok(Err(ErrorCode::LaunchLive));
                }
                // D2, before `death_unconfirmed` so a name conflict raises no
                // `resume_blocked` (supervisor §2.2).
                if let Some(n) = &t.name
                    && r.name_blocker(n, Some(thread))?.is_some()
                {
                    return Err(crate::http::refused(code(ErrorCode::NameActive)));
                }
                let mut job = ThreadJob::new(
                    thread,
                    t.agent,
                    t.state.clone(),
                    SourceKind::Command,
                    Some(cid),
                );
                if !prev.death_confirmed {
                    if !job.raised(AttentionCause::ResumeBlocked) {
                        let key = command_key(cid, 0);
                        job.apply(
                            &key,
                            "resume_blocked",
                            &StateInput::AttentionRaised(AttentionCause::ResumeBlocked),
                            Some(expected),
                        )?;
                        job.flush(tx)?;
                    }
                    return Ok(Err(ErrorCode::DeathUnconfirmed));
                }
                if let Some(w) = &prev.worktree_id
                    && !super::worktree::usable(tx, w)?
                {
                    return Ok(Err(ErrorCode::WorktreeUnavailable));
                }
                let Some(session) = t.session_id.clone() else {
                    return Ok(Err(ErrorCode::NoSession));
                };
                (t.agent, t.cwd.clone(), Some(prev), Some(session), job)
            }
        };
        let Some(caps) = capabilities(agent, sup2.host_os) else {
            return Err(crate::http::refused(code(ErrorCode::AgentUnsupported)));
        };
        let positional_first = caps.first_prompt() == InputEncoding::Positional;
        let lp = plan(&LaunchInput {
            agent,
            host_os: sup2.host_os,
            thread_id: thread,
            launch_id: launch,
            resume_session,
            prompt: prompt.clone().filter(|_| positional_first),
            worktree_id: match &active {
                Some(w) => Some(w.worktree_id.clone()),
                None => prev
                    .as_ref()
                    .and_then(|p: &LaunchRow| p.worktree_id.clone()),
            },
            daemon_env: sup2.daemon_env(),
            key_eq: chaldea_pty_runtime::env_key_eq,
            key_has_prefix: chaldea_pty_runtime::env_key_has_prefix,
            port: sup2.port,
            hook_token: secret.clone(),
            agent_token: agent_secret.clone(),
            claude_settings: sup2.cfg.claude_settings.clone(),
            emitter: sup2.cfg.emitter.clone(),
            daemon_identity: sup2.identity.clone(),
        });
        let rkey = launch_key(launch, "reserved");
        let lid = Some(launch);
        job.push(
            rkey.clone(),
            TypedEvent::LaunchReserved(LaunchReserved {
                launch_id: launch,
                expected_previous: prev.as_ref().map(|p| p.launch_id),
                agent,
                argv_digest: lp.argv_digest.clone(),
                manual: lp.manual,
                worktree_id: lp.worktree_id.clone(),
            }),
            lid,
        );
        job.apply(
            &rkey,
            "reserved",
            &StateInput::Reserved {
                relaunch: prev.is_some(),
            },
            lid,
        )?;
        // Codex's and agy's prompt is their positional argument, `sending` until the start job;
        // Claude's is a queued input the send side writes once the gate opens (send §2.9 D3).
        let positional = input_id.filter(|_| positional_first);
        if let (Some(text), Some(id)) = (&prompt, input_id) {
            let prepared = crate::store::prepare_content(
                text.as_bytes().to_vec(),
                "text/plain; charset=utf-8",
            )
            .map_err(refusal)?;
            job.push_blobs(
                command_key(cid, 1),
                TypedEvent::InputCreated(InputCreated {
                    input_id: id,
                    launch_id: lid,
                    initial_state: if positional.is_some() {
                        InputInitialState::Sending
                    } else {
                        InputInitialState::Queued
                    },
                    text: prepared.content,
                    encoding: caps.first_prompt(),
                    origin: InputOrigin::Cli,
                    created_by: caller,
                }),
                lid,
                prepared.blob.into_iter().collect(),
            );
        }
        job.flush(tx)?;
        tx.token_insert(token.clone())?;
        tx.token_insert(agent_row.clone())?;
        // The slot, its op lock taken, exists before this job's commit is visible.
        let mut entry = LiveLaunch::new(thread, launch, agent, caps, lp.manual, positional);
        entry.cli_version = cli_version.clone().filter(|_| agent == Agent::Claude);
        let entry = Arc::new(entry);
        let guard = entry
            .ops
            .clone()
            .try_lock_owned()
            .map_err(|_| refusal("a new slot's lock is free"))?;
        sup2.live.lock().insert(launch, entry.clone());
        sup2.send_launch(&entry);
        sup2.tail_launch(thread, launch, agent);
        Ok(Ok((
            Reserved {
                agent,
                cwd: PathBuf::from(cwd),
                worktree: active,
                upgraded: lp.upgraded,
                args: lp.args,
                env: lp.env,
            },
            (entry, guard),
        )))
    })
}

/// The start job (§2.3 step 6, `Ok`): `launch_started`, `Spawned`, the positional input
/// `sending → sent` after that seq, and an upgraded Codex launch's `startup_stall`.
fn start_job(
    sup: &Arc<Supervisor>,
    req: &LaunchReq,
    id: &ProcessIdentity,
    upgraded: bool,
    cli_version: Option<String>,
) -> JobOf<u64> {
    let sup2 = sup.clone();
    let thread = req.thread;
    let launch = req.launch;
    let input = req.input_id;
    let id = id.clone();
    Arc::new(move |tx: &mut WriteTx<'_>| {
        sup2.pauses().blocking(Pause::InStartJob);
        let t = thread_row(tx, thread)?;
        let mut job = ThreadJob::new(thread, t.agent, t.state, SourceKind::Process, None);
        let (key, seq) = started_in(tx, &mut job, launch, &id, input, cli_version.clone())?;
        let lid = Some(launch);
        if upgraded && t.agent == Agent::Codex && !job.raised(AttentionCause::StartupStall) {
            job.apply(
                &key,
                "startup_stall",
                &StateInput::AttentionRaised(AttentionCause::StartupStall),
                lid,
            )?;
        }
        job.flush(tx)?;
        Ok(seq)
    })
}

/// `launch_started` from `id`, `Spawned`, then the positional input `sending → sent` with
/// `sent_after_seq` = that event's seq, in `job`'s transaction: the start job's records, and
/// the exit job's when it records a start the start job did not commit. Returns the
/// event's key and seq.
pub(crate) fn started_in(
    tx: &mut WriteTx<'_>,
    job: &mut ThreadJob,
    launch: LaunchId,
    id: &ProcessIdentity,
    input: Option<InputId>,
    cli_version: Option<String>,
) -> Result<(IdempotencyKey, u64), JobError> {
    let key = launch_key(launch, "started");
    let lid = Some(launch);
    job.push(
        key.clone(),
        TypedEvent::LaunchStarted(LaunchStarted {
            launch_id: launch,
            pid: id.pid,
            start_time: id.start_time.clone(),
            pgid_or_job: id.group.clone(),
            cli_version,
        }),
        lid,
    );
    job.apply(&key, "spawned", &StateInput::Spawned, lid)?;
    let appended = job.flush(tx)?;
    let seq = seq_of(&appended, &key)?;
    if let Some(i) = input
        && let Some(row) = tx.read().input(i)?
        && row.state == InputState::Sending
    {
        job.step_input(&key, &row, &InputInput::WriteCompleted, Some(seq), lid)?;
    }
    Ok((key, seq))
}

enum SpawnFailure {
    NeverStarted,
    StartedThenFailed {
        confirmed: bool,
        failed_start: Option<FailedStart>,
        /// The `spawn_failed` evidence when the cleanup is unresolved.
        evidence: Option<LaunchEvidence>,
    },
}

// ---- evidence (`docs/design/supervisor-recovery.md` §2.4) ---------------------------------

/// Each identity of `ids` once, by pid, as `unresolved`.
fn unresolved<'a>(
    ids: impl IntoIterator<Item = &'a ProcessIdentity>,
) -> Vec<chaldea_core::payload::IdentityObservation> {
    let mut out: Vec<chaldea_core::payload::IdentityObservation> = Vec::new();
    for id in ids {
        if !out.iter().any(|o| o.pid == id.pid) {
            out.push(super::prober::observation(id, Observed::Unresolved));
        }
    }
    out
}

/// The `spawn_failed` evidence of a `StartedThenFailed` whose cleanup is unresolved: with an
/// identity, `gone` when the cleanup's kill proved the tree dead, else the identity and the
/// report's survivors, one per pid, `unresolved`; without one, `no_identity` (the leader's)
/// and the report's survivors, `unresolved`.
pub(crate) fn spawn_failed_evidence(
    launch: LaunchId,
    identity: Option<&ProcessIdentity>,
    kill: Option<&KillReport>,
) -> LaunchEvidence {
    let proved = kill.is_some_and(proving);
    let mut unchecked = Vec::new();
    let identities = match identity {
        None => {
            unchecked.push(Unchecked::NoIdentity);
            unresolved(kill.iter().flat_map(|k| k.survivors.iter()))
        }
        Some(id) if proved => vec![super::prober::observation(id, Observed::Gone)],
        Some(id) => {
            unresolved(std::iter::once(id).chain(kill.iter().flat_map(|k| k.survivors.iter())))
        }
    };
    unchecked.push(if proved {
        Unchecked::CleanupUnreleased
    } else {
        Unchecked::TreeUnproven
    });
    LaunchEvidence {
        launch_id: launch,
        source: EvidenceSource::SpawnFailed,
        identities,
        unchecked,
        probe_run: None,
    }
}

/// The `spawn_failed` evidence of a `Session::spawn` that panicked: nothing was returned,
/// so that of a failed start with neither identity nor report, its result not received.
pub(crate) fn spawn_panic_evidence(launch: LaunchId) -> LaunchEvidence {
    let mut e = spawn_failed_evidence(launch, None, None);
    e.unchecked.push(Unchecked::ResultNotReceived);
    e
}

/// The `close` evidence of an owned close that did not prove the tree dead: the kept
/// report's survivors, `unresolved`; `result_not_received` exactly for `NotReceived`.
pub(crate) fn close_evidence(launch: LaunchId, close: &CloseReceipt) -> LaunchEvidence {
    let (report, received) = match close {
        CloseReceipt::InTime(r) => (Some(r), true),
        CloseReceipt::NotReceived(r) => (r.as_ref(), false),
    };
    let mut unchecked = vec![Unchecked::TreeUnproven];
    if !received {
        unchecked.push(Unchecked::ResultNotReceived);
    }
    LaunchEvidence {
        launch_id: launch,
        source: EvidenceSource::Close,
        identities: unresolved(report.iter().flat_map(|r| r.survivors.iter())),
        unchecked,
        probe_run: None,
    }
}

/// §2.3 step 6, the failure branches: `launch_exited { spawn_failed }` and the exit steps.
async fn spawn_failed(
    sup: &Arc<Supervisor>,
    req: &LaunchReq,
    entry: &Arc<LiveLaunch>,
    guard: OpGuard,
    f: SpawnFailure,
) -> EffectOutcome {
    let mut plan = ExitPlan::new(req.thread, req.launch, ExitReason::SpawnFailed);
    match f {
        SpawnFailure::NeverStarted => {
            plan.death_confirmed = true;
            plan.positional = req
                .input_id
                .map(|i| (i, InputInput::Rejected(RejectReason::SpawnFailed)));
        }
        SpawnFailure::StartedThenFailed {
            confirmed,
            failed_start,
            evidence,
        } => {
            plan.death_confirmed = confirmed;
            plan.failed_start = failed_start;
            plan.evidence = evidence;
        }
    }
    plan.sealed = entry.settled();
    let r = record_exit(sup, plan).await;
    drop(guard);
    sup.remove(req.launch);
    match r {
        Ok(_) => launch_result(req, LaunchOutcome::SpawnFailed),
        Err(o) => o,
    }
}

/// Records an exit job (with the nudge) and runs the steps' `after_commit`.
async fn record_exit(sup: &Arc<Supervisor>, plan: ExitPlan) -> Result<(), EffectOutcome> {
    let facts = commit_exit(sup, plan).await?;
    after_commit(sup, facts.as_ref());
    Ok(())
}

/// [`record_exit`]'s job, without the steps' `after_commit`.
async fn commit_exit(
    sup: &Arc<Supervisor>,
    plan: ExitPlan,
) -> Result<Option<ExitFacts>, EffectOutcome> {
    let steps = sup.cfg.exit_steps.clone();
    let job: JobOf<Option<ExitFacts>> = Arc::new(move |tx| exit_in(tx, &steps, &plan));
    outcome_of(record(sup, job, true).await)
}

/// The exit steps' `after_commit`, when the exit job wrote an exit.
fn after_commit(sup: &Supervisor, facts: Option<&ExitFacts>) {
    if let Some(f) = facts {
        for s in &sup.cfg.exit_steps {
            s.after_commit(f);
        }
    }
}

/// `config.on_event`: forwards `Exited` and `WaitFailed` to the launch's exit op without
/// blocking.
fn exit_forwarder(
    sup: &Arc<Supervisor>,
    thread: ThreadId,
    launch: LaunchId,
) -> impl Fn(SessionEvent) + Send + Sync + 'static {
    let weak = Arc::downgrade(sup);
    let rt = sup.rt.clone();
    let fired = AtomicBool::new(false);
    move |e| {
        let exit = match e {
            SessionEvent::Exited(x) => Some(x),
            SessionEvent::WaitFailed(_) => None,
            _ => return,
        };
        if fired.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(sup) = weak.upgrade() {
            rt.spawn(exit_op(sup, thread, launch, exit));
        }
    }
}

// ---- the kill task --------------------------------------------------------------------------

/// A report that proves the tree dead (Commitment #1).
pub(crate) fn proving(r: &KillReport) -> bool {
    r.tree_dead && matches!(r.attempt, KillAttempt::Signalled | KillAttempt::AlreadyDead)
}

/// The kill task's last non-proving `kill_by` report that listed survivors, with its
/// publication instant on the supervisor clock; the mutex is held only for the copy.
pub(crate) type ReportSlot = Arc<std::sync::Mutex<Option<(KillReport, Instant)>>>;

/// A submitted kill task: the instant of its submission, its join handle, the one-shot of its
/// first proving report, and its report slot.
pub(crate) struct KillTask {
    submitted: Instant,
    join: JoinHandle<CloseOutcome>,
    first: oneshot::Receiver<KillReport>,
    slot: ReportSlot,
}

#[cfg(test)]
impl KillTask {
    /// A kill task's parts, for tests of [`await_kill`].
    pub(crate) fn of(
        submitted: Instant,
        join: JoinHandle<CloseOutcome>,
        first: oneshot::Receiver<KillReport>,
    ) -> KillTask {
        KillTask {
            submitted,
            join,
            first,
            slot: ReportSlot::default(),
        }
    }
}

/// Submits the kill task (§2.3 Stop step 4) and reads the clock for its submission.
pub(crate) fn submit_kill(
    sup: &Arc<Supervisor>,
    entry: &LiveLaunch,
    tracked: TrackedSession,
) -> KillTask {
    let (tx, first) = oneshot::channel();
    let s = sup.clone();
    let extra = entry.extra();
    let launch = entry.launch_id;
    let slot = ReportSlot::default();
    let published = slot.clone();
    // The cutoff's origin, read before the task exists, so no task start precedes it.
    let submitted = sup.now();
    sup.pauses().blocking(Pause::KillSubmitted);
    let join = sup
        .rt
        .spawn_blocking(move || kill_task(&s, launch, tracked, &extra, tx, &published));
    KillTask {
        submitted,
        join,
        first,
        slot,
    }
}

fn kill_task(
    sup: &Supervisor,
    launch: LaunchId,
    tracked: TrackedSession,
    extra: &[ProcessIdentity],
    tx: oneshot::Sender<KillReport>,
    slot: &ReportSlot,
) -> CloseOutcome {
    let start = sup.now();
    let kill_end = start + sup.cfg.kill_budget;
    tracing::info!(%launch, ?kill_end, "kill task started");
    sup.pauses().blocking(Pause::KillTaskStart);
    loop {
        let now = sup.now();
        let lock_by = (now + KILL_LOCK_WAIT).min(kill_end);
        let r = tracked.kill_by(extra, sup.real(lock_by), sup.real(kill_end));
        tracing::info!(%launch, ?lock_by, attempt = ?r.attempt, method = %r.method, proved_at = ?r.proved_at, outside = ?r.outside, "kill call");
        if proving(&r) {
            let _ = tx.send(r);
            break;
        }
        let busy = r.is_busy();
        if !r.tree_dead && !r.survivors.is_empty() {
            tracing::warn!(%launch, survivors = ?r.survivors, "kill left survivors");
            sup.pauses().blocking(Pause::KillReportPublish);
            // The publication time is read while the slot is held, so a reader that finds the
            // report finds it published at or before that time.
            let mut published = super::lock(slot);
            *published = Some((r, sup.now()));
        }
        if !(busy && sup.now() < kill_end) {
            break;
        }
    }
    sup.pauses().blocking(Pause::BeforeCloseBy);
    let o = tracked.close_by(extra, sup.real(kill_end), sup.cfg.close_bounds);
    if !o.kill.tree_dead {
        tracing::warn!(%launch, survivors = ?o.kill.survivors, "close left survivors");
    }
    sup.pauses().blocking(Pause::KillTaskEnd);
    o
}

/// What a kill task gave the op by its cutoff.
#[derive(Debug, Default)]
pub(crate) struct Proof {
    pub report: Option<KillReport>,
    pub exit: Option<ChildExit>,
    /// The close's report as the op received it, for `close` evidence.
    pub close: CloseReceipt,
}

/// The report a `close` evidence keeps (`docs/design/supervisor-recovery.md` §2.4).
#[derive(Debug, Clone)]
pub(crate) enum CloseReceipt {
    /// The close's `CloseOutcome.kill`, its join received before the cutoff.
    InTime(KillReport),
    /// The join was not received in time: the last non-proving `kill_by` report the kill
    /// task published before the cutoff, if any.
    NotReceived(Option<KillReport>),
}

impl Default for CloseReceipt {
    fn default() -> Self {
        CloseReceipt::NotReceived(None)
    }
}

/// §2.3 Stop step 5: the one-shot and the join, each through `settle_before` against the
/// kill's submission + 12 s; a value counts only when received before it.
pub(crate) async fn await_kill(sup: &Supervisor, k: KillTask) -> Proof {
    let KillTask {
        submitted,
        join,
        first,
        slot,
    } = k;
    let cutoff = submitted + PROOF_CUTOFF;
    let now = || sup.now();
    let (first, joined) = tokio::join!(
        settle_before(now, cutoff, sup.timer(cutoff), first),
        settle_before(now, cutoff, sup.timer(cutoff), join),
    );
    let first = first.in_time().and_then(Result::ok);
    let joined = match joined {
        Settled::InTime(Ok(o)) => Some(o),
        Settled::InTime(Err(e)) => {
            tracing::error!(error = %e, "kill task panicked");
            None
        }
        Settled::Late(_) | Settled::Elapsed => None,
    };
    let report = first.or_else(|| joined.as_ref().map(|o| o.kill.clone()).filter(proving));
    // Both waits are classified: the slot is read once, without waiting for its lock.
    let close = match &joined {
        Some(o) => CloseReceipt::InTime(o.kill.clone()),
        None => {
            sup.pauses().at(Pause::KillReportRead).await;
            CloseReceipt::NotReceived(
                slot.try_lock()
                    .ok()
                    .and_then(|mut g| g.take_if(|(_, at)| *at < cutoff))
                    .map(|(r, _)| r),
            )
        }
    };
    Proof {
        report,
        exit: joined.and_then(|o| o.exit),
        close,
    }
}

// ---- stop -----------------------------------------------------------------------------------

/// What a stop's effect hands to its op.
#[derive(Debug, Clone, Copy)]
pub(crate) struct StopReq {
    pub command_id: CommandId,
    pub thread: ThreadId,
    pub launch: LaunchId,
    pub request_start: Instant,
}

/// The stop op (design §2.3 "Stop"): `Ok` the stop's result, `Err` an effect outcome
/// (a refusal stored as `Done`, or not recorded).
pub(crate) async fn stop_launch(
    sup: &Arc<Supervisor>,
    req: StopReq,
) -> Result<StopResult, EffectOutcome> {
    let t0 = sup.now();
    let bound = t0 + STOP_LOCK;
    sup.pauses().at(Pause::StopStart).await;
    let entry = sup.entry(req.launch);
    // Step 1: the lock.
    let guard = match &entry {
        Some(e) => match e.lock_before(sup, bound).await {
            Some(g) => Some(g),
            None => return Err(done_code(ErrorCode::LaunchBusy)),
        },
        None => None,
    };
    // Step 2: the re-read.
    let store = sup.store.clone();
    let (thread, launch) = (req.thread, req.launch);
    let wait = sup.real(bound);
    let read = sup
        .rt
        .spawn_blocking(move || store.read(wait, |r| Ok((r.thread(thread)?, r.launch(launch)?))));
    let Some(Ok(Ok((Some(t), Some(l))))) =
        settle_before(|| sup.now(), bound, sup.timer(bound), read)
            .await
            .in_time()
    else {
        return Err(done_code(ErrorCode::LaunchBusy));
    };
    let read_at = sup.now();
    if t.current_launch_id != Some(req.launch) {
        return Err(done_code(ErrorCode::LaunchChanged));
    }
    if l.exit_reason.is_some() {
        if !l.death_confirmed {
            return Err(done_code(ErrorCode::DeathUnconfirmed));
        }
        return Ok(already_exited(req.launch, &l, read_at, req.request_start));
    }
    let (Some(entry), Some(mut guard)) = (entry, guard) else {
        // An open launch with no slot: its op ended without recording; the next start
        // records it.
        return Err(sup.unrecorded_outcome());
    };
    // Step 3: seal, then submit `StopRequested` with the kill in its `on_submit`.
    let Some(tracked) = entry.seal_for_stop(&mut guard) else {
        return Err(sup.unrecorded_outcome());
    };
    sup.pauses().at(Pause::StopAfterSeal).await;
    let (ktx, krx) = oneshot::channel::<KillTask>();
    let s3 = sup.clone();
    let cid = req.command_id;
    let job: crate::http::Job<()> = Box::new(move |tx| {
        s3.pauses().blocking(Pause::InStopRequested);
        stop_requested_in(tx, thread, launch, cid)
    });
    let s4 = sup.clone();
    let e4 = entry.clone();
    let write = write_with(
        &sup.store,
        sup.sink.as_ref(),
        sup.clock(),
        sup.now() + COMPLETION_ATTEMPT,
        job,
        None,
        move || {
            let _ = ktx.send(submit_kill(&s4, &e4, tracked));
        },
    );
    let waits = async {
        match krx.await {
            Ok(k) => await_kill(sup, k).await,
            Err(_) => Proof::default(),
        }
    };
    let (written, proof) = tokio::join!(write, waits);
    if let Err(f) = written {
        tracing::warn!(%launch, failure = ?f, "StopRequested was not committed");
    }
    sup.pauses().at(Pause::StopWritten).await;
    // Step 5: the exit job.
    let mut plan = ExitPlan::new(thread, launch, ExitReason::Stopped);
    plan.stop_first = true;
    plan.death_confirmed = proof.report.is_some();
    if !plan.death_confirmed {
        plan.evidence = Some(close_evidence(launch, &proof.close));
    }
    plan.method = proof.report.as_ref().map(|r| r.method.clone());
    plan.code = proof.exit.and_then(|x| x.code);
    plan.signal = proof.exit.and_then(|x| x.signal);
    plan.sealed = entry.settled();
    let r = record_exit(sup, plan).await;
    drop(guard);
    sup.remove(launch);
    r?;
    let within = proof
        .report
        .as_ref()
        .and_then(|r| r.proved_at)
        .is_some_and(|p| p <= sup.real(req.request_start + STOP_REPORT));
    Ok(StopResult {
        launch_id: launch,
        outcome: StopOutcome::Stopped,
        death_confirmed: proof.report.is_some(),
        confirmed_within_deadline: within,
        exit_code: proof.exit.and_then(|x| x.code),
        signal: proof.exit.and_then(|x| x.signal),
    })
}

impl Supervisor {
    fn unrecorded_outcome(&self) -> EffectOutcome {
        if self.tracker.accepting() {
            EffectOutcome::Unrecorded
        } else {
            EffectOutcome::ShuttingDown
        }
    }
}

/// A plain stop's answer for an exited launch whose death `row` confirms, read at `read_at`
/// for a request that started at `request_start`: confirmed within the deadline only when
/// read by then and not by the owner's assertion, which is not a stop's proof (mvp P-3).
pub(crate) fn already_exited(
    launch: LaunchId,
    row: &LaunchRow,
    read_at: Instant,
    request_start: Instant,
) -> StopResult {
    let asserted = row.death_method.as_deref() == Some(OWNER_ASSERTED);
    StopResult {
        launch_id: launch,
        outcome: StopOutcome::AlreadyExited,
        death_confirmed: true,
        confirmed_within_deadline: !asserted && read_at <= request_start + STOP_REPORT,
        exit_code: None,
        signal: None,
    }
}

/// The stop's own `StopRequested` job: applied only when the launch is current and
/// `running`.
fn stop_requested_in(
    tx: &mut WriteTx<'_>,
    thread: ThreadId,
    launch: LaunchId,
    cid: CommandId,
) -> Result<(), JobError> {
    let t = thread_row(tx, thread)?;
    if t.current_launch_id != Some(launch) || t.state.process != ProcessState::Running {
        return Ok(());
    }
    let mut job = ThreadJob::new(thread, t.agent, t.state, SourceKind::Command, Some(cid));
    let key = launch_key(launch, "stop_requested");
    job.apply(&key, "stop", &StateInput::StopRequested, Some(launch))?;
    job.flush(tx)?;
    Ok(())
}

pub(crate) async fn stop_op(sup: Arc<Supervisor>, req: StopReq) -> EffectOutcome {
    match stop_launch(&sup, req).await {
        Ok(r) => EffectOutcome::Done(ok(&r)),
        Err(o) => o,
    }
}

// ---- natural exit ---------------------------------------------------------------------------

/// The exit op (design §2.3 "Natural exit").
pub(crate) async fn exit_op(
    sup: Arc<Supervisor>,
    thread: ThreadId,
    launch: LaunchId,
    exit: Option<ChildExit>,
) {
    sup.pauses().at(Pause::ExitStart).await;
    let Some(entry) = sup.entry(launch) else {
        return;
    };
    if entry.stop_requested() {
        return;
    }
    sup.pauses().at(Pause::ExitBeforeLock).await;
    let start = sup.now();
    let mut guard = loop {
        if entry.stop_requested() {
            return;
        }
        sup.pauses().at(Pause::ExitRound).await;
        // No round runs past the total: a lock taken after it does not count.
        let round = (sup.now() + EXIT_ROUND).min(start + EXIT_TOTAL);
        if let Some(g) = entry.lock_before(&sup, round).await {
            break g;
        }
        if entry.stop_requested() || sup.entry(launch).is_none() {
            return;
        }
        if sup.now() >= start + EXIT_TOTAL {
            if sup.tracker.accepting() {
                sup.sink
                    .store_fatal(StoreFatal::LaunchUnrecorded { launch_id: launch });
            }
            return;
        }
    };
    if entry.stop_requested() || guard.is_none() {
        return;
    }
    entry.seal(&guard);
    let Some(tracked) = entry.take_session(&mut guard) else {
        return;
    };
    let unwound = UnrecordedOnUnwind { sup: &sup, launch };
    sup.pauses().at(Pause::ExitTookSession).await;
    let k = submit_kill(&sup, &entry, tracked);
    let proof = await_kill(&sup, k).await;
    let mut plan = ExitPlan::new(thread, launch, ExitReason::Exit);
    plan.death_confirmed = proof.report.is_some();
    if !plan.death_confirmed {
        plan.evidence = Some(close_evidence(launch, &proof.close));
    }
    plan.method = proof.report.as_ref().map(|r| r.method.clone());
    plan.code = exit.and_then(|x| x.code);
    plan.signal = exit.and_then(|x| x.signal);
    plan.sealed = entry.settled();
    let r = commit_exit(&sup, plan).await;
    // The exit job answered: an unwind from here on (an exit step's `after_commit`) leaves
    // nothing unrecorded, and an unrecorded answer is reported below.
    drop(unwound);
    if let Ok(f) = &r {
        after_commit(&sup, f.as_ref());
    }
    drop(guard);
    sup.remove(launch);
    if let Err(EffectOutcome::Unrecorded) = r {
        sup.sink
            .store_fatal(StoreFatal::LaunchUnrecorded { launch_id: launch });
    }
}

/// Reports `LaunchUnrecorded` for `launch` when dropped during an unwind while admission is
/// open: an exit op that panics after it took the session and before its exit job answered
/// (when the op drops it) records no exit for it. Once shutdown started, the op ends
/// unreported, as every op shutdown ends does (PR10a1-CL-22).
struct UnrecordedOnUnwind<'a> {
    sup: &'a Supervisor,
    launch: LaunchId,
}

impl Drop for UnrecordedOnUnwind<'_> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            let fatal = StoreFatal::LaunchUnrecorded {
                launch_id: self.launch,
            };
            // A panic leaving a drop during an unwind aborts the process.
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if self.sup.tracker.accepting() {
                    self.sup.sink.store_fatal(fatal);
                }
            }));
        }
    }
}

// ---- late creations and the participant's closes ----------------------------------------------

/// `CloseBounds::default()` scaled to fit `avail` (design §2.9 step 4).
pub(crate) fn scaled(avail: Duration) -> CloseBounds {
    let d = CloseBounds::default();
    let total = d.total().as_secs_f64();
    let k = if total > 0.0 {
        (avail.as_secs_f64() / total).clamp(0.0, 1.0)
    } else {
        0.0
    };
    CloseBounds {
        kill: d.kill.mul_f64(k),
        input: d.input.mul_f64(k),
        close: d.close.mul_f64(k),
        drain: d.drain.mul_f64(k),
        join: d.join.mul_f64(k),
    }
}

/// Seals and closes `tracked` on a blocking task joined until `close_end`, then records its
/// exit by `end` (design §2.9 steps 4–5). `pause` holds the close task before it returns.
pub(crate) async fn close_and_record(
    sup: &Arc<Supervisor>,
    entry: &LiveLaunch,
    tracked: TrackedSession,
    pause: Pause,
) {
    let (close_end, end) = sup.window_or_now();
    entry.add_settled(tracked.seal());
    let identity = tracked.identity().clone();
    let bounds = scaled(close_end.saturating_duration_since(sup.now()));
    let extra = entry.extra();
    let s = sup.clone();
    let join = sup.rt.spawn_blocking(move || {
        let o = tracked.close(&extra, bounds);
        s.pauses().blocking(pause);
        o
    });
    let Some(Ok(o)) = settle_before(|| sup.now(), close_end, sup.timer(close_end), join)
        .await
        .in_time()
    else {
        return;
    };
    if !o.kill.tree_dead {
        tracing::warn!(launch = %entry.launch_id, survivors = ?o.kill.survivors, "shutdown close left survivors");
    }
    let mut plan = ExitPlan::new(entry.thread_id, entry.launch_id, ExitReason::Stopped);
    plan.start = Some((identity, entry.positional, entry.cli_version.clone()));
    plan.stop_first = true;
    plan.death_confirmed = proving(&o.kill);
    plan.method = plan.death_confirmed.then(|| o.kill.method.clone());
    if !plan.death_confirmed {
        plan.evidence = Some(close_evidence(
            entry.launch_id,
            &CloseReceipt::InTime(o.kill.clone()),
        ));
    }
    plan.code = o.exit.and_then(|x| x.code);
    plan.signal = o.exit.and_then(|x| x.signal);
    plan.sealed = entry.settled();
    let steps = sup.cfg.exit_steps.clone();
    let job: crate::http::Job<Option<ExitFacts>> = Box::new(move |tx| exit_in(tx, &steps, &plan));
    let write = write_with(
        &sup.store,
        sup.sink.as_ref(),
        sup.clock(),
        end,
        job,
        None,
        || {},
    );
    if let Some(Ok(f)) = settle_before(|| sup.now(), end, sup.timer(end), write)
        .await
        .in_time()
    {
        after_commit(sup, f.as_ref());
    }
}

/// A creation that returned after admission closed (design §2.9 "Late creations").
async fn late_creation(sup: &Arc<Supervisor>, entry: &LiveLaunch, tracked: TrackedSession) {
    close_and_record(sup, entry, tracked, Pause::LateCloseEnd).await;
}
