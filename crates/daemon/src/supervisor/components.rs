//! `SupervisorComponents` (design §2.9 "Components"): the restart reconcilers, the
//! `Supervisor` with its four handlers, the shutdown participant, the mounts, the tick, and
//! the restart prober (`docs/design/supervisor-recovery.md` §2.3).

use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use chaldea_core::adapter::HostOs;
use chaldea_core::launch::{CLAUDE_SETTINGS_FILE, claude_settings};
use futures_util::future::BoxFuture;

use crate::deadline::settle_before;
use crate::hook::HookSeams;
use crate::http::{CommandRegistry, HttpServer, Mounts};
use crate::lifecycle::{
    BuildCtx, Built, Components, ParticipantEnd, Reconciler, ShutdownParticipant,
    receipts_reconciler,
};
use crate::store::Store;
use crate::transcript::Mode;

use super::commands::{CloseHandler, ResumeHandler, SpawnHandler, StopHandler, TaskSetHandler};
use super::live::LiveMap;
use super::ops::close_and_record;
use super::send::{self, SendSide};
use super::tracker::Tracker;
use super::workspace::GitSlot;
use super::{Pause, Supervisor, SupervisorConfig, Window, adapters, restart, screen};

/// The components `chaldea daemon run` builds by default.
pub struct SupervisorComponents {
    host_os: HostOs,
    cfg: Option<SupervisorConfig>,
    side: Arc<SendSide>,
    sup: Option<Arc<Supervisor>>,
}

impl SupervisorComponents {
    #[must_use]
    pub fn new(host_os: HostOs, mut cfg: SupervisorConfig) -> SupervisorComponents {
        let side = send::install(&mut cfg);
        SupervisorComponents {
            host_os,
            cfg: Some(cfg),
            side,
            sup: None,
        }
    }
}

impl Components for SupervisorComponents {
    fn reconcilers(&mut self, _store: &Store) -> Vec<Reconciler> {
        let steps = self
            .cfg
            .as_ref()
            .map(|c| c.exit_steps.clone())
            .unwrap_or_default();
        vec![
            receipts_reconciler(),
            restart::launches(steps),
            restart::worktrees(),
            restart::buffers(),
        ]
    }

    /// `claude-settings.json` (C1 D3, D18): `claude_settings` with hooks run by this
    /// executable, which is also the program of a Codex launch's hooks (X1 D1).
    fn state_files(&mut self, dir: &Path) -> Result<Vec<(&'static str, Vec<u8>)>, String> {
        let exe = std::env::current_exe()
            .map_err(|e| format!("the daemon's own executable cannot be read: {e}"))?;
        let exe = exe.to_str().ok_or_else(|| {
            format!(
                "the daemon's executable path is not UTF-8: {}",
                exe.display()
            )
        })?;
        let path = dir.join(CLAUDE_SETTINGS_FILE);
        if path.to_str().is_none() {
            return Err(format!(
                "the Claude settings path is not UTF-8: {}",
                path.display()
            ));
        }
        if let Some(cfg) = self.cfg.as_mut() {
            exe.clone_into(&mut cfg.emitter);
        }
        Ok(vec![(
            CLAUDE_SETTINGS_FILE,
            claude_settings(exe, self.host_os),
        )])
    }

    fn build(&mut self, ctx: &BuildCtx) -> Built {
        let mut cfg = self.cfg.take().unwrap_or_default();
        cfg.claude_settings = ctx
            .state_dir
            .join(CLAUDE_SETTINGS_FILE)
            .to_string_lossy()
            .into_owned();
        cfg.worktree_base = super::worktree::base_of(&ctx.state_dir);
        let sup = new_supervisor(
            self.host_os,
            cfg,
            self.side.clone(),
            ctx.store.clone(),
            ctx.sink.clone(),
            ctx.port,
            ctx.instance.clone(),
        );
        self.sup = Some(sup.clone());
        Built {
            mounts: crate::http::mount_pwa(mounts_with(&sup, seams(&sup)), sup.cfg.pwa),
            commands: registry(&sup),
            participants: vec![Box::new(Participant(sup))],
        }
    }

    fn attach(&mut self, server: &HttpServer) {
        let Some(sup) = &self.sup else {
            return;
        };
        let _ = sup.nudge.set(server.revocation_nudge());
        if sup.cfg.tick_task {
            sup.rt.spawn(sup.clone().tick_loop());
        }
        sup.start_send_driver();
        let prober = super::prober::run(sup.clone());
        sup.rt.spawn(async move {
            drop(prober.await);
        });
    }
}

/// A supervisor over `store` on the current runtime.
pub(crate) fn new_supervisor(
    host_os: HostOs,
    cfg: SupervisorConfig,
    send: Arc<SendSide>,
    store: Store,
    sink: Arc<dyn crate::http::LifecycleSink>,
    port: u16,
    instance: String,
) -> Arc<Supervisor> {
    Arc::new(Supervisor {
        host_os,
        store,
        sink,
        port,
        cfg,
        live: LiveMap::default(),
        tracker: Arc::new(Tracker::default()),
        git: Arc::new(GitSlot::default()),
        worktree_git: super::worktree::WorktreeChildren::default(),
        nudge: OnceLock::new(),
        window: OnceLock::new(),
        send,
        rt: tokio::runtime::Handle::current(),
        instance,
        probe_slots: Arc::new(tokio::sync::Semaphore::new(super::PROBE_SLOTS)),
        version_left: super::version::VersionLeft::default(),
        tailers: crate::transcript::Tailers::default(),
        identity: chaldea_pty_runtime::host::current_identity()
            .ok()
            .map(|id| (id.pid, id.start_time)),
    })
}

/// The command registry with the four launch handlers, `task_set`, and the five send
/// handlers.
pub(crate) fn registry(sup: &Arc<Supervisor>) -> CommandRegistry {
    let mut commands = CommandRegistry::mvp();
    commands.register(Box::new(SpawnHandler(sup.clone())));
    commands.register(Box::new(ResumeHandler(sup.clone())));
    commands.register(Box::new(StopHandler(sup.clone())));
    commands.register(Box::new(CloseHandler(sup.clone())));
    commands.register(Box::new(TaskSetHandler));
    send::register(&mut commands, sup);
    commands
}

/// The hook seams of `sup`: the send side's adapter and intake probe, the OS process walk.
pub(crate) fn seams(sup: &Arc<Supervisor>) -> HookSeams {
    HookSeams {
        adapter: Arc::new(send::SupervisorHooks {
            host_os: sup.host_os,
            side: sup.send.clone(),
        }),
        intake: Arc::new(send::SupervisorProbe {
            side: sup.send.clone(),
        }),
        ..HookSeams::mvp()
    }
}

/// The mounts of `sup`'s reads over the given hook seams.
pub(crate) fn mounts_with(sup: &Arc<Supervisor>, seams: HookSeams) -> Mounts {
    Mounts::mvp_with(
        seams,
        vec![
            adapters::mount(sup.host_os),
            screen::mount(Arc::downgrade(sup)),
            crate::attach::mount(Arc::downgrade(sup), sup.cfg.attach.clone()),
        ],
    )
}

/// The shutdown participant (design §2.9 "Shutdown").
pub(crate) struct Participant(pub(crate) Arc<Supervisor>);

impl ShutdownParticipant for Participant {
    fn name(&self) -> &'static str {
        "supervisor"
    }

    fn shutdown(&self, end: Instant) -> BoxFuture<'_, ParticipantEnd> {
        Box::pin(shutdown(self.0.clone(), end))
    }
}

/// The participant's steps; every instant on the supervisor's clock.
pub(crate) async fn shutdown(sup: Arc<Supervisor>, end: Instant) -> ParticipantEnd {
    let t0 = sup.now();
    let r = end.saturating_duration_since(t0);
    let j = (r / 4).min(Duration::from_millis(300));
    let lock_by = t0 + r / 4;
    let close_end = end.checked_sub(j).unwrap_or(end);
    let _ = sup.window.set(Window { close_end, end });
    // Step 1.
    sup.tracker.close_admission();
    // No transcript poll starts once admission is closed.
    sup.tailers.set(Mode::Hold);
    // Step 2, in parallel with steps 3–5.
    let git = git_step(&sup, end);
    let ptys = async {
        // Step 3: the op lock of every published live entry.
        let entries: Vec<_> = sup
            .live
            .all()
            .into_iter()
            .filter(|e| e.published().is_some())
            .collect();
        let locks =
            futures_util::future::join_all(entries.iter().map(|e| e.lock_before(&sup, lock_by)))
                .await;
        // Steps 4–5: each locked slot that still holds a session.
        let closes = entries.iter().zip(locks).filter_map(|(e, g)| {
            let mut g = g?;
            let tracked = e.take_session(&mut g)?;
            let s = sup.clone();
            let e = e.clone();
            Some(async move {
                close_and_record(&s, &e, tracked, Pause::ShutdownCloseEnd).await;
                drop(g);
            })
        });
        futures_util::future::join_all(closes).await;
    };
    // After the exits are recorded, each transcript tailer makes its final read, joined
    // within the budget so none holds a store reader once the store shuts down.
    let ptys_then_tails = async {
        let left = TailsLeft(&sup);
        ptys.await;
        sup.tailers.set(Mode::Final);
        #[cfg(test)]
        sup.pauses().at(Pause::ShutdownTailJoin).await;
        let joined = futures_util::future::join_all(sup.tailers.tasks());
        let in_time = settle_before(|| sup.now(), end, sup.timer(end), joined)
            .await
            .in_time()
            .is_some();
        if !in_time {
            sup.tailers.set(Mode::Stop);
            let launches = sup.tailers.launches();
            tracing::warn!(
                ?launches,
                "a transcript tailer did not end within the shutdown budget; its final read's continuity is unverified"
            );
        }
        // Joined, or the tailers left are logged above.
        std::mem::forget(left);
        in_time
    };
    let ((), tails_ended) = tokio::join!(git, ptys_then_tails);
    // Step 6.
    if sup.tracker.empty_before(end).await && tails_ended {
        ParticipantEnd::Clean
    } else {
        ParticipantEnd::LeftRunning
    }
}

/// Dropped with the participant cut at its end before it joined the transcript tailers: the
/// tailers are stopped, and the launches whose tailers are left are logged as unverified,
/// since their final reads may never run.
struct TailsLeft<'a>(&'a Supervisor);

impl Drop for TailsLeft<'_> {
    fn drop(&mut self) {
        // The launches as cut: a stopped tailer leaves the list without its final read.
        let launches = self.0.tailers.launches();
        self.0.tailers.set(Mode::Stop);
        #[cfg(test)]
        self.0.pauses().blocking(super::Pause::TailsLeftStopped);
        if launches.is_empty() {
            return;
        }
        tracing::warn!(
            ?launches,
            "the shutdown participant was cut before the transcript tailers' final reads; their continuity is unverified"
        );
        #[cfg(test)]
        self.0
            .tailers
            .abandoned_unverified
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
}

/// Step 2: rounds until the lease is free and `left` is empty, or until `end`.
async fn git_step(sup: &Arc<Supervisor>, end: Instant) {
    loop {
        let changed = sup.git.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        let git = sup.git.clone();
        let s = sup.clone();
        let reap = sup.rt.spawn_blocking(move || {
            s.pauses().blocking(Pause::GitShutdownReap);
            git.reap_left();
            s.version_left.reap();
            s.worktree_git.reap_left();
            git.idle() && s.version_left.is_empty() && s.worktree_git.idle()
        });
        // A reap that answers after `end` is not waited for: the step ends with it.
        let Some(reaped) = settle_before(|| sup.now(), end, sup.timer(end), reap)
            .await
            .in_time()
        else {
            return;
        };
        let reaped = reaped.unwrap_or(false);
        sup.pauses().at(Pause::GitShutdownRead).await;
        if reaped {
            return;
        }
        let now = sup.now();
        if now >= end {
            return;
        }
        let wake = (now + Duration::from_millis(10)).min(end);
        let _ = settle_before(|| sup.now(), wake, sup.timer(wake), changed).await;
    }
}

impl Supervisor {
    /// The participant's `(close_end, end)`, or two seconds from now when it has not run.
    pub(crate) fn window_or_now(&self) -> (Instant, Instant) {
        self.window.get().map_or_else(
            || {
                let end = self.now() + Duration::from_secs(2);
                (end - Duration::from_millis(300), end)
            },
            |w| (w.close_end, w.end),
        )
    }

    /// The daemon environment a launch's environment is built from.
    pub(crate) fn daemon_env(&self) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
        self.cfg
            .env
            .clone()
            .unwrap_or_else(|| std::env::vars_os().collect())
    }

    /// The program and its leading arguments for `agent`: the configured one, else
    /// `claude`, `codex`, or `agy` resolved on the daemon's own `PATH` to an absolute path (Codex
    /// through an npm shim's native binary on Windows, `docs/design/x2a-windows-spawn.md`
    /// D2).
    pub(crate) fn program(
        &self,
        agent: chaldea_core::ids::Agent,
    ) -> Result<Vec<std::ffi::OsString>, chaldea_pty_runtime::host::LookupError> {
        use chaldea_pty_runtime::host::{LookupError, find_agent_program, find_codex};
        let name = match agent {
            chaldea_core::ids::Agent::Claude => "claude",
            chaldea_core::ids::Agent::Codex => "codex",
            chaldea_core::ids::Agent::Agy => "agy",
        };
        if let Some(f) = &self.cfg.program {
            return f(agent).ok_or(LookupError {
                name,
                missing: Vec::new(),
            });
        }
        let path = std::env::var_os("PATH").unwrap_or_default();
        let path = match agent {
            chaldea_core::ids::Agent::Claude | chaldea_core::ids::Agent::Agy => {
                find_agent_program(name, &path)
            }
            chaldea_core::ids::Agent::Codex => find_codex(&path),
        }?;
        tracing::info!(program = %path.display(), "resolved the agent program");
        Ok(vec![path.into_os_string()])
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use chaldea_core::adapter::HostOs;
    use chaldea_pty_runtime::fake::FakePty;

    use super::SupervisorComponents;
    use crate::lifecycle::{BuildCtx, Components};
    use crate::supervisor::tests::support::TestStore;
    use crate::supervisor::tests::support::http::{RecordingSink, SkewClock};
    use crate::supervisor::tests::{Pauser, config};

    /// `build` sets the worktree base: `<canonical state_dir>/wt` when the state directory
    /// resolves, none when it does not (no fallback to the path as given).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn build_sets_the_worktree_base() {
        let root = tempfile::tempdir().unwrap();
        let canonical = std::fs::canonicalize(root.path()).unwrap();
        let resolved = chaldea_pty_runtime::host::child_path(&canonical).unwrap();
        let store = TestStore::new();
        for (dir, want) in [
            (root.path().to_path_buf(), Some(resolved.join("wt"))),
            (root.path().join("missing"), None),
        ] {
            let pty = Arc::new(FakePty::new());
            let clock = Arc::new(SkewClock::default());
            let pauses = Arc::new(Pauser::default());
            let mut c = SupervisorComponents::new(HostOs::Macos, config(&pty, &clock, &pauses));
            let _built = c.build(&BuildCtx {
                store: store.store().clone(),
                gate: crate::lifecycle::test_gate(),
                sink: Arc::new(RecordingSink::default()),
                port: 0,
                state_dir: dir.clone(),
                instance: uuid::Uuid::new_v4().to_string(),
            });
            let sup = c.sup.as_ref().unwrap();
            assert_eq!(sup.cfg.worktree_base, want, "{}", dir.display());
        }
    }
}
