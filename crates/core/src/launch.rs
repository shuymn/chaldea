//! The launch plan (`docs/design/supervisor.md` §2.7): the arguments after the program, the
//! child's complete environment, and the facts the reservation records, from `(agent,
//! host_os)` and the launch's data. Pure: the host's environment-key comparison comes in as
//! two functions (the daemon passes `chaldea_pty_runtime::{env_key_eq, env_key_has_prefix}`).

use std::ffi::{OsStr, OsString};
use std::fmt;

use sha2::{Digest, Sha256};

use crate::adapter::HostOs;
use crate::ids::{Agent, LaunchId, ThreadId, WorkspaceId, WorktreeId};

/// One entry of [`ENV_SCRUB`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scrub {
    /// The variable of this name.
    Name(&'static str),
    /// Every variable whose name starts with this prefix.
    Prefix(&'static str),
}

/// The identity variables removed from the daemon's environment before it is handed to a
/// launched CLI (`docs/mvp-design.md` §2.7 "Env scrub"): by name, so the user's own
/// configuration under the same prefixes (`CODEX_HOME`, `CLAUDE_CODE_USE_BEDROCK`) stays,
/// plus every `CHALDEA_*` variable. Names are compared as the host compares environment keys.
pub const ENV_SCRUB: [Scrub; 8] = [
    Scrub::Name("CLAUDECODE"),
    Scrub::Name("CLAUDE_CODE_CHILD_SESSION"),
    Scrub::Name("CLAUDE_CODE_SESSION_ID"),
    Scrub::Name("CLAUDE_CODE_MESSAGING_TOKEN"),
    Scrub::Name("CODEX_THREAD_ID"),
    Scrub::Name("CODEX_SESSION_ID"),
    Scrub::Name("ANTIGRAVITY_CONVERSATION_ID"),
    Scrub::Prefix("CHALDEA_"),
];

/// The `TERM` a macOS launch gets: the VT is the daemon's, not the daemon's own terminal.
const MACOS_TERM: &str = "xterm-256color";

/// The Codex flag that turns off paste-burst detection on Windows, where prompts travel as
/// key records (`docs/design/input-encoders.md`).
const CODEX_WINDOWS_FLAGS: [&str; 2] = ["-c", "tui.disable_paste_burst=true"];

/// The variable an agy launch's hook entry requires before it runs the emitter
/// (`docs/design/a1-agy-adapter.md` D2): the daemon's `<pid>:<start time>`.
pub const AGY_GATE: &str = "CHALDEA_AGY_GATE";

/// The value of [`AGY_GATE`] for a daemon of this pid and start time (as the PTY runtime
/// records process identities).
#[must_use]
pub fn agy_gate(pid: u32, start_time: &str) -> String {
    format!("{pid}:{start_time}")
}

/// The pid and start time of an [`AGY_GATE`] value: a decimal pid in `1..`, `:`, and a
/// non-empty decimal start time; `None` for any other text.
#[must_use]
pub fn parse_agy_gate(v: &str) -> Option<(u32, &str)> {
    let (pid, start) = v.split_once(':')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(pid) || !digits(start) {
        return None;
    }
    let pid: u32 = pid.parse().ok().filter(|p| *p >= 1)?;
    Some((pid, start))
}

/// The host's environment-key equality and prefix test.
pub type KeyRule = fn(&OsStr, &OsStr) -> bool;

/// What a launch is planned from.
pub struct LaunchInput {
    pub agent: Agent,
    pub host_os: HostOs,
    pub thread_id: ThreadId,
    pub launch_id: LaunchId,
    /// The thread's bound session: set for a resume, which requires one.
    pub resume_session: Option<String>,
    /// A Codex or agy positional first prompt; `prepare` refuses a Claude one, and `plan`
    /// never places one in a Claude argv.
    pub prompt: Option<String>,
    /// The worktree `spawn --worktree` created for this launch
    /// (`docs/design/o1-orchestration.md` D5), and for a resume the previous launch's. A plain
    /// spawn sets none, even with its cwd inside a managed worktree.
    pub worktree_id: Option<WorktreeId>,
    /// The daemon's own environment.
    pub daemon_env: Vec<(OsString, OsString)>,
    /// The host's key equality (`env_key_eq`).
    pub key_eq: KeyRule,
    /// The host's prefix test (`env_key_has_prefix`).
    pub key_has_prefix: KeyRule,
    /// The daemon's published port.
    pub port: u16,
    /// This launch's hook token.
    pub hook_token: String,
    /// This launch's agent token (`CHALDEA_AGENT_TOKEN`, `docs/design/o1-orchestration.md`
    /// D1).
    pub agent_token: String,
    /// The daemon's Claude settings file (`<state_dir>/claude-settings.json`), passed to
    /// every Claude launch as `--settings`; unused for Codex.
    pub claude_settings: String,
    /// The daemon's own executable, the program of a Codex launch's hook command
    /// ([`codex_hook_args`]); unused for Claude, whose settings file holds it.
    pub emitter: String,
    /// The daemon's own pid and start time, an agy launch's [`AGY_GATE`]; `None` when the
    /// daemon could not read them (the launch then gets no gate and never binds).
    pub daemon_identity: Option<(u32, String)>,
}

impl fmt::Debug for LaunchInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LaunchInput")
            .field("agent", &self.agent)
            .field("host_os", &self.host_os)
            .field("thread_id", &self.thread_id)
            .field("launch_id", &self.launch_id)
            .field("resume", &self.resume_session.is_some())
            .field("prompt", &self.prompt.as_ref().map(|_| "<redacted>"))
            .field("worktree_id", &self.worktree_id)
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

/// A launch's argv after the program, its environment, and what the reservation records.
pub struct LaunchPlan {
    /// The arguments after the program.
    pub args: Vec<String>,
    /// The child's complete environment: nothing else is inherited.
    pub env: Vec<(OsString, OsString)>,
    /// Lowercase hex SHA-256 of `args`, each followed by a NUL byte (the reservation stores
    /// it instead of the argv, which can hold the prompt).
    pub argv_digest: String,
    /// Codex without a first prompt (`LaunchReserved.manual`).
    pub manual: bool,
    /// A Codex launch whose CLI version changed since its hooks were trusted: raises
    /// `startup_stall` at its start. False until PR 14 supplies the comparison.
    pub upgraded: bool,
    pub worktree_id: Option<WorktreeId>,
}

impl fmt::Debug for LaunchPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LaunchPlan")
            .field("args", &self.args.len())
            .field("argv_digest", &self.argv_digest)
            .field("manual", &self.manual)
            .field("upgraded", &self.upgraded)
            .field("worktree_id", &self.worktree_id)
            .finish_non_exhaustive()
    }
}

/// The plan of one launch (`docs/design/supervisor.md` §2.7):
///
/// | Launch | Claude | Codex | agy |
/// |---|---|---|---|
/// | Fresh | `--settings <file>` `--session-id <launch_id>` | `--no-daemon` `<hooks>` [Windows flag] [`--` `<prompt>`] | [`-i` `<prompt>`] |
/// | Resume | `--settings <file>` `--resume <session_id>` | `resume` `--no-daemon` `<hooks>` [Windows flag] `<session_id>` [`--` `<prompt>`] | `--conversation` `<session_id>` [`-i` `<prompt>`] |
///
/// The hooks are [`codex_hook_args`] for the host.
///
/// Codex's prompt is one argument after a `--` that ends the argv; agy's is the value of
/// `-i`, which takes even a value starting with `--`. The environment is the daemon's minus
/// [`ENV_SCRUB`], plus `CHALDEA_URL`, `CHALDEA_HOOK_URL`, `CHALDEA_HOOK_TOKEN`,
/// `CHALDEA_AGENT_TOKEN`, `CHALDEA_THREAD_ID`, for agy [`AGY_GATE`], and on macOS
/// `TERM=xterm-256color` in place of the daemon's `TERM`.
#[must_use]
pub fn plan(input: &LaunchInput) -> LaunchPlan {
    let args = args(input);
    LaunchPlan {
        argv_digest: argv_digest(&args),
        env: child_env(input),
        manual: matches!(input.agent, Agent::Codex | Agent::Agy) && input.prompt.is_none(),
        upgraded: false,
        worktree_id: input.worktree_id.clone(),
        args,
    }
}

fn args(input: &LaunchInput) -> Vec<String> {
    let mut a: Vec<String> = Vec::new();
    match input.agent {
        Agent::Claude => {
            a.extend(["--settings".to_owned(), input.claude_settings.clone()]);
            match &input.resume_session {
                Some(session) => a.extend(["--resume".to_owned(), session.clone()]),
                None => a.extend(["--session-id".to_owned(), input.launch_id.to_string()]),
            }
        }
        Agent::Codex => {
            if input.resume_session.is_some() {
                a.push("resume".to_owned());
            }
            a.push("--no-daemon".to_owned());
            a.extend(codex_hook_args(&input.emitter, input.host_os));
            if input.host_os == HostOs::Windows {
                a.extend(CODEX_WINDOWS_FLAGS.map(str::to_owned));
            }
            if let Some(session) = &input.resume_session {
                a.push(session.clone());
            }
            if let Some(prompt) = &input.prompt {
                a.extend(["--".to_owned(), prompt.clone()]);
            }
        }
        Agent::Agy => {
            if let Some(session) = &input.resume_session {
                a.extend(["--conversation".to_owned(), session.clone()]);
            }
            if let Some(prompt) = &input.prompt {
                a.extend(["-i".to_owned(), prompt.clone()]);
            }
        }
    }
    a
}

/// The settings file every Claude launch passes as `--settings`, in the state directory.
pub const CLAUDE_SETTINGS_FILE: &str = "claude-settings.json";

/// The Claude hook events the settings file registers, each as one command hook.
pub const CLAUDE_HOOK_EVENTS: [&str; 6] = [
    "SessionStart",
    "UserPromptSubmit",
    "Stop",
    "PermissionRequest",
    "PreToolUse",
    "PostToolUse",
];

/// The Codex hook events a launch registers, in argv order, each with its timeout in
/// seconds: Codex clamps `Interrupt`'s to 3, and its trust hash covers the clamped value.
pub const CODEX_HOOK_EVENTS: [(&str, u32); 7] = [
    ("SessionStart", 10),
    ("UserPromptSubmit", 10),
    ("Stop", 10),
    ("PermissionRequest", 10),
    ("PreToolUse", 10),
    ("PostToolUse", 10),
    ("Interrupt", 3),
];

/// A Codex launch's hooks (`docs/design/x1-codex-adapter.md` D1): for each of
/// [`CODEX_HOOK_EVENTS`], `-c` and `hooks.<Event>=[{hooks=[{type="command",command="<cmd>",
/// timeout=<t>}]}]`, where `<cmd>` is `hook_command`'s `<emitter> hook-emit codex`, quoted
/// for the host's hook shell (POSIX `sh` on macOS, PowerShell on Windows), written as a TOML
/// basic string. The same for every launch of one emitter: Codex's trust
/// hash covers the command and the timeout.
#[must_use]
pub fn codex_hook_args(emitter: &str, host_os: HostOs) -> Vec<String> {
    let cmd = toml_basic(&hook_command(emitter, "codex", host_os));
    CODEX_HOOK_EVENTS
        .iter()
        .flat_map(|(event, timeout)| {
            [
                "-c".to_owned(),
                format!(
                    "hooks.{event}=[{{hooks=[{{type=\"command\",command=\"{cmd}\",timeout={timeout}}}]}}]"
                ),
            ]
        })
        .collect()
}

/// `s` as the body of a TOML basic string: `\`, `"`, LF, and TAB escaped, every other
/// control character (C0 and DEL) as `\u00XX`.
fn toml_basic(s: &str) -> String {
    use fmt::Write as _;
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '\0'..='\x1f' | '\x7f' => {
                let _ = write!(out, "\\u{:04X}", u32::from(c));
            }
            c => out.push(c),
        }
    }
    out
}

/// `<emitter> hook-emit <agent>` for the host's hook shell. On macOS, for `sh`: the path
/// single-quoted for a POSIX shell (`'` written `'\''`). On Windows, for PowerShell: the call
/// operator `&` and the path single-quoted for PowerShell, each single quotation mark (`'`,
/// U+2018–U+201B) doubled.
fn hook_command(emitter: &str, agent: &str, host_os: HostOs) -> String {
    match host_os {
        HostOs::Macos => format!("'{}' hook-emit {agent}", emitter.replace('\'', "'\\''")),
        HostOs::Windows => {
            let mut path = String::with_capacity(emitter.len());
            for c in emitter.chars() {
                if matches!(c, '\'' | '\u{2018}'..='\u{201b}') {
                    path.push(c);
                }
                path.push(c);
            }
            format!("& '{path}' hook-emit {agent}")
        }
    }
}

/// The command a Claude hook runs: [`hook_command`] for `claude`. On macOS Claude runs it in
/// `sh`; on Windows the settings set `shell` to `powershell` ([`claude_settings`]), with or
/// without Git Bash.
#[must_use]
pub fn claude_hook_command(emitter: &str, host_os: HostOs) -> String {
    hook_command(emitter, "claude", host_os)
}

/// The settings file's bytes: [`CLAUDE_HOOK_EVENTS`], each with one command hook running
/// [`claude_hook_command`] (on Windows with `"shell": "powershell"`), and
/// `"promptSuggestionEnabled": false`, and nothing else.
#[must_use]
pub fn claude_settings(emitter: &str, host_os: HostOs) -> Vec<u8> {
    let mut hook = serde_json::json!({
        "type": "command",
        "command": claude_hook_command(emitter, host_os),
    });
    if host_os == HostOs::Windows {
        hook["shell"] = "powershell".into();
    }
    let hooks: serde_json::Map<String, serde_json::Value> = CLAUDE_HOOK_EVENTS
        .iter()
        .map(|e| ((*e).to_owned(), serde_json::json!([{ "hooks": [hook] }])))
        .collect();
    let mut out = serde_json::to_vec_pretty(&serde_json::json!({
        "hooks": hooks,
        "promptSuggestionEnabled": false,
    }))
    .unwrap_or_default();
    out.push(b'\n');
    out
}

fn argv_digest(args: &[String]) -> String {
    let mut h = Sha256::new();
    for a in args {
        h.update(a.as_bytes());
        h.update([0]);
    }
    hex(&h.finalize())
}

/// Whether `key` is removed by [`ENV_SCRUB`] under the host's comparison.
fn scrubbed(key: &OsStr, eq: KeyRule, has_prefix: KeyRule) -> bool {
    ENV_SCRUB.iter().any(|s| match s {
        Scrub::Name(n) => eq(key, OsStr::new(n)),
        Scrub::Prefix(p) => has_prefix(key, OsStr::new(p)),
    })
}

fn child_env(input: &LaunchInput) -> Vec<(OsString, OsString)> {
    let macos = input.host_os == HostOs::Macos;
    let windows = input.host_os == HostOs::Windows;
    let term = OsStr::new("TERM");
    let mut env: Vec<(OsString, OsString)> = input
        .daemon_env
        .iter()
        .filter(|(k, _)| !scrubbed(k, input.key_eq, input.key_has_prefix))
        // Windows' hidden per-drive current directories (`=C:`): an environment block
        // refuses a key holding `=` (`docs/design/x2a-windows-spawn.md` D1).
        .filter(|(k, _)| !(windows && (input.key_has_prefix)(k, OsStr::new("="))))
        .filter(|(k, _)| !(macos && (input.key_eq)(k, term)))
        .cloned()
        .collect();
    let url = format!("http://127.0.0.1:{}", input.port);
    let set = [
        ("CHALDEA_URL", url.clone()),
        ("CHALDEA_HOOK_URL", format!("{url}/hook")),
        ("CHALDEA_HOOK_TOKEN", input.hook_token.clone()),
        ("CHALDEA_AGENT_TOKEN", input.agent_token.clone()),
        ("CHALDEA_THREAD_ID", input.thread_id.to_string()),
    ];
    env.extend(set.map(|(k, v)| (OsString::from(k), OsString::from(v))));
    if input.agent == Agent::Agy
        && let Some((pid, start)) = &input.daemon_identity
    {
        env.push((
            OsString::from(AGY_GATE),
            OsString::from(agy_gate(*pid, start)),
        ));
    }
    if macos {
        env.push((OsString::from("TERM"), OsString::from(MACOS_TERM)));
    }
    env
}

/// `ws-` followed by the first 16 hex digits of the SHA-256 of `path`'s UTF-8 bytes
/// (`docs/mvp-design.md` §2.1): `path` is git's common directory, or the canonical cwd
/// outside git.
#[must_use]
pub fn workspace_id(path: &str) -> WorkspaceId {
    let digest = hex(&Sha256::digest(path.as_bytes()));
    WorkspaceId(format!("ws-{}", &digest[..16]))
}

fn hex(bytes: &[u8]) -> String {
    use fmt::Write as _;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// 100 ns intervals between 1601-01-01 (the `FILETIME` epoch) and 1970-01-01.
const FILETIME_UNIX_OFFSET: u64 = 116_444_736_000_000_000;

/// Milliseconds since the Unix epoch of a `recorded_at` stamp `YYYY-MM-DDTHH:MM:SS.mmmZ`
/// (`ids::Timestamp`), the reservation instant [`a29_candidate`] takes; `None` for any other
/// text, a day the month does not have, or a stamp before 1970.
#[must_use]
pub fn stamp_ms(stamp: &str) -> Option<u64> {
    u64::try_from(crate::ids::stamp_millis(stamp)?).ok()
}

/// A process PR 21's finder considers for an A29 launch
/// (`docs/design/supervisor-recovery.md` §2.6), as the finder read it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct A29Process<'a> {
    /// Every thread of the process is suspended.
    pub suspended: bool,
    /// The process is in a job the running daemon holds.
    pub in_daemon_job: bool,
    /// The process's image path.
    pub image_path: &'a str,
    /// The process's creation time as a `FILETIME` (100 ns intervals since 1601-01-01 UTC).
    pub created_filetime: u64,
}

/// Whether `p` may be the suspended child an A29 crash left for a launch of `agent` reserved
/// at `reserved_at_ms` (the `launch_reserved` event's `recorded_at`, milliseconds since the
/// Unix epoch): suspended; in no job the running daemon holds (it may be in another); its
/// image file name, compared without case, is the agent's executable name with `.exe`; and
/// its creation time, truncated to milliseconds, is not before the reservation. A candidate
/// is never a death proof.
#[must_use]
pub fn a29_candidate(agent: Agent, reserved_at_ms: u64, p: &A29Process<'_>) -> bool {
    let name = p
        .image_path
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(p.image_path);
    let exe = match agent {
        Agent::Claude => "claude.exe",
        Agent::Codex => "codex.exe",
        Agent::Agy => "agy.exe",
    };
    let Some(created_ms) = p
        .created_filetime
        .checked_sub(FILETIME_UNIX_OFFSET)
        .map(|t| t / 10_000)
    else {
        return false;
    };
    p.suspended
        && !p.in_daemon_job
        && name.eq_ignore_ascii_case(exe)
        && created_ms >= reserved_at_ms
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PR10a2-CL-10 `launch::a29_candidate_rules`.
    #[test]
    fn a29_candidate_rules() {
        use super::{A29Process, a29_candidate, stamp_ms};
        // 2026-11-26T00:00:00.123Z in Unix milliseconds, and the same instant as a FILETIME.
        let at_ms: u64 = 1_795_651_200_123;
        assert_eq!(stamp_ms("2026-11-26T00:00:00.123Z"), Some(at_ms));
        assert_eq!(stamp_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(
            stamp_ms("2024-02-29T23:59:59.999Z"),
            Some(1_709_251_199_999)
        );
        assert_eq!(stamp_ms("2000-02-29T00:00:00.000Z"), Some(951_782_400_000));
        assert_eq!(
            stamp_ms("2026-12-31T00:00:00.000Z"),
            Some(1_798_675_200_000)
        );
        for bad in [
            "2026-11-26T00:00:00Z",
            "2026-11-26 00:00:00.123Z",
            "2026-13-26T00:00:00.123Z",
            "1969-12-31T23:59:59.999Z",
            "2026-11-26T00:00:00.12xZ",
            "2026-02-29T00:00:00.000Z",
            "2026-02-30T00:00:00.000Z",
            "2026-04-31T00:00:00.000Z",
            "2100-02-29T00:00:00.000Z",
        ] {
            assert_eq!(stamp_ms(bad), None, "{bad}");
        }
        let ft = |ms: u64, extra_100ns: u64| (ms * 10_000) + 116_444_736_000_000_000 + extra_100ns;
        let p = |path, created, suspended, in_daemon_job| A29Process {
            suspended,
            in_daemon_job,
            image_path: path,
            created_filetime: created,
        };
        let codex = r"C:\work\bin\codex.exe";
        // The same millisecond, with sub-millisecond time after it: accepted.
        assert!(a29_candidate(
            Agent::Codex,
            at_ms,
            &p(codex, ft(at_ms, 9_999), true, false)
        ));
        assert!(a29_candidate(
            Agent::Codex,
            at_ms,
            &p(codex, ft(at_ms, 0), true, false)
        ));
        // One millisecond earlier: refused.
        assert!(!a29_candidate(
            Agent::Codex,
            at_ms,
            &p(codex, ft(at_ms - 1, 9_999), true, false)
        ));
        // The image name without case, with `.exe`.
        assert!(a29_candidate(
            Agent::Codex,
            at_ms,
            &p(r"D:\x\Codex.EXE", ft(at_ms, 0), true, false)
        ));
        assert!(a29_candidate(
            Agent::Claude,
            at_ms,
            &p("claude.exe", ft(at_ms, 0), true, false)
        ));
        assert!(!a29_candidate(
            Agent::Codex,
            at_ms,
            &p(r"C:\work\node.exe", ft(at_ms, 0), true, false)
        ));
        assert!(!a29_candidate(
            Agent::Codex,
            at_ms,
            &p(r"C:\work\codex", ft(at_ms, 0), true, false)
        ));
        assert!(!a29_candidate(
            Agent::Claude,
            at_ms,
            &p(codex, ft(at_ms, 0), true, false)
        ));
        // In another job (not one the daemon holds): accepted; in a daemon job: refused.
        assert!(a29_candidate(
            Agent::Codex,
            at_ms,
            &p(codex, ft(at_ms, 0), true, false)
        ));
        assert!(!a29_candidate(
            Agent::Codex,
            at_ms,
            &p(codex, ft(at_ms, 0), true, true)
        ));
        // A running process: refused.
        assert!(!a29_candidate(
            Agent::Codex,
            at_ms,
            &p(codex, ft(at_ms, 0), false, false)
        ));
        // A creation time before the Unix epoch: refused.
        assert!(!a29_candidate(Agent::Codex, 0, &p(codex, 5, true, false)));
    }

    const LAUNCH: LaunchId = LaunchId::from_u128(0x0123_4567_89ab_cdef_0123_4567_89ab_cdef);
    const THREAD: ThreadId = ThreadId::from_u128(7);

    fn exact(a: &OsStr, b: &OsStr) -> bool {
        a == b
    }

    fn exact_prefix(k: &OsStr, p: &OsStr) -> bool {
        k.as_encoded_bytes().starts_with(p.as_encoded_bytes())
    }

    /// The Windows rule: ordinal, case-insensitive.
    fn folded(a: &OsStr, b: &OsStr) -> bool {
        a.to_string_lossy().to_uppercase() == b.to_string_lossy().to_uppercase()
    }

    fn folded_prefix(k: &OsStr, p: &OsStr) -> bool {
        let (k, p) = (
            k.to_string_lossy().to_uppercase(),
            p.to_string_lossy().to_uppercase(),
        );
        k.starts_with(&p)
    }

    fn input(agent: Agent, os: HostOs) -> LaunchInput {
        LaunchInput {
            agent,
            host_os: os,
            thread_id: THREAD,
            launch_id: LAUNCH,
            resume_session: None,
            prompt: None,
            worktree_id: None,
            daemon_env: Vec::new(),
            key_eq: exact,
            key_has_prefix: exact_prefix,
            port: 4100,
            hook_token: "chh_token".to_owned(),
            agent_token: "chd_agent".to_owned(),
            claude_settings: "/work/state/claude-settings.json".to_owned(),
            emitter: "/work/bin/chaldea".to_owned(),
            daemon_identity: Some((4242, "1795651200123456".to_owned())),
        }
    }

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| (*x).to_owned()).collect()
    }

    /// PR10a1-CL-1: an accepted prompt is the argv's last element, after a `--`, unsplit,
    /// whatever it looks like.
    #[test]
    fn codex_argv() {
        for prompt in ["--version", "-c x", "text with spaces\nand LF", "日本語 😀"] {
            for os in [HostOs::Macos, HostOs::Windows] {
                let mut i = input(Agent::Codex, os);
                i.prompt = Some(prompt.to_owned());
                let p = plan(&i);
                let n = p.args.len();
                assert_eq!(&p.args[n - 2..], ["--", prompt], "{os:?}");
                assert_eq!(p.args.iter().filter(|a| *a == "--").count(), 1);
                assert!(!p.manual);
            }
        }
        let mut i = input(Agent::Codex, HostOs::Macos);
        i.resume_session = Some("sess-1".to_owned());
        assert!(plan(&i).manual, "Codex without a prompt is manual");
    }

    /// The hook arguments of a macOS Codex launch for the emitter `/work/bin/chaldea`,
    /// written out byte for byte.
    const CODEX_HOOKS: [&str; 14] = [
        "-c",
        r#"hooks.SessionStart=[{hooks=[{type="command",command="'/work/bin/chaldea' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.UserPromptSubmit=[{hooks=[{type="command",command="'/work/bin/chaldea' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.Stop=[{hooks=[{type="command",command="'/work/bin/chaldea' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.PermissionRequest=[{hooks=[{type="command",command="'/work/bin/chaldea' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.PreToolUse=[{hooks=[{type="command",command="'/work/bin/chaldea' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.PostToolUse=[{hooks=[{type="command",command="'/work/bin/chaldea' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.Interrupt=[{hooks=[{type="command",command="'/work/bin/chaldea' hook-emit codex",timeout=3}]}]"#,
    ];

    /// X1 D1: a macOS Codex argv is `[resume] --no-daemon <hooks> [<session>] [-- <prompt>]`,
    /// byte for byte, fresh and resume, with and without a prompt; the hook arguments are the
    /// same in every launch.
    #[test]
    fn codex_macos_argv() {
        let with = |pre: &[&str], post: &[&str]| {
            let mut v = s(pre);
            v.extend(s(&CODEX_HOOKS));
            v.extend(s(post));
            v
        };
        let mut i = input(Agent::Codex, HostOs::Macos);
        assert_eq!(plan(&i).args, with(&["--no-daemon"], &[]));
        i.prompt = Some("hi".to_owned());
        assert_eq!(plan(&i).args, with(&["--no-daemon"], &["--", "hi"]));
        i.launch_id = LaunchId::from_u128(8);
        i.thread_id = ThreadId::from_u128(9);
        i.hook_token = "chh_other".to_owned();
        i.port = 4200;
        assert_eq!(plan(&i).args, with(&["--no-daemon"], &["--", "hi"]));
        i.resume_session = Some("sess-1".to_owned());
        assert_eq!(
            plan(&i).args,
            with(&["resume", "--no-daemon"], &["sess-1", "--", "hi"])
        );
        i.prompt = None;
        assert_eq!(plan(&i).args, with(&["resume", "--no-daemon"], &["sess-1"]));
    }

    /// X1 D1: the hook command quotes the emitter path for a POSIX shell, then escapes it for
    /// a TOML basic string.
    #[test]
    fn codex_hook_command_quoting() {
        let a = codex_hook_args(r#"/work/my "x"\y's/chaldea"#, HostOs::Macos);
        assert_eq!(a.len(), 14);
        assert_eq!(
            a[1],
            r#"hooks.SessionStart=[{hooks=[{type="command",command="'/work/my \"x\"\\y'\\''s/chaldea' hook-emit codex",timeout=10}]}]"#
        );
        // Control characters, valid in a path, are escaped: the value stays valid TOML.
        let a = codex_hook_args("/work/a\nb\tc\u{1}d\u{7f}/chaldea", HostOs::Macos);
        assert_eq!(
            a[1],
            r#"hooks.SessionStart=[{hooks=[{type="command",command="'/work/a\nb\tc\u0001d\u007F/chaldea' hook-emit codex",timeout=10}]}]"#
        );
    }

    /// The hook arguments of a Windows Codex launch for the emitter
    /// `C:\work\my tools\it's\chaldea.exe`, written out byte for byte.
    const CODEX_WINDOWS_HOOKS: [&str; 14] = [
        "-c",
        r#"hooks.SessionStart=[{hooks=[{type="command",command="& 'C:\\work\\my tools\\it''s\\chaldea.exe' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.UserPromptSubmit=[{hooks=[{type="command",command="& 'C:\\work\\my tools\\it''s\\chaldea.exe' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.Stop=[{hooks=[{type="command",command="& 'C:\\work\\my tools\\it''s\\chaldea.exe' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.PermissionRequest=[{hooks=[{type="command",command="& 'C:\\work\\my tools\\it''s\\chaldea.exe' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.PreToolUse=[{hooks=[{type="command",command="& 'C:\\work\\my tools\\it''s\\chaldea.exe' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.PostToolUse=[{hooks=[{type="command",command="& 'C:\\work\\my tools\\it''s\\chaldea.exe' hook-emit codex",timeout=10}]}]"#,
        "-c",
        r#"hooks.Interrupt=[{hooks=[{type="command",command="& 'C:\\work\\my tools\\it''s\\chaldea.exe' hook-emit codex",timeout=3}]}]"#,
    ];

    /// PR10a1-CL-2, X1 D1: a Windows Codex argv is `[resume] --no-daemon <hooks> -c
    /// tui.disable_paste_burst=true [<session>] [-- <prompt>]`, byte for byte, fresh and
    /// resume; the OS-dependent arguments come from the mapped `HostOs`, on every runner.
    #[test]
    fn codex_windows_argv() {
        let with = |pre: &[&str], post: &[&str]| {
            let mut v = s(pre);
            v.extend(s(&CODEX_WINDOWS_HOOKS));
            v.extend(s(&["-c", "tui.disable_paste_burst=true"]));
            v.extend(s(post));
            v
        };
        let mut i = input(Agent::Codex, HostOs::Windows);
        i.emitter = r"C:\work\my tools\it's\chaldea.exe".to_owned();
        assert_eq!(plan(&i).args, with(&["--no-daemon"], &[]));
        i.prompt = Some("p".to_owned());
        assert_eq!(plan(&i).args, with(&["--no-daemon"], &["--", "p"]));
        i.launch_id = LaunchId::from_u128(8);
        i.thread_id = ThreadId::from_u128(9);
        i.hook_token = "chh_other".to_owned();
        i.port = 4200;
        assert_eq!(plan(&i).args, with(&["--no-daemon"], &["--", "p"]));
        i.resume_session = Some("sess".to_owned());
        assert_eq!(
            plan(&i).args,
            with(&["resume", "--no-daemon"], &["sess", "--", "p"])
        );
        i.prompt = None;
        assert_eq!(plan(&i).args, with(&["resume", "--no-daemon"], &["sess"]));
    }

    /// X1 D1: on Windows the hook command is the PowerShell form Claude's uses, then escaped
    /// for a TOML basic string.
    #[test]
    fn codex_windows_hook_command_quoting() {
        let exe = "C:\\work\\a\u{2019}b $x `y\"z\\chaldea.exe";
        assert_eq!(
            codex_hook_args(exe, HostOs::Windows)[1],
            "hooks.SessionStart=[{hooks=[{type=\"command\",command=\"& 'C:\\\\work\\\\a\u{2019}\u{2019}b $x `y\\\"z\\\\chaldea.exe' hook-emit codex\",timeout=10}]}]"
        );
    }

    /// PR10a1-CL-6 (argv part), C1-1: Claude's argv is `--settings <file>` then the session
    /// flag, the launch id (lowercase hyphenated, as `expected_session` computes it) on a
    /// fresh launch and the bound session on a resume; no prompt is ever in a Claude argv;
    /// Claude is never manual; the digest covers the settings path.
    #[test]
    fn claude_session_args() {
        for os in [HostOs::Macos, HostOs::Windows] {
            let mut i = input(Agent::Claude, os);
            let p = plan(&i);
            assert_eq!(
                p.args,
                s(&[
                    "--settings",
                    "/work/state/claude-settings.json",
                    "--session-id",
                    "01234567-89ab-cdef-0123-456789abcdef"
                ])
            );
            assert!(!p.manual);
            assert_eq!(p.argv_digest, argv_digest(&p.args));
            i.resume_session = Some("bound-session".to_owned());
            i.prompt = Some("never in argv".to_owned());
            let p = plan(&i);
            assert_eq!(
                p.args,
                s(&[
                    "--settings",
                    "/work/state/claude-settings.json",
                    "--resume",
                    "bound-session"
                ])
            );
            assert!(!p.manual);
            let before = plan(&i).argv_digest;
            i.claude_settings = r"C:\work\state\claude-settings.json".to_owned();
            assert_ne!(plan(&i).argv_digest, before);
        }
        // Codex takes no settings file.
        let p = plan(&input(Agent::Codex, HostOs::Macos));
        assert!(!p.args.iter().any(|a| a.contains("settings")));
    }

    /// C1-1: the settings file registers exactly the six events, each one command hook
    /// running the emitter with `hook-emit claude`, and turns prompt suggestions off.
    #[test]
    fn claude_settings_content() {
        for (os, exe, hook) in [
            (
                HostOs::Macos,
                "/work/bin/chaldea",
                serde_json::json!({ "type": "command", "command": "'/work/bin/chaldea' hook-emit claude" }),
            ),
            (
                HostOs::Windows,
                r"C:\work\bin\chaldea.exe",
                serde_json::json!({
                    "type": "command",
                    "command": r"& 'C:\work\bin\chaldea.exe' hook-emit claude",
                    "shell": "powershell",
                }),
            ),
        ] {
            let v: serde_json::Value = serde_json::from_slice(&claude_settings(exe, os)).unwrap();
            let obj = v.as_object().unwrap();
            assert_eq!(
                obj.keys().collect::<Vec<_>>(),
                ["hooks", "promptSuggestionEnabled"]
            );
            assert_eq!(v["promptSuggestionEnabled"], false);
            let hooks = v["hooks"].as_object().unwrap();
            let mut names: Vec<&str> = hooks.keys().map(String::as_str).collect();
            names.sort_unstable();
            assert_eq!(
                names,
                [
                    "PermissionRequest",
                    "PostToolUse",
                    "PreToolUse",
                    "SessionStart",
                    "Stop",
                    "UserPromptSubmit"
                ]
            );
            for (name, entries) in hooks {
                assert_eq!(entries, &serde_json::json!([{ "hooks": [hook] }]), "{name}");
            }
        }
    }

    /// C1-1: executable paths with spaces and quotes stay one word for the hook shell.
    #[test]
    fn claude_hook_command_quoting() {
        for (os, exe, want) in [
            (
                HostOs::Macos,
                "/work/my tools/it's \"x\"/chaldea",
                r#"'/work/my tools/it'\''s "x"/chaldea' hook-emit claude"#,
            ),
            (
                HostOs::Macos,
                "/work/$HOME/`x`/chaldea",
                "'/work/$HOME/`x`/chaldea' hook-emit claude",
            ),
            (
                HostOs::Windows,
                r"C:\Program Files\it's\chaldea.exe",
                r"& 'C:\Program Files\it''s\chaldea.exe' hook-emit claude",
            ),
            (
                HostOs::Windows,
                "C:\\work\\a\u{2019}b $x `y\\chaldea.exe",
                "& 'C:\\work\\a\u{2019}\u{2019}b $x `y\\chaldea.exe' hook-emit claude",
            ),
            (
                HostOs::Windows,
                r"\\server\share\a b\chaldea.exe",
                r"& '\\server\share\a b\chaldea.exe' hook-emit claude",
            ),
        ] {
            assert_eq!(claude_hook_command(exe, os), want, "{exe}");
        }
    }

    fn get<'a>(env: &'a [(OsString, OsString)], k: &str) -> Vec<&'a OsString> {
        env.iter()
            .filter(|(key, _)| key == OsStr::new(k))
            .map(|(_, v)| v)
            .collect()
    }

    fn daemon_env() -> Vec<(OsString, OsString)> {
        let mut env: Vec<(OsString, OsString)> = Vec::new();
        for (k, v) in [
            ("CLAUDECODE", "x"),
            ("CLAUDE_CODE_CHILD_SESSION", "x"),
            ("CLAUDE_CODE_SESSION_ID", "x"),
            ("CLAUDE_CODE_MESSAGING_TOKEN", "x"),
            ("CODEX_THREAD_ID", "x"),
            ("CODEX_SESSION_ID", "x"),
            ("ANTIGRAVITY_CONVERSATION_ID", "x"),
            ("CHALDEA_AGENT_TOKEN", "x"),
            ("CHALDEA_AGY_GATE", "1:1"),
            ("Chaldea_Hook_Token", "stale"),
            ("claudecode", "1"),
            ("CODEX_HOME", "/work/codex"),
            ("CLAUDE_CODE_USE_BEDROCK", "1"),
            ("PATH", "/usr/bin"),
            ("TERM", "screen"),
            ("=C:", "C:\\work"),
            ("=ExitCode", "00000000"),
            ("=::", "::\\"),
        ] {
            env.push((k.into(), v.into()));
        }
        env
    }

    /// PR10a1-CL-6 (environment part): every `ENV_SCRUB` name gone under the host's
    /// comparison, the user's other variables kept, and the five launch variables set once.
    #[test]
    fn env_scrub_and_launch_variables() {
        // macOS: exact comparison; the mixed-case names are other variables there.
        let mut i = input(Agent::Claude, HostOs::Macos);
        i.daemon_env = daemon_env();
        let env = plan(&i).env;
        // The design's list (supervisor §2.7), written out again rather than read from
        // `ENV_SCRUB`.
        for n in [
            "CLAUDECODE",
            "CLAUDE_CODE_CHILD_SESSION",
            "CLAUDE_CODE_SESSION_ID",
            "CLAUDE_CODE_MESSAGING_TOKEN",
            "CODEX_THREAD_ID",
            "CODEX_SESSION_ID",
            "ANTIGRAVITY_CONVERSATION_ID",
            "CHALDEA_AGY_GATE",
        ] {
            assert!(get(&env, n).is_empty(), "{n}");
        }
        // The minted agent token replaces an inherited one.
        for (k, v) in [
            ("CHALDEA_AGENT_TOKEN", "chd_agent"),
            ("CODEX_HOME", "/work/codex"),
            ("CLAUDE_CODE_USE_BEDROCK", "1"),
            ("PATH", "/usr/bin"),
            ("Chaldea_Hook_Token", "stale"),
            ("claudecode", "1"),
            ("CHALDEA_URL", "http://127.0.0.1:4100"),
            ("CHALDEA_HOOK_URL", "http://127.0.0.1:4100/hook"),
            ("CHALDEA_HOOK_TOKEN", "chh_token"),
            ("CHALDEA_THREAD_ID", "00000000-0000-0000-0000-000000000007"),
            ("TERM", "xterm-256color"),
            ("=C:", "C:\\work"),
        ] {
            assert_eq!(get(&env, k), vec![&OsString::from(v)], "{k}");
        }
        // Windows: the comparison folds case, so the mixed-case names are scrubbed too (a
        // second `CHALDEA_HOOK_TOKEN` would refuse the spawn as a duplicate key), and the
        // daemon's `TERM` passes unchanged.
        let mut i = input(Agent::Codex, HostOs::Windows);
        i.daemon_env = daemon_env();
        i.key_eq = folded;
        i.key_has_prefix = folded_prefix;
        let env = plan(&i).env;
        assert!(get(&env, "Chaldea_Hook_Token").is_empty());
        assert!(get(&env, "claudecode").is_empty());
        assert_eq!(get(&env, "TERM"), vec![&OsString::from("screen")]);
        // X2a D1: the per-drive current directories are gone, only on Windows.
        for k in ["=C:", "=ExitCode", "=::"] {
            assert!(get(&env, k).is_empty(), "{k}");
        }
        assert_eq!(
            get(&env, "CODEX_HOME"),
            vec![&OsString::from("/work/codex")]
        );
        let tokens = env
            .iter()
            .filter(|(k, _)| folded(k, OsStr::new("CHALDEA_HOOK_TOKEN")))
            .count();
        assert_eq!(tokens, 1);
    }

    /// A1 D3: agy's argv is `[--conversation <session>] [-i <prompt>]`, the prompt one
    /// argument whatever it looks like; without a prompt the launch is manual.
    #[test]
    fn agy_argv() {
        let mut i = input(Agent::Agy, HostOs::Macos);
        let p = plan(&i);
        assert!(p.args.is_empty());
        assert!(p.manual);
        for prompt in ["--version と書かれた行", "-c x", "a\tb\r\nc", "日本語 😀"] {
            i.resume_session = None;
            i.prompt = Some(prompt.to_owned());
            let p = plan(&i);
            assert_eq!(p.args, s(&["-i", prompt]));
            assert!(!p.manual);
            i.resume_session = Some("1878c5a3-aaef-46b1-8fa2-0d7f7988ca63".to_owned());
            assert_eq!(
                plan(&i).args,
                s(&[
                    "--conversation",
                    "1878c5a3-aaef-46b1-8fa2-0d7f7988ca63",
                    "-i",
                    prompt
                ])
            );
        }
        i.prompt = None;
        let p = plan(&i);
        assert_eq!(
            p.args,
            s(&["--conversation", "1878c5a3-aaef-46b1-8fa2-0d7f7988ca63"])
        );
        assert!(p.manual, "a promptless resume is manual");
    }

    /// A1 D2: only an agy launch gets the gate, the daemon's `<pid>:<start time>`, replacing
    /// an inherited one; without the daemon's identity it gets none.
    #[test]
    fn agy_gate_env() {
        for agent in [Agent::Claude, Agent::Codex, Agent::Agy] {
            let mut i = input(agent, HostOs::Macos);
            i.daemon_env = daemon_env();
            let env = plan(&i).env;
            let want: Vec<&OsString> = Vec::new();
            if agent == Agent::Agy {
                assert_eq!(
                    get(&env, AGY_GATE),
                    vec![&OsString::from("4242:1795651200123456")]
                );
            } else {
                assert_eq!(get(&env, AGY_GATE), want, "{agent:?}");
            }
            assert!(get(&env, "ANTIGRAVITY_CONVERSATION_ID").is_empty());
        }
        let mut i = input(Agent::Agy, HostOs::Macos);
        i.daemon_env = daemon_env();
        i.daemon_identity = None;
        assert!(get(&plan(&i).env, AGY_GATE).is_empty());
    }

    #[test]
    fn agy_gate_form() {
        assert_eq!(agy_gate(4242, "17"), "4242:17");
        assert_eq!(parse_agy_gate("4242:17"), Some((4242, "17")));
        for bad in [
            "",
            ":",
            "4242",
            "4242:",
            ":17",
            "0:17",
            "-1:17",
            "4242:1x",
            "4242:17:1",
            " 1:1",
            "99999999999:1",
        ] {
            assert_eq!(parse_agy_gate(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn argv_digest_covers_every_argument() {
        let mut i = input(Agent::Codex, HostOs::Macos);
        i.prompt = Some("a".to_owned());
        let a = plan(&i).argv_digest;
        assert_eq!(a.len(), 64);
        assert!(
            a.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
        i.prompt = Some("b".to_owned());
        assert_ne!(plan(&i).argv_digest, a);
        // The separator keeps `["ab", "c"]` and `["a", "bc"]` apart.
        assert_ne!(argv_digest(&s(&["ab", "c"])), argv_digest(&s(&["a", "bc"])));
    }

    #[test]
    fn workspace_id_is_a_path_digest() {
        assert_eq!(workspace_id("/work/repo").as_str(), "ws-ddc5e473a09bd156");
        assert_ne!(workspace_id("/work/repo/"), workspace_id("/work/repo"));
    }
}
