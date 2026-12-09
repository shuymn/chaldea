//! The command line (docs/design/daemon-lifecycle.md §2.2, D14).

use std::ffi::OsString;
use std::path::PathBuf;
use std::time::Duration;

use chaldea_core::ids::{Agent, CommandId, InputId, LaunchId, ThreadId, ThreadName};
use chaldea_core::state::TaskState;
use clap::{Parser, Subcommand};

pub use crate::agent_cmd::{ThreadRef, Until};

/// Chaldea: a PTY-launched AI coding agent client and control plane.
#[derive(Debug, Parser)]
#[command(name = "chaldea", version)]
pub struct Cli {
    /// The state directory (else `CHALDEA_STATE_DIR`, else `$HOME/.chaldea`, or
    /// `%LOCALAPPDATA%\Chaldea` on Windows).
    #[arg(long, global = true, value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Run, start, or stop the daemon.
    Daemon {
        #[command(subcommand)]
        command: DaemonCommand,
    },
    /// Open the pairing page in the browser.
    Open {
        /// Print the pairing URL instead of opening it.
        #[arg(long)]
        print_url: bool,
    },
    /// Start an agent CLI in a new thread.
    Spawn {
        /// The agent CLI.
        #[arg(long, value_enum)]
        agent: AgentArg,
        /// Its working directory (else the current one).
        #[arg(long, value_name = "PATH")]
        cwd: Option<PathBuf>,
        /// A first prompt: Codex's positional argument, or a queued input Claude is sent once
        /// it is ready.
        #[arg(long, conflicts_with = "prompt_file")]
        prompt: Option<String>,
        /// The first prompt as this file's exact bytes (UTF-8), read before any request.
        #[arg(long, value_name = "PATH")]
        prompt_file: Option<PathBuf>,
        /// The thread's task.
        #[arg(long)]
        task: Option<String>,
        /// Run the agent in a new git worktree of the working directory's repository, on
        /// branch `chaldea/<id>` under the state directory's `wt`. May take up to about three
        /// minutes; if it ends without an outcome, find the thread and the worktree in
        /// `GET /api/threads` and `GET /api/worktrees`.
        #[arg(long)]
        worktree: bool,
        /// The commit the worktree's branch starts at (else `HEAD`).
        #[arg(long, value_name = "REF", requires = "worktree")]
        base: Option<String>,
        /// Name the thread ([a-z0-9][a-z0-9_-]{0,63}; owner only). Refused while another
        /// thread of the name is live; `send`, `ready`, `wait`, `inspect`, and `stop` then
        /// take `@<name>` for its id.
        #[arg(long)]
        name: Option<ThreadName>,
        /// The command's id (a UUID), sent on every attempt instead of a new one: a rerun with
        /// the same id and arguments replays the first run's result, and one with other
        /// arguments is refused with `conflict`.
        #[arg(long, value_name = "UUID", value_parser = crate::agent_cmd::command_id)]
        command_id: Option<CommandId>,
    },
    /// Start a thread's agent CLI again on its session.
    Resume {
        #[arg(value_parser = crate::agent_cmd::thread_id)]
        thread: ThreadId,
        /// A first prompt: Codex's positional argument, or a queued input Claude is sent once
        /// it is ready.
        #[arg(long, conflicts_with = "prompt_file")]
        prompt: Option<String>,
        /// The first prompt as this file's exact bytes (UTF-8), read before any request.
        #[arg(long, value_name = "PATH")]
        prompt_file: Option<PathBuf>,
        /// Resume only if this exited launch is still the thread's current launch (else
        /// nothing is done and the command exits 1); without it, the current launch is read
        /// first.
        #[arg(long, value_parser = crate::agent_cmd::launch_id)]
        launch: Option<LaunchId>,
    },
    /// Queue a prompt for a thread's agent CLI; it is written once the CLI is ready.
    ///
    /// Prints the input and its state. A prompt written and not confirmed by the CLI is shown
    /// `unconfirmed` and never sent again.
    Send {
        #[arg(value_parser = crate::agent_cmd::thread_ref)]
        thread: ThreadRef,
        /// The prompt.
        #[arg(
            required_unless_present = "prompt_file",
            conflicts_with = "prompt_file"
        )]
        text: Option<String>,
        /// The prompt as this file's exact bytes (UTF-8), read before any request.
        #[arg(long, value_name = "PATH")]
        prompt_file: Option<PathBuf>,
        /// The command's id (a UUID), sent on every attempt instead of a new one: a rerun with
        /// the same id and arguments replays the first run's result, and one with other
        /// arguments is refused with `conflict`.
        #[arg(long, value_name = "UUID", value_parser = crate::agent_cmd::command_id)]
        command_id: Option<CommandId>,
    },
    /// Assert that a thread's agent CLI is idle with an empty composer, so a queued prompt
    /// may be written.
    ///
    /// Refused (exit 1, nothing done) while a permission card of the launch is open. When
    /// the terminal shows no dialog any more, name every open card with `--dismiss-card` (and
    /// the launch with `--launch`): the cards are closed and the assertion recorded together.
    Ready {
        #[arg(value_parser = crate::agent_cmd::thread_ref)]
        thread: ThreadRef,
        /// Act only if this is still the thread's current launch (else nothing is done and
        /// the command exits 1); without it, the current launch is read first.
        #[arg(long, value_parser = crate::agent_cmd::launch_id)]
        launch: Option<LaunchId>,
        /// An open card of the launch whose dialog is gone; repeat it for each open card.
        #[arg(long = "dismiss-card", value_parser = crate::agent_cmd::approval_id, requires = "launch")]
        dismiss_card: Vec<chaldea_core::ids::ApprovalId>,
    },
    /// Write keys to a thread's agent CLI: enter, escape, tab, backspace, ctrl_c, up, down,
    /// left, right, or one printable character.
    Key {
        #[arg(value_parser = crate::agent_cmd::thread_id)]
        thread: ThreadId,
        #[arg(required = true, value_parser = crate::agent_cmd::key_token)]
        keys: Vec<chaldea_core::input::key::KeyToken>,
        /// Answer this approval card: navigation keys, then at most one deciding key, last.
        #[arg(long, value_parser = crate::agent_cmd::approval_id)]
        approval: Option<chaldea_core::ids::ApprovalId>,
        /// Act only if this is still the thread's current launch (else nothing is done and
        /// the command exits 1); without it, the current launch is read first.
        #[arg(long, value_parser = crate::agent_cmd::launch_id)]
        launch: Option<LaunchId>,
    },
    /// Resolve or cancel an input.
    Input {
        #[command(subcommand)]
        command: InputCommand,
    },
    /// Stop a thread's agent CLI and its process tree.
    ///
    /// Exits 0 when the tree's end was confirmed within 5 s of the stop request the daemon
    /// accepted, 4 when it was confirmed later, and 1 when it could not be confirmed. A
    /// request retried after a refused attempt counts from the attempt the daemon accepted.
    ///
    /// With `--launch` alone, the stop is done only if that launch is still the thread's
    /// current launch (else nothing is done and the command exits 1).
    ///
    /// With `--assume-dead`, an exited launch whose end could not be confirmed: without
    /// `--launch`, print what was checked of the current launch and send nothing (exit 0, or
    /// 1 when the history could not be read completely); with `--launch`, confirm as the
    /// owner that its processes ended (exit 0).
    Stop {
        #[arg(value_parser = crate::agent_cmd::thread_ref)]
        thread: ThreadRef,
        /// Review, or with `--launch` confirm, the end of the current launch's processes.
        #[arg(long)]
        assume_dead: bool,
        /// The current launch's id: the launch to stop, or the one the confirmation names.
        #[arg(long, value_parser = crate::agent_cmd::launch_id)]
        launch: Option<LaunchId>,
    },
    /// Close a thread whose agent CLI has ended.
    Close {
        #[arg(value_parser = crate::agent_cmd::thread_id)]
        thread: ThreadId,
        /// Stop a running agent CLI first.
        #[arg(long)]
        stop: bool,
        /// Act only if this is still the thread's current launch (else nothing is done and
        /// the command exits 1); without it, the current launch is read first.
        #[arg(long, value_parser = crate::agent_cmd::launch_id)]
        launch: Option<LaunchId>,
    },
    /// Show a thread's state, attention, launch, session, inputs, open cards, recent events,
    /// and live screen.
    ///
    /// Exits 0 when the thread's state was read (a missing screen included), 1 when it could
    /// not be read, and 4 when its summary read did not finish in time.
    Inspect {
        #[arg(value_parser = crate::agent_cmd::thread_ref)]
        thread: ThreadRef,
        /// Print one JSON object (`InspectOutput`).
        #[arg(long)]
        json: bool,
    },
    /// Report a thread's task state, with a summary of the outcome.
    Task {
        #[command(subcommand)]
        command: TaskCommand,
    },
    /// Wait until a thread's process exits, its turn is idle, it needs attention or its
    /// owner, its task reached an outcome, or the turn an input started ended.
    ///
    /// `--until task` prints the summary with `task_summary`, the report of the last
    /// `chaldea task set`, when the task reached an outcome; it exits 1 when the state was
    /// seen but its report could not be read. With `--input`, it passes over a report made
    /// before that input and waits for a later one.
    Wait {
        #[arg(value_parser = crate::agent_cmd::thread_ref)]
        thread: ThreadRef,
        /// The condition (default `exited`; with `--input`, `idle` by default, or `task`).
        #[arg(long, value_enum)]
        until: Option<Until>,
        /// The input `chaldea send` printed: wait until it is acknowledged and its turn ended,
        /// or with `--until task`, for a task report made after it.
        #[arg(long, value_parser = crate::agent_cmd::input_id)]
        input: Option<InputId>,
        /// How long to wait, such as 30s, 10m, or 500ms.
        #[arg(long, value_parser = crate::agent_cmd::duration, default_value = "10m")]
        timeout: Duration,
    },
}

/// `chaldea input`.
#[derive(Debug, Subcommand)]
pub enum InputCommand {
    /// Record what became of an `unconfirmed` input.
    Resolve {
        #[arg(value_parser = crate::agent_cmd::input_id)]
        input: chaldea_core::ids::InputId,
        /// Whether the CLI received it.
        #[arg(long, value_enum)]
        outcome: Resolution,
    },
    /// Cancel a `queued` input.
    Cancel {
        #[arg(value_parser = crate::agent_cmd::input_id)]
        input: chaldea_core::ids::InputId,
    },
}

/// `chaldea task`.
#[derive(Debug, Subcommand)]
pub enum TaskCommand {
    /// Set the task state; inside a launched agent, of its own thread unless `--thread`
    /// names a direct child.
    Set {
        #[arg(value_enum)]
        state: TaskStateArg,
        /// The report, at most 4096 bytes; leave longer detail in the working tree.
        #[arg(long)]
        summary: Option<String>,
        /// The thread (required with the owner token).
        #[arg(long, value_parser = crate::agent_cmd::thread_id)]
        thread: Option<ThreadId>,
    },
}

/// `chaldea task set <state>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum TaskStateArg {
    None,
    Active,
    Blocked,
    Completed,
    Failed,
    Cancelled,
}

impl From<TaskStateArg> for TaskState {
    fn from(a: TaskStateArg) -> TaskState {
        match a {
            TaskStateArg::None => TaskState::None,
            TaskStateArg::Active => TaskState::Active,
            TaskStateArg::Blocked => TaskState::Blocked,
            TaskStateArg::Completed => TaskState::Completed,
            TaskStateArg::Failed => TaskState::Failed,
            TaskStateArg::Cancelled => TaskState::Cancelled,
        }
    }
}

/// `chaldea input resolve --outcome`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum Resolution {
    /// The CLI received it (`acked`).
    Delivered,
    /// It did not reach the CLI (`dismissed`).
    Dismissed,
}

/// `--agent`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum AgentArg {
    Claude,
    Codex,
    Agy,
}

impl From<AgentArg> for Agent {
    fn from(a: AgentArg) -> Agent {
        match a {
            AgentArg::Claude => Agent::Claude,
            AgentArg::Codex => Agent::Codex,
            AgentArg::Agy => Agent::Agy,
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum DaemonCommand {
    /// Run the daemon in this terminal until it is stopped.
    Run {
        /// Serve on this port (changes the pairing origin when it differs from the saved one).
        #[arg(long, value_parser = clap::value_parser!(u16).range(1..))]
        port: Option<u16>,
        /// The launchd job's process (`daemon start --launchd` on macOS): `dispatch` forks
        /// before process setup when it is the first argument after `run`.
        #[arg(long, hide = true, requires = "detached_child")]
        from_launchd: bool,
        /// The child `daemon start` launched: its verdict goes to `--ready`.
        #[arg(long, hide = true, requires = "ready")]
        detached_child: bool,
        /// The readiness channel: a Unix socket path (macOS) or `stdout` (Windows).
        #[arg(long, hide = true, value_name = "CHANNEL", requires = "detached_child")]
        ready: Option<OsString>,
    },
    /// Start the daemon detached from this terminal and wait until it serves.
    ///
    /// On macOS the daemon is by default a direct child that leaves this terminal's session; it
    /// can reach the local network, but quitting the terminal app can stop it.
    ///
    /// A start that finds a daemon already running reports that daemon, however it was started;
    /// stop it first to switch between the default and `--launchd`.
    Start {
        /// Serve on this port (changes the pairing origin when it differs from the saved one).
        #[arg(long, value_parser = clap::value_parser!(u16).range(1..))]
        port: Option<u16>,
        /// macOS only: launch through a one-shot launchd job, so quitting the terminal app does
        /// not stop the daemon (the local network needs the Local Network permission); fails
        /// without a GUI session.
        #[arg(long)]
        launchd: bool,
    },
    /// Stop the running daemon.
    Stop,
}
