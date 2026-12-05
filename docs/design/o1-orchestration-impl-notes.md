# O1 Orchestration: Implementation Notes

Companion to `o1-orchestration.md`: where the code goes, the bounds, and what the tests set up. The design's decisions (D1 to D7) and claims (O1-C1 to O1-C11) bind; this file adds no behaviour.

## What already exists

- **Grants:** `crates/core/src/auth.rs` `grant` has the agent column (`ChildrenOfSelf`, `SelfAndDirectChildren`, `ParentAndChildren`); `may_act_on_thread` evaluates them. `MVP_COMMANDS` lists `task_set` and `mailbox_send`; with no handler registered the guard answers `501 not_implemented` (`crates/daemon/src/http/guard.rs`, step 8).
- **Agent token check:** `crates/daemon/src/http/auth.rs` `verify_hash_in` accepts an agent token only while its launch is the thread's current one and has no exit reason. Restart revokes `TokenSelector::LaunchScoped` (`supervisor/restart.rs`), `close` revokes `TokenSelector::Thread` (`supervisor/commands.rs` `close_launch`).
- **Spawn by an agent:** `SpawnHandler::prepare` (`supervisor/commands.rs`) sets the parent from `Grant::ChildrenOfSelf`; `caller()` maps an agent token to `Actor::Thread`.
- **Store:** `task_set` with its paired `status_changed(TaskState)` check (`store/write_tx.rs`); `worktree_changed` projected into `proj_worktrees` (`store/project.rs`, an upsert); `GET /api/worktrees` and its scope (`http/sync_api.rs`, `http/scope.rs`).
- **Reservation guard:** the resume branch of `reservation_job` (`supervisor/ops.rs`) refuses a previous launch's worktree that is not `active` or `released`.
- **Git child:** `supervisor/workspace.rs` `common_dir` runs git through `TrackedChild::spawn` (spawn lock, admission, deadline), `no_console_window`, and the `GIT_LOCAL_ENV` scrub, inside the single `GitSlot` lease that shutdown's `git_step` (`supervisor/components.rs`) kills and reaps.
- **`wait`:** `crates/cli/src/agent_cmd.rs` `Client::wait` decides `Until` on `ThreadSummary`, which carries `task_state`. `COMMAND_CUTOFF` is 60 s.
- **Backward reader:** `crates/cli/src/agent_cmd/preview.rs` pages `GET /api/events` with `before_seq`, halving the limit after a body-limit error.

## Core (`crates/core`)

- `command.rs`: `TaskSetArgs { thread_id, to, summary? }`, `TaskSetResult { thread_id, task_state }`; `MailboxSendArgs { to_thread_id: Option<ThreadId>, body, in_reply_to? }`, `MailboxSendResult { message_id }`; `SpawnArgs.worktree: Option<WorktreeArgs { base_ref: Option<String> }>`, omitted when absent so an old request keeps its canonical hash; `SpawnResult.worktree: Option<WorktreeChanged>` with `serde(default)`, so a stored receipt without it still decodes, and `"worktree"` added to its `schemars(extend("required" = …))`, so a new result always carries it (`null` without a worktree). Regenerate the TS and JSON Schema contracts.
- `payload.rs`, `event.rs`: kind `mailbox_to_human` with `MailboxToHuman { message_id, from_thread_id: ThreadId, body: Content, in_reply_to: Option<MessageId> }`; `store/content.rs` lists its `body` as content.
- `http.rs`: `ErrorCode::WorktreeFailed` (409). `ErrorBody` is unchanged.
- `launch.rs`: `LaunchInput.agent_token`; `plan` adds `CHALDEA_AGENT_TOKEN`. The scrub test that asserts the variable absent changes to assert the minted value replaces an inherited one.

## Store (migration V5)

Triggers only, so `events` is never rebuilt and `hook_deliveries`' foreign key to `events` is untouched (V2 and V4 are the precedent: a new trigger, and `events_blob_refs` dropped and recreated in one script inside `BEGIN IMMEDIATE`).

- `events_mailbox_to_human` `BEFORE INSERT ON events WHEN NEW.kind = 'mailbox_to_human'`: `RAISE(ROLLBACK, …)` when `json_type(NEW.payload, '$.from_thread_id') IS NOT 'text'` or `NEW.stream_id IS NOT 'thread:' || json_extract(NEW.payload, '$.from_thread_id')`. Both use `IS NOT`, so each is a definite boolean, and a missing sender is refused.
- `events_blob_refs` dropped and recreated with `UNION ALL SELECT '$.body' WHERE NEW.kind IN ('mailbox_message', 'mailbox_to_human')`.
- `PROJECTION_VERSION` unchanged (no projection reads the kind). Add the V5 fingerprint.
- `migration_v4_to_v5`: build a V4 database holding events of several kinds, a `hook_deliveries` row, and an inline and a blob-backed `mailbox_message` with its `blob_refs`; open with the V5 code; assert the rows are intact and `foreign_key_check` is empty; then append a valid `mailbox_to_human` (inline and blob-backed) and refuse, through raw SQL inserts (the typed path rejects them before the triggers), one on another thread's stream, one with a `null` sender, one with no sender, and a blob-backed one without its ref.

## Daemon

- **Tokens (D1):** `LaunchReq.agent_token: MintedToken`; the reservation job hashes and inserts it with `TokenKind::Agent` beside the hook token's `token_insert`, so it is persisted only by that commit.
- **`task_set`:** `target(tx, auth, Action::TaskSet, thread)`; a closed thread is 409 `thread_closed`; append `task_set` and the reducer's `status_changed` in one job. A set to the current state appends `task_set` only. A summary above 4 KiB is `bad_args` in `prepare`.
- **`mailbox_send`:** a thread recipient goes through `target` with `Action::MailboxSend` and is appended as `mailbox_message` on `thread:<to>`; `null` needs an agent token (owner: `bad_args`) and is appended as `mailbox_to_human` on `thread:<from>`. A closed stream thread is 409 `thread_closed`. The body goes through `prepare_content`, at most `MAX_PROMPT_BYTES`.
- **Worktree git (D5):** `supervisor/worktree.rs`. Each call uses `TrackedChild::spawn` with `no_console_window` and the `GIT_LOCAL_ENV` scrub, held in a shutdown-visible set of worktree children (not the `GitSlot` lease, so a concurrent spawn's workspace probe is not starved); `git_step` kills and reaps that set as it does the slot. Step 1 does not call `workspace_of`: one `git rev-parse --path-format=absolute --show-toplevel --git-common-dir` gives the top level and the `workspace_id` source, then `rev-parse --verify --end-of-options <base>^{commit}` and `config --get chaldea.worktreeBase`, 10 s in total; step 3's `git worktree add -b chaldea/<id> <path> <base_commit>` (both values daemon-made) 120 s. `config --get` returns the repository's value over the global one; exit 1 (key absent) selects the default.
- **CLI cutoff:** `spawn --worktree` uses 10 + 120 + `COMMAND_CUTOFF` = 190 s, retrying one `command_id` on `in_progress`, `outcome_unknown` (503), 408, and transport failures, as the existing loop does; other commands keep 60 s. At the cutoff it exits 4 with a line naming the `command_id`, saying the outcome is unknown, and pointing to `GET /api/threads` and `GET /api/worktrees`.
- **Step 2:** the job reads `worktree(&id)` and refuses a duplicate id itself (the projection upserts); `repo` is the canonical top level; the path is `<worktree_base>/<id>`. Host-stream keys under the one `command_id`: `command_key(cid, 0)` is `thread_registered` (as today), the `creating` append and the `active` append take their own distinct keys (for example `worktree_key(id, "creating")` and `worktree_key(id, "active")`).
- **Step 4:** the reservation job reads the row, requires `creating` with `created_by` this caller and no owner, appends `worktree_changed { active, owner_thread_id: thread }` on the host stream with `thread_registered`, runs the guard shared with resume against that in-transaction state, then appends `launch_reserved { worktree_id }`. A guard refusal rolls the whole job back; a separate job then sets the record `uncertain` and the spawn answers the refusal. The thread's `cwd` is the worktree path; its `workspace_id` is the repository's (common directory).
- **Failure visibility:** an invalid `cwd`: the existing 400. Step 1 failure: 409 `worktree_failed`, no worktree or launch record (the runner's receipt remains). Step 3 failure: one job sets the record `uncertain`, then plain 409 `worktree_failed`. A PTY failure after step 4: `SpawnResult { outcome: spawn_failed, worktree }`. Retained records are in `GET /api/worktrees` (owner token; an agent token does not see a record no thread owns).
- **Restart (D7):** one write job among the restart reconcilers (`supervisor/restart.rs`, startup step 9) sets every `creating` record `uncertain` with a full `worktree_changed`, owner unchanged. No git runs at startup; a second restart writes nothing.
- **`close`:** in `close_launch`'s job, for each worktree the closed thread owns, in `worktree_id` order, append `worktree_changed` with the parent or `null` as owner under `command_key(cid, 1 + i)`.

## CLI (`crates/cli`)

- **Credential mode** in `lib.rs` `command`, before `resolve_state_dir` (`hook-emit` is dispatched earlier and keeps its own variables): launch context when any of `CHALDEA_AGENT_TOKEN`, `CHALDEA_THREAD_ID`, or `CHALDEA_URL` is set. Then `CHALDEA_AGENT_TOKEN` must be present and the URL must be `http://127.0.0.1:<port>` or `http://localhost:<port>` with nothing else (no path, query, or userinfo), else exit 1 naming the variable. `open` and every `daemon` subcommand are refused in launch context. The agent client's `discover` returns that port; a 401 says the agent token is no longer valid (its launch ended or the daemon restarted).
- `args.rs`: `spawn --worktree [--base <ref>]`; `task set <state> [--summary <text>] [--thread <id>]`; `mailbox send (<thread> | --to-human) -- <body>` (no `--reply-to`; `in_reply_to` stays `null`); `mailbox [<thread>]`; `--until task`. With an owner token, `task set` and `mailbox` need the thread.
- **`mailbox` listing:** read the thread stream backward from its head with `before_seq` and preview's halving limit, keep `mailbox_message` and `mailbox_to_human`, and print them oldest first. Every page keeps preview's stream and epoch checks (an epoch change restarts the read). Plain output: a header line per message (`<message_id> <from> -> <to>`, `human` for the human side), the body, a blank line; a blob body is fetched through `/api/blobs`. No `--json`.

## Test setup

- **O1-C1 `agent_token_lifetime`:** a FakeCli spawn whose child prints its env. A pause hook after the reservation commit and before PTY creation reads the `tokens` row (thread, launch). The token works for `task set`; after the launch exits (before `close`) it gets 401; after a `resume` makes a new launch current, the old token gets 401 and the new one works; after `close`, and in a run after a restart, rows have `revoked_at`. A refused `resume` (`launch_changed`) adds no `tokens` row.
- **O1-C2 `task_set_scope`:** owner spawns A; A's token spawns B; B's spawns C. C on C and B on C accepted; A on C 403 (A reads C under self+); an unrelated thread's token on C 404; nothing appended on either refusal.
- **O1-C3 `mailbox_send_scope`:** B to A and A to B are `mailbox_message` on the recipient's stream; C to A refused; B to the human is `mailbox_to_human` on B's stream; owner to the human `bad_args`; a closed recipient `thread_closed`. `store::mailbox_to_human_stream` appends directly: another stream and a missing sender refused.
- **Worktree tests** use real `git` in a temporary repository; Windows CI sets `chaldea.worktreeBase` to a short root in the runner's temp directory.
- **Pause hooks:** one before step 3 (O1-C4 reads the committed `creating` row there), one between step 3 and step 4, and one after the reservation commit before PTY creation (O1-C1).
- **Mailbox CLI fixture:** a thread stream spanning several backward pages (forced by a small page limit and a body-limit halving), with a blob-backed report older than the snapshot window and newer messages; the listing prints all of them oldest first; an epoch change between pages restarts the read.
- **O1-C5 `worktree_crash_after_add`:** a daemon process stopped by a real exit at the hook between step 3 and step 4 (or the launch op aborted and joined there, so it cannot continue); a new daemon on the same store shows the record `uncertain`, with the checkout, its files, and the branch intact.
- **O1-C6 `reservation_worktree_states`:** a resume with the death and session prerequisites met, its worktree set to each state; `active` and `released` reserve, the others answer `worktree_unavailable`.
- **O1-C7:** a dirty file and a commit on `chaldea/<id>` on no remote, checked after exit, `close`, and restart (file, `git worktree list`, the commit).
- **O1-C8 `worktree_git_waits_for_spawn_lock`:** let step 1 finish, hold `with_spawn_lock` at the pause before step 3, assert `git worktree add` has not started until the release.
- **O1-C9:** close a child owning a worktree (owner becomes the parent) and an owner-spawned thread (owner becomes `null`); a refused close (`launch_live`) leaves the owner.
- **O1-C10:** unit `wait_conditions` over the four task states, approval alone, attention alone, active with `idle` (no match), timeout, exit before a match; e2e `wait_until_task_e2e`: a `mailbox_send` alone keeps the wait, the following `task_set` returns it.
- **O1-C11 `dispatch_launch_context`:** through `dispatch_with` with new `Seams` entries observing owner-file reads and state-directory resolution, an owner token file present, `HOME` unset: `task set` with all three variables uses the agent token and reaches neither seam; `CHALDEA_AGENT_TOKEN` alone, and markers without the token, fail naming the missing variable; a URL with a path fails; `open`, `daemon start`, `daemon stop`, and `daemon run` are refused.

## Check during implementation

- The usable-checkout question is avoided (D7 sets `uncertain`), but confirm a killed `git worktree add` leaves no live checkout subprocess past shutdown on macOS and Windows; if one survives, reuse the helper process-tree containment (`host::ProcessTree`) or record it as a limit.
- The 10 s and 120 s git bounds, the 190 s CLI cutoff, and the 4 KiB summary cap are proposals; adjust from a real large-repository checkout.
- Confirm the restart reconciler's `uncertain` job fits startup step 9's admission deadline and changes nothing on a second start.
- Confirm Claude Code's shell tool passes `CHALDEA_AGENT_TOKEN`, `CHALDEA_URL`, and `CHALDEA_THREAD_ID` to `chaldea` unchanged (the M3 run shows it).
- Confirm the thread snapshot lists the open card's `approval_id` with its `launch_id` for O1-3's owner read.
- Confirm `git rev-parse --path-format=absolute` is available in the minimum git version CI and the hosts use.
