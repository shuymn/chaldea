//! The `chaldea` binary's library (docs/design/daemon-lifecycle.md §2.2): [`dispatch`] is its
//! single entry. It decides `hook-emit` and `hook-emit-agy` first, before any process setup
//! (hook-ingest §1, §2.13), and runs the emitter there; every other command gets process setup
//! once, argument parsing whose errors go through the redacting `diag`, the daemon's process
//! entry, and an exit through `std::process::exit` on every path.

mod agent_cmd;
mod args;
mod client;
mod daemon_cmd;
mod hook_emit;
mod open;
mod poll;

#[doc(hidden)]
pub use hook_emit::Stall;

use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::{Duration, Instant};

use chaldea_daemon::lifecycle::{self, Components, ExitCode, FailReason, diag};
use chaldea_pty_runtime::host::{self, LaunchctlOutput, ReadyArg};
use clap::Parser;

use crate::args::{Cli, Command, DaemonCommand};

/// How long [`dispatch`] waits for the log queue before exiting.
const FINAL_FLUSH: Duration = Duration::from_millis(100);

/// Test seams of the binary tests' fault entry: `dispatch` passes none. Never set by `main`.
#[doc(hidden)]
#[derive(Default)]
#[allow(
    clippy::type_complexity,
    reason = "test seams named for what they replace"
)]
pub struct Seams {
    /// `daemon run`'s components instead of `SupervisorComponents`.
    pub components: Option<Box<dyn FnOnce() -> Box<dyn Components>>>,
    /// The starter's `launchctl` instead of `host::launchctl`.
    pub launchctl: Option<Box<dyn Fn(&[&OsStr], Instant) -> std::io::Result<LaunchctlOutput>>>,
    /// The launchd label prefix instead of `dev.chaldea.daemon.`.
    pub label_prefix: Option<String>,
    /// Runs once `daemon stop` sent its request, before it waits for completion.
    pub after_stop_sent: Option<Box<dyn FnOnce()>>,
    /// Runs in a detached child at step 1, before it opens its readiness writer.
    pub before_ready: Option<Box<dyn FnOnce() + Send>>,
    /// Runs once `daemon start` read a verdict line (after the launchd job's removal), before
    /// it acts on it.
    pub after_verdict: Option<Box<dyn Fn()>>,
    /// Runs once `daemon start`'s serving check got its 200, before its last discovery, with
    /// the start's cutoff; returns the cutoff from then on (a test brings it forward to now).
    pub after_answer: Option<Box<dyn Fn(Instant) -> Instant>>,
    /// Receives what the discovery after the serving check's 200 found.
    pub after_recheck: Option<Box<dyn Fn(&lifecycle::Discovery)>>,
    /// Receives what each discovery of `daemon start`'s serving check found.
    pub on_discovery: Option<Box<dyn Fn(&lifecycle::Discovery)>>,
    /// The deadline of `daemon start` and `daemon stop` instead of the design's 15 s: a test
    /// whose own steps run while the command waits holds it far longer than those steps'
    /// watchdogs, so only the test ends the wait.
    pub deadline: Option<Duration>,
    /// Runs once `daemon start` read the end of its readiness channel without a verdict,
    /// before its follow-up, with the start's cutoff; returns the follow-up's cutoff.
    pub after_eof: Option<Box<dyn Fn(Instant) -> Instant>>,
    /// Receives the exit code just before the process exits.
    pub on_exit: Option<Box<dyn FnOnce(i32)>>,
    /// `daemon run`'s OS name instead of `std::env::consts::OS`.
    pub host_os: Option<String>,
    /// `open`'s browser launcher instead of `host::open_url`.
    pub launcher: Option<Box<dyn Fn(&str) -> std::io::Result<()>>>,
    /// Runs before the state directory is resolved and before an agent command reads the
    /// owner token file, with which one is about to run.
    pub on_credential: Option<Box<dyn Fn(Credential)>>,
}

/// A credential step [`Seams::on_credential`] observes.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Credential {
    StateDir,
    OwnerToken,
}

/// The `chaldea` process from its arguments (`argv[0]` first) to its exit; `main` is this one
/// call, with [`Stall::Off`].
///
/// `hook-emit` and `hook-emit-agy` are decided first, before process setup, the runtime, or
/// any configuration (hook-ingest §2.13, mvp §3 "Single binary"): the emitter runs there,
/// exits 0, and prints nothing. `stall` is the emitter's test seam; only the test binary `hook_emit_stall`
/// passes anything but [`Stall::Off`].
pub fn dispatch(args: &[OsString], stall: Stall) -> ! {
    dispatch_with(args, stall, Seams::default())
}

/// [`dispatch`] with test seams (the binary tests' fault entry).
#[doc(hidden)]
pub fn dispatch_with(args: &[OsString], stall: Stall, mut seams: Seams) -> ! {
    if args.get(1).is_some_and(|a| a == "hook-emit") {
        hook_emit::main(args, stall);
    }
    if args.get(1).is_some_and(|a| a == "hook-emit-agy") {
        hook_emit::main_agy(stall);
    }
    // The launchd job's process forks the daemon while it has one thread (design §2.2), and
    // only for a usable invocation: an invalid one exits 2 from this process, and one in a
    // launch context (`docs/design/o1-orchestration.md` D1) is refused by `command` unforked.
    let fork_error = if from_launchd(args)
        && parse(args).is_ok_and(|cli| usable(&cli))
        && !agent_cmd::in_launch_context()
    {
        host::leave_launchd_job().err()
    } else {
        None
    };
    lifecycle::prepare_process();
    let code = match parse(args) {
        Err(e) => usage_error(&e),
        Ok(cli) => match fork_error {
            Some(e) => fork_failed(&cli, &e),
            None => catch_unwind(AssertUnwindSafe(|| command(cli, &mut seams)))
                .unwrap_or(ExitCode::Failed)
                .code(),
        },
    };
    lifecycle::flush_process_log(FINAL_FLUSH);
    let _ = std::io::stdout().flush();
    if let Some(record) = seams.on_exit.take() {
        record(code);
    }
    std::process::exit(code);
}

/// `argv[1..4]` is exactly `daemon run --from-launchd`, the shape the starter writes.
fn from_launchd(args: &[OsString]) -> bool {
    args.len() >= 4 && args[1] == "daemon" && args[2] == "run" && args[3] == "--from-launchd"
}

/// Whether `cli` passes the checks `daemon run` makes before it starts (its readiness channel).
fn usable(cli: &Cli) -> bool {
    match &cli.command {
        Command::Daemon {
            command:
                DaemonCommand::Run {
                    detached_child,
                    ready,
                    ..
                },
        } => daemon_cmd::ready_channel_arg(*detached_child, ready.as_deref()).is_ok(),
        _ => true,
    }
}

/// The job's process could not fork: it reports on the readiness channel itself.
fn fork_failed(cli: &Cli, e: &std::io::Error) -> i32 {
    let message = format!("fork failed: {e}");
    if let Command::Daemon {
        command: DaemonCommand::Run {
            ready: Some(ready), ..
        },
    } = &cli.command
        && let Ok(arg) = ReadyArg::parse(ready)
        && let Ok(mut w) = host::ready_writer(&arg)
    {
        let _ = w.write_line(&lifecycle::early_fail_line(FailReason::Internal, &message));
        w.close();
    }
    let _ = writeln!(std::io::stderr(), "chaldea: {}", diag(&message));
    ExitCode::Failed.code()
}
fn parse(args: &[OsString]) -> Result<Cli, clap::Error> {
    let cli = Cli::try_parse_from(args)?;
    if let Command::Wait {
        input: Some(_),
        until: Some(u),
        ..
    } = &cli.command
        && !matches!(u, args::Until::Idle | args::Until::Task)
    {
        use clap::CommandFactory;
        return Err(Cli::command().error(
            clap::error::ErrorKind::ArgumentConflict,
            "`--input` waits for `--until idle` or `--until task` only",
        ));
    }
    Ok(cli)
}

/// The command `args` (the program name first) parse as, in its `Debug` form, or clap's
/// message (help included) when they do not parse as a command; runs nothing (the documented
/// examples' check).
///
/// # Errors
///
/// Clap's rendered message.
#[doc(hidden)]
pub fn check_args(args: &[OsString]) -> Result<String, String> {
    parse(args)
        .map(|cli| format!("{:?}", cli.command))
        .map_err(|e| e.render().to_string())
}

/// Prints a `clap::Error` through `diag` (stdout for `--help` and `--version`) and returns its
/// exit code.
fn usage_error(e: &clap::Error) -> i32 {
    let text = diag(&e.render().to_string());
    if e.use_stderr() {
        let _ = std::io::stderr().write_all(text.as_bytes());
    } else {
        let _ = std::io::stdout().write_all(text.as_bytes());
    }
    e.exit_code()
}

fn fail(msg: &str) -> ExitCode {
    fail_with(ExitCode::Failed, msg)
}

fn fail_with(code: ExitCode, msg: &str) -> ExitCode {
    let _ = writeln!(std::io::stderr(), "chaldea: {}", diag(msg));
    code
}

fn command(cli: Cli, seams: &mut Seams) -> ExitCode {
    let parsed = match verb(cli.command) {
        Ok(v) => match v.read_prompt_file(&mut std::io::stderr()) {
            Ok(v) => Ok(v),
            Err(code) => return code,
        },
        Err(c) => Err(c),
    };
    // Before the state directory, whose resolution can fail on its own (design §2.10 step 1).
    if !cfg!(target_os = "macos")
        && matches!(
            parsed.as_ref().map_err(|c| &**c),
            Err(Command::Daemon {
                command: DaemonCommand::Start { launchd: true, .. }
            })
        )
    {
        return fail_with(ExitCode::Usage, "--launchd is available on macOS only");
    }
    // The launch context first (`docs/design/o1-orchestration.md` D1): its commands never
    // resolve the state directory or read the owner token file.
    let launch = match agent_cmd::launch_context() {
        Ok(l) => l,
        Err(m) => return fail(&m),
    };
    if let Some(creds) = launch {
        return match parsed {
            Ok(v) => agent_cmd::run(&agent_cmd::Conn::Agent(creds), v),
            Err(_) => fail(
                "`chaldea daemon` and `chaldea open` are not available inside a launched agent \
                 (CHALDEA_AGENT_TOKEN, CHALDEA_THREAD_ID, or CHALDEA_URL is set)",
            ),
        };
    }
    if let Some(f) = &seams.on_credential {
        f(Credential::StateDir);
    }
    let state_dir = match lifecycle::resolve_state_dir(cli.state_dir) {
        Ok(d) => d,
        Err(e) => return fail(&format!("the state directory cannot be resolved: {e}")),
    };
    match parsed.map_err(|c| *c) {
        Ok(v) => agent_cmd::run(
            &agent_cmd::Conn::Owner {
                dir: state_dir,
                on_credential: seams.on_credential.as_deref(),
            },
            v,
        ),
        Err(Command::Daemon {
            command:
                DaemonCommand::Run {
                    port,
                    from_launchd,
                    detached_child,
                    ready,
                },
        }) => daemon_cmd::run(
            state_dir,
            &daemon_cmd::RunArgs {
                port,
                from_launchd,
                detached_child,
                ready,
            },
            seams,
        ),
        Err(Command::Daemon {
            command: DaemonCommand::Start { port, launchd },
        }) => daemon_cmd::start(&state_dir, port, launchd, seams),
        Err(Command::Daemon {
            command: DaemonCommand::Stop,
        }) => daemon_cmd::stop(&state_dir, seams),
        Err(Command::Open { print_url }) => open::run(
            &state_dir,
            print_url,
            seams.launcher.as_deref().unwrap_or(&host::open_url),
        ),
        Err(_) => ExitCode::Failed,
    }
}

/// The agent command `c` is, or `c` itself for `daemon` and `open`.
fn verb(c: Command) -> Result<agent_cmd::Verb, Box<Command>> {
    Ok(match c {
        c @ (Command::Daemon { .. } | Command::Open { .. }) => return Err(Box::new(c)),
        Command::Spawn {
            agent,
            cwd,
            prompt,
            prompt_file,
            task,
            worktree,
            base,
            name,
            command_id,
        } => agent_cmd::Verb::Spawn {
            agent: agent.into(),
            cwd,
            prompt: agent_cmd::Prompt::of(prompt, prompt_file),
            task,
            worktree: worktree.then_some(chaldea_core::command::WorktreeArgs { base_ref: base }),
            name,
            command_id,
        },
        Command::Resume {
            thread,
            prompt,
            prompt_file,
            launch,
        } => agent_cmd::Verb::Resume {
            thread,
            prompt: agent_cmd::Prompt::of(prompt, prompt_file),
            launch,
        },
        Command::Send {
            thread,
            text,
            prompt_file,
            command_id,
        } => agent_cmd::Verb::Send {
            thread,
            text: agent_cmd::Prompt::of(text, prompt_file)
                .unwrap_or(agent_cmd::Prompt::Text(String::new())),
            command_id,
        },
        Command::Ready {
            thread,
            launch,
            dismiss_card,
        } => agent_cmd::Verb::Ready {
            thread,
            launch,
            dismiss: dismiss_card,
        },
        Command::Key {
            thread,
            keys,
            approval,
            launch,
        } => agent_cmd::Verb::Key {
            thread,
            keys,
            approval,
            launch,
        },
        Command::Input {
            command: args::InputCommand::Resolve { input, outcome },
        } => agent_cmd::Verb::InputResolve {
            input,
            delivered: outcome == args::Resolution::Delivered,
        },
        Command::Input {
            command: args::InputCommand::Cancel { input },
        } => agent_cmd::Verb::InputCancel { input },
        Command::Stop {
            thread,
            assume_dead,
            launch,
        } => agent_cmd::Verb::Stop {
            thread,
            launch,
            assume_dead,
        },
        Command::Close {
            thread,
            stop,
            launch,
        } => agent_cmd::Verb::Close {
            thread,
            stop,
            launch,
        },
        Command::Inspect { thread, json } => agent_cmd::Verb::Inspect { thread, json },
        Command::Task {
            command:
                args::TaskCommand::Set {
                    state,
                    summary,
                    thread,
                },
        } => agent_cmd::Verb::TaskSet {
            thread,
            to: state.into(),
            summary,
        },
        Command::Wait {
            thread,
            until,
            input,
            timeout,
        } => agent_cmd::Verb::Wait {
            thread,
            until: until.unwrap_or(if input.is_some() {
                agent_cmd::Until::Idle
            } else {
                agent_cmd::Until::Exited
            }),
            input,
            timeout,
        },
    })
}
