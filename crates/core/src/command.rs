//! Command receipts keyed by `command_id` (`docs/mvp-design.md` §2.4 "Commands").
//!
//! Internal: the store keeps receipts, HTTP maps a [`ReceiptLookup`] to its reply.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;

use crate::canonical::CanonicalJson;
use crate::ids::{Agent, ApprovalId, CommandId, InputId, LaunchId, ThreadId, ThreadName, TokenId};
use crate::input::key::KeyToken;
use crate::input::{InputState, RejectReason};
use crate::payload::{InputOrigin, WorktreeChanged};
use crate::state::TaskState;

/// The domain of [`request_identity`]: a new identity scheme gets a new one.
pub const IDENTITY_DOMAIN: &str = "chaldea-command-v1";

/// The identity of a command request (`docs/design/http-surface.md` §2.8 "Request
/// identity"): `SHA-256(IDENTITY_DOMAIN ‖ 0x00 ‖ name ‖ 0x00 ‖ normalized)`, where
/// `normalized` is the canonical form of the handler's parsed arguments. Two requests that
/// mean the same arguments share it whatever their key order, whitespace, or number
/// spelling; `command_id` is the receipt key and not part of it.
#[must_use]
pub fn request_identity(name: &str, normalized: &CanonicalJson) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(IDENTITY_DOMAIN.as_bytes());
    h.update([0]);
    h.update(name.as_bytes());
    h.update([0]);
    h.update(normalized.as_str().as_bytes());
    h.finalize().into()
}

/// The stored reply of a finished command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandResult {
    pub http_status: u16,
    /// The JSON body as sent.
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReceiptStatus {
    /// Inserted with the command's intent; a concurrent duplicate fails its insert.
    InProgress,
    Completed(CommandResult),
    /// Was `in_progress` at a daemon restart; never re-executed.
    UnknownAfterCrash,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandReceipt {
    pub command_id: CommandId,
    /// The token that created it; a receipt is visible only to that token.
    pub token: TokenId,
    /// SHA-256 of the canonical request.
    pub request_sha256: [u8; 32],
    pub status: ReceiptStatus,
}

/// What to do with a request whose `command_id` may already have a receipt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReceiptLookup {
    /// No receipt: the command runs.
    New,
    /// 409 `{ code: "in_progress", retry_after }`.
    InProgress,
    /// Same token and request: the stored status and body.
    Replay(CommandResult),
    /// Another token or another request: 409 `{ code: "conflict" }`, revealing nothing
    /// about the receipt.
    Conflict,
    /// 409 `{ code: "unknown_after_crash" }`.
    UnknownAfterCrash,
}

/// Classifies a request against the existing receipt for its `command_id`. Ownership and
/// the request hash are checked before the receipt's status, so another token learns
/// nothing, not even whether the command is still running.
#[must_use]
pub fn check_receipt(
    existing: Option<&CommandReceipt>,
    token: TokenId,
    request_sha256: &[u8; 32],
) -> ReceiptLookup {
    let Some(r) = existing else {
        return ReceiptLookup::New;
    };
    if r.token != token || &r.request_sha256 != request_sha256 {
        return ReceiptLookup::Conflict;
    }
    match &r.status {
        ReceiptStatus::InProgress => ReceiptLookup::InProgress,
        ReceiptStatus::Completed(res) => ReceiptLookup::Replay(res.clone()),
        ReceiptStatus::UnknownAfterCrash => ReceiptLookup::UnknownAfterCrash,
    }
}

// ---- launch commands (`docs/design/supervisor.md` §2.2) ----------------------------------------

/// The arguments of `spawn`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SpawnArgs {
    pub agent: Agent,
    pub cwd: String,
    /// A first prompt: Codex's positional argument, or a queued input for Claude.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prompt: Option<String>,
    /// The task given at spawn (`thread_registered.task`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub task: Option<String>,
    /// Run the agent in a new git worktree of `cwd`'s repository
    /// (`docs/design/o1-orchestration.md` D5). Omitted when absent, so a spawn without it
    /// keeps its canonical form.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub worktree: Option<WorktreeArgs>,
    /// The thread's name (`docs/design/r2-role-tag.md` D3), owner only. Omitted when absent,
    /// and an explicit `null` reads as omitted, so an unnamed spawn keeps its canonical form.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub name: Option<ThreadName>,
}

/// `spawn`'s worktree request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct WorktreeArgs {
    /// The commit the worktree's branch starts at (`HEAD` when absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub base_ref: Option<String>,
}

/// The arguments of `resume`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ResumeArgs {
    pub thread_id: ThreadId,
    /// The launch the client read as current; another current launch is `launch_changed`.
    pub expected_launch_id: LaunchId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prompt: Option<String>,
}

/// The arguments of `stop`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct StopArgs {
    pub thread_id: ThreadId,
    /// When given, the current launch must be this one (`launch_changed` otherwise).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_launch_id: Option<LaunchId>,
    /// The owner's assertion that the exited launch `expected_launch_id` has ended
    /// (`docs/design/supervisor-recovery.md` §2.5): an owner token only, with
    /// `expected_launch_id`. Omitted when false, so a plain stop keeps its canonical form.
    #[serde(default, skip_serializing_if = "is_false")]
    #[ts(as = "Option<bool>", optional)]
    pub assume_dead: bool,
}

#[allow(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde's skip_serializing_if passes a reference"
)]
fn is_false(b: &bool) -> bool {
    !*b
}

/// The arguments of `close`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CloseArgs {
    pub thread_id: ThreadId,
    pub expected_launch_id: LaunchId,
    /// Stop a live current launch first; absent means false.
    #[serde(default)]
    pub stop: bool,
}

/// Whether a spawn or resume started its process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LaunchOutcome {
    Started,
    SpawnFailed,
}

/// The success body of `spawn`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[schemars(extend("required" = ["thread_id", "launch_id", "input_id", "outcome"]))]
pub struct SpawnResult {
    pub thread_id: ThreadId,
    pub launch_id: LaunchId,
    /// The first prompt's input; `null` without one.
    pub input_id: Option<InputId>,
    pub outcome: LaunchOutcome,
    /// The worktree record of `spawn --worktree`, `null` without one. Always sent, but
    /// optional to a reader: a receipt stored before it existed replays without it.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree: Option<WorktreeChanged>,
}

/// The success body of `resume`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[schemars(extend("required" = ["launch_id", "input_id", "outcome"]))]
pub struct ResumeResult {
    pub launch_id: LaunchId,
    pub input_id: Option<InputId>,
    pub outcome: LaunchOutcome,
}

/// How a stop ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum StopOutcome {
    /// This stop sealed and killed the launch.
    Stopped,
    /// The launch had already exited with its death confirmed.
    AlreadyExited,
    /// The owner's assertion confirmed the launch's end, now or earlier; only for a request
    /// with `assume_dead`.
    Asserted,
}

/// The success body of `stop` (`docs/design/supervisor.md` §2.2). Every field is always
/// present, `exit_code` and `signal` as `null` when unknown, and each is in the JSON
/// Schema's `required` list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[schemars(extend("required" = [
    "launch_id",
    "outcome",
    "death_confirmed",
    "confirmed_within_deadline",
    "exit_code",
    "signal"
]))]
pub struct StopResult {
    pub launch_id: LaunchId,
    pub outcome: StopOutcome,
    /// The launch's process tree was proven dead.
    pub death_confirmed: bool,
    /// Death was confirmed and proven at or before the request's start + 5 s.
    pub confirmed_within_deadline: bool,
    /// The leader's exit code; `null` when the waiter had not reported an exit, and for
    /// `already_exited` (the launch's own `launch_exited` carries it).
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
}

/// The success body of `close`: `stop` is the result of the stop a `close --stop` ran, and
/// `null` when none ran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[schemars(extend("required" = ["thread_id", "stop"]))]
pub struct CloseResult {
    pub thread_id: ThreadId,
    pub stop: Option<StopResult>,
}

// ---- send-side commands (`docs/design/supervisor-send.md` §2.2) -------------------------------

/// The arguments of `send`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SendArgs {
    pub thread_id: ThreadId,
    pub text: String,
    /// The client's claim of where the text came from; `cli` when absent. Informational.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin: Option<InputOrigin>,
}

/// The success body of `send`: the input, `queued` or `rejected` with its reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[schemars(extend("required" = ["input_id", "state", "reject_reason"]))]
pub struct SendResult {
    pub input_id: InputId,
    pub state: InputState,
    /// `null` unless `state` is `rejected`.
    pub reject_reason: Option<RejectReason>,
}

/// The arguments of `ready`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ReadyArgs {
    pub thread_id: ThreadId,
    /// When given, the current launch must be this one (`launch_changed` otherwise).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_launch_id: Option<LaunchId>,
    /// The open cards of the expected launch the owner confirmed are gone from the screen:
    /// the command closes them as `superseded` and asserts readiness, only when they are
    /// exactly the launch's open cards (`card_open` otherwise). Requires
    /// `expected_launch_id`; distinct and non-empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dismiss_approval_ids: Option<Vec<ApprovalId>>,
}

/// The success body of `ready`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
pub struct ReadyResult {
    pub launch_id: LaunchId,
}

/// The arguments of `key`: 1 to `MAX_KEYS` tokens; with `approval_id`, every token before
/// the last is a navigation key of the row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct KeyArgs {
    pub thread_id: ThreadId,
    pub launch_id: LaunchId,
    pub keys: Vec<KeyToken>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approval_id: Option<ApprovalId>,
}

/// What a `key` request knew of its unit when it replied.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum KeyOutcome {
    /// Every byte was written and the `human_write` committed.
    Written,
    /// Some bytes may have reached the CLI; the `human_write` committed.
    Incomplete,
    /// No recorded outcome was known at the reply; the daemon records it later.
    Pending,
}

/// The success body of `key`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[schemars(extend("required" = ["outcome", "bytes_written"]))]
pub struct KeyResult {
    pub outcome: KeyOutcome,
    /// `null` for `pending`.
    #[serde(
        serialize_with = "crate::wire::ser_opt_safe_u64",
        deserialize_with = "crate::wire::opt_safe_u64"
    )]
    pub bytes_written: Option<u64>,
}

/// The arguments of `input_resolve`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct InputResolveArgs {
    pub input_id: InputId,
    /// `true`: the owner saw it delivered (`acked`); `false`: `dismissed`.
    pub delivered: bool,
}

/// The arguments of `input_cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct InputCancelArgs {
    pub input_id: InputId,
}

/// The success body of `input_resolve` and `input_cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
pub struct InputCommandResult {
    pub input_id: InputId,
    pub state: InputState,
}

// ---- task report (`docs/design/o1-orchestration.md` D2) -------------------------------------

/// The longest `task_set` summary in UTF-8 bytes; a longer one is `bad_args`.
pub const MAX_TASK_SUMMARY_BYTES: usize = 4096;

/// The arguments of `task_set`: a worker's (or its parent's, or the owner's) report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TaskSetArgs {
    pub thread_id: ThreadId,
    pub to: TaskState,
    /// At most [`MAX_TASK_SUMMARY_BYTES`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub summary: Option<String>,
}

/// The success body of `task_set`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
pub struct TaskSetResult {
    pub thread_id: ThreadId,
    pub task_state: TaskState,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PR10a2-CL-8 `command::stop_args_canonical`: `assume_dead: false` serializes without the
    /// key, so a plain stop's canonical arguments are 10a1's; `true` is a key of its own.
    #[test]
    fn stop_args_canonical() {
        let t = ThreadId::from_u128(7);
        let l = LaunchId::from_u128(1);
        let plain = StopArgs {
            thread_id: t,
            expected_launch_id: Some(l),
            assume_dead: false,
        };
        let v = serde_json::to_value(&plain).unwrap();
        assert!(v.get("assume_dead").is_none(), "{v}");
        let ten_a1 = serde_json::json!({ "thread_id": t, "expected_launch_id": l });
        assert_eq!(
            CanonicalJson::of(&plain).unwrap(),
            CanonicalJson::of(&ten_a1).unwrap()
        );
        let back: StopArgs = serde_json::from_value(ten_a1).unwrap();
        assert_eq!(back, plain);
        let asserted = StopArgs {
            assume_dead: true,
            ..plain.clone()
        };
        let v = serde_json::to_value(&asserted).unwrap();
        assert_eq!(v["assume_dead"], serde_json::json!(true));
        assert_ne!(
            request_identity("stop", &CanonicalJson::of(&plain).unwrap()),
            request_identity("stop", &CanonicalJson::of(&asserted).unwrap())
        );
    }
    /// R2-C1 (`docs/design/r2-role-tag.md` D3): a spawn without `name`, and one with
    /// `name: null`, hash to the identity stored before the field existed; a named spawn is
    /// a request of its own.
    #[test]
    fn spawn_identity_fixture() {
        // `request_identity("spawn", …)` of these arguments before `name` existed.
        const BEFORE: &str = "8958d7bd8f90672683fd9000568973e6d3d22d31e8f5cfc71d83981216fca208";
        let hex = |id: [u8; 32]| id.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let identity = |v: serde_json::Value| {
            let a: SpawnArgs = serde_json::from_value(v).unwrap();
            hex(request_identity("spawn", &CanonicalJson::of(&a).unwrap()))
        };
        let base = serde_json::json!({ "agent": "claude", "cwd": "/work/repo", "prompt": "hi" });
        assert_eq!(identity(base.clone()), BEFORE);
        let mut null = base.clone();
        null["name"] = serde_json::Value::Null;
        assert_eq!(identity(null), BEFORE);
        let mut named = base;
        named["name"] = serde_json::json!("orchestrator");
        assert_ne!(identity(named), BEFORE);
    }
}
