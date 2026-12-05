# O1 Orchestration: Implementation Notes

Companion to `o1-orchestration.md`: where the code goes and what the tests set up. The design's decisions (D1 to D7) and claims (O1-C1 to O1-C11) bind; this file does not add behaviour.

## What already exists

- **Grants:** `crates/core/src/auth.rs` `grant` has the agent column (`ChildrenOfSelf`, `SelfAndDirectChildren`, `ParentAndChildren`); `may_act_on_thread` evaluates them. `MVP_COMMANDS` lists `task_set` and `mailbox_send`; with no handler registered the guard answers `501 not_implemented` (`crates/daemon/src/http/guard.rs`, step 8).
- **Agent token check:** `crates/daemon/src/http/auth.rs` `verify_hash_in` accepts an agent token only while its launch is the thread's current one and has no exit reason. Restart revokes `TokenSelector::LaunchScoped` (`supervisor/restart.rs`), `close` revokes `TokenSelector::Thread` (`supervisor/commands.rs`).
- **Spawn by an agent:** `SpawnHandler::prepare` (`supervisor/commands.rs`) already sets the parent from `Grant::ChildrenOfSelf`; `caller()` maps an agent token to `Actor::Thread`.
- **Store:** `task_set` with its paired `status_changed(TaskState)` check (`store/write_tx.rs`), the `mailbox_message` stream check (`store/schema.rs`, events table), `worktree_changed` projected into `proj_worktrees` (`store/project.rs`), `GET /api/worktrees` and its scope (`http/sync_api.rs`, `http/scope.rs`).
- **Reservation guard:** the resume branch of `reservation_job` (`supervisor/ops.rs`) refuses a previous launch's worktree that is not `active` or `released`.
- **Git child:** `supervisor/workspace.rs` `common_dir` runs git through `TrackedChild::spawn` (spawn lock, admission, deadline), `no_console_window`, and the `GIT_LOCAL_ENV` scrub.
- **`wait`:** `crates/cli/src/agent_cmd.rs` `Client::wait` decides `Until` on `ThreadSummary`, which carries `task_state`.

## Core (`crates/core`)

- `command.rs`: `TaskSetArgs { thread_id, to, summary? }`, `TaskSetResult { thread_id, task_state }`; `MailboxSendArgs { to_thread_id: Option<ThreadId>, body, in_reply_to? }`, `MailboxSendResult { message_id }`; `SpawnArgs.worktree: Option<WorktreeArgs { base_ref: Option<String> }>` (optional, omitted when absent); `SpawnResult.worktree: Option<WorktreeChanged>`. Regenerate the TS and JSON Schema contracts.
- `payload.rs`: `MailboxMessage.to_thread_id: Option<ThreadId>`.
- `http.rs`: `ErrorCode::WorktreeFailed` (409).
- `launch.rs`: `LaunchInput.agent_token`; `plan` adds `CHALDEA_AGENT_TOKEN`. The env test that asserts the variable is absent (`launch.rs`, the scrub test) changes to assert the minted value replaces an inherited one.

## Daemon

- **Tokens (D1):** `LaunchReq` gains an `agent_token: MintedToken` minted in `prepare` (spawn and resume); `reservation_job` inserts it with `TokenKind::Agent` beside the hook token's `token_insert`.
- **`task_set` handler:** `target(tx, auth, Action::TaskSet, thread)`, then append `task_set` and the reducer's `status_changed` in one job (`StateInput::TaskSet`). A set to the current state appends `task_set` only. `summary` above 4 KiB is `bad_args` in `prepare`.
- **`mailbox_send` handler:** recipient a thread: `target` with `Action::MailboxSend` on the recipient; append on `thread:<to>`. Recipient `null`: an agent token only (owner: `bad_args`); append on `thread:<from>`. `body` through `prepare_content` (blob above the inline limit), at most `MAX_PROMPT_BYTES`.
- **Schema:** the `mailbox_message` check becomes: `stream_id = 'thread:' || to_thread_id`, or `to_thread_id IS NULL AND stream_id = 'thread:' || from_thread_id`. Changing a check on `events` is a physical DDL change, so it is a new migration in `schema::MIGRATIONS` with its fingerprint (`docs/design/event-store.md` §2.4 "Migrations and projection versions"); no stored event changes.
- **Worktree creation (D5):** a `worktree.rs` beside `workspace.rs`, reusing `TrackedChild::spawn`. Steps 1 and 3 share one git bound for the whole creation (proposed 120 s; the spawn's reply deadline is 30 s, so the CLI's `in_progress` retry covers a slow checkout). The `creating` job and the reservation job are separate writer jobs; the reservation job takes the worktree row, requires `creating` with this command's `worktree_id`, and appends `worktree_changed { active, owner_thread_id: thread }` on the host stream with `thread_registered`. The thread's `cwd` is the worktree path; its `workspace_id` is the repository's (common directory).
- **`worktree_id`:** 8 random hex; the store refuses a duplicate id before step 2. `repo` is the canonical top level of `cwd`.
- **Reconciliation (D7):** a restart reconciler beside the others in `supervisor/restart.rs`, after the launch reconcilers; git through the same child path with the creation bound. `close` appends `worktree_changed` with the new owner in its job for every worktree the closed thread owns.

## CLI (`crates/cli`)

- `args.rs`: `spawn --worktree [--base <ref>]`; `task set <state> [--summary <text>] [--thread <id>]`; `mailbox send (<thread> | --to-human) [--reply-to <message_id>] -- <body>`; `mailbox [<thread>]`; `Until::Task` (`--until task`).
- `agent_cmd.rs` `connect`: when `CHALDEA_AGENT_TOKEN` is set, `Client.token` is it and `discover` returns the port parsed from `CHALDEA_URL` (a malformed URL is an error naming the variable); the owner token file is not opened. A 401 says the agent token is no longer valid (its launch ended or the daemon restarted). Without `--thread`, `task set` and `mailbox` use `CHALDEA_THREAD_ID`; with an owner token and no `--thread` they are a usage error.
- `mailbox` listing: page `GET /api/events` forward over the thread stream and print the `mailbox_message` events (`message_id`, sender, recipient, body; a blob body fetched through `/api/blobs`).

## Test setup

- Agent tokens in daemon tests: spawn FakeCli threads and read `CHALDEA_AGENT_TOKEN` from the child's env (a FakeCli mode that prints its env), or insert tokens with the store's `token_insert` for pure authorization tests (`task_set_grandparent_refused`: owner spawns A; A's token spawns B; B's token spawns C; A's token on C is 403, B's is accepted).
- Worktree tests use a real `git` in a temporary repository under the test's temp directory; Windows CI sets `chaldea.worktreeBase` to a short root inside the runner's temp directory.
- `worktree_creating_before_git` and `worktree_crash_after_add` need two supervisor test hooks: before step 3, and between step 3 and the reservation job. The crash test drops the supervisor at the second hook and starts a new one on the same store.
- `worktree_git_waits_for_spawn_lock`: hold `with_spawn_lock` in the test, start a `spawn --worktree`, and assert that no `git` child starts and no `creating` record exists until the lock is released.
