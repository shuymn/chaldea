# O1: Orchestration Base (main path)

O1 (`docs/mvp-design.md` §4, PR 16 without `worktree remove`) closes M3. An orchestrator outside Chaldea (a Claude Code session using the CLI with the owner token) spawns a worker in its own worktree, briefs it, and learns its outcome from one `wait`, without reading the screen. Code locations and fixtures: `o1-orchestration-impl-notes.md`.

## 1. Acceptance criteria (M3 dogfooding)

They replace P-4. Checked on macOS with real Claude Code through the CLI only, in a repository at `/work/repo` where the worker may run `chaldea` without a permission prompt. Windows is not in M3 (D6).

| ID | Criterion | Source | Pass / fail | Real check |
|---|---|---|---|---|
| O1-1 | When the orchestrator runs `chaldea spawn --agent claude --cwd /work/repo --worktree --task <task> --prompt <brief>`, Chaldea shall create branch `chaldea/<id>` at `<worktree_base>/<id>` from `HEAD`'s commit and run Claude there, with the record `active` and owned by the new thread. | mvp §2.6; dogfooding (hand-made worktree) | Pass: record printed, listed by git, Claude's cwd is its path. Fail: otherwise. | `spawn`; `git worktree list`; `inspect --json`. |
| O1-2 | When the worker runs `chaldea mailbox send --to-human -- <report>` and then `chaldea task set completed --summary <line>` (or `blocked`, `failed`), the orchestrator's `chaldea wait <thread> --until task` shall exit 0 with that `task_state`, and `chaldea mailbox <thread>` shall list the report from the worker. | P-4; dogfooding (no outcome signal, no channel) | Pass: exit 0, state and message listed, no screen read. Fail: timeout, wrong state, no message. | The brief says how to report; one `wait --until task --timeout 30m`, then `mailbox`; once `completed`, once `blocked`. |
| O1-3 | While the worker's turn waits on an approval card or the thread has attention, `chaldea wait <thread> --until task` shall exit 0 with that summary. | dogfooding (`inspect` loop for attention) | Pass: exit 0 with it. Fail: timeout. | A brief needing an unallowed tool. |
| O1-4 | When the worker left uncommitted changes in its worktree, after `chaldea stop <thread>` and a daemon restart, the changes and the record (path, branch, owner, `active`) shall be unchanged. | P-4; CL-21 | Pass: changes listed. Fail: files or record lost. | `stop`; daemon restart; `git status --porcelain`; `inspect --json`. |

## 2. Decisions

**D1. Agent tokens** (mvp §2.5, §2.9). Every reservation transaction (`spawn`, `resume`) inserts an `agent` token for the thread and launch beside the hook token, so a refused reservation mints neither. The launch env adds `CHALDEA_AGENT_TOKEN` to the existing `CHALDEA_URL` and `CHALDEA_THREAD_ID`. The existing check (`http/auth.rs` `verify_hash_in`) holds it to its launch while current and not exited; restart and `close` revoke it. Scope: the §2.5 agent column, unchanged. **CLI:** with `CHALDEA_AGENT_TOKEN` set, `chaldea` uses it and `CHALDEA_URL`'s port, reads neither the owner token nor the state directory, and defaults `task set` and `mailbox` to `CHALDEA_THREAD_ID`. Rejected: state-directory discovery (`CHALDEA_*` is scrubbed, losing a non-default state dir, and the owner token sits there).

**D2. A worker reports with `task set`, and its message goes to the human** (contract change). `task set` wakes `wait` (D4); the message carries the body. `mailbox_message.to_thread_id` becomes `ThreadId | null`, where `null` addresses the human; such a message is stored on the sender's thread stream, since the human has no stream. Any agent may send to the human; the owner cannot (400 `bad_args`). `chaldea mailbox [<thread>]` lists the thread stream's messages, both directions. Commands: `task_set { thread_id, to, summary? }` → `{ thread_id, task_state }` (`summary` at most 4 KiB); `mailbox_send { to_thread_id, body, in_reply_to? }` → `{ message_id }` (`body` at most 256 KiB, as a prompt). Rejected: the summary alone (no body); a human stream (a new stream kind in the Sync Seam).

**D3. Thread-to-thread orchestration is not on M3's path.** A worker spawning, messaging, and setting the task of children works through the existing §2.5 grants once D1 issues tokens; O1 adds nothing for it and checks it on no real host.

**D4. `wait --until task`** (extends `docs/design/wait-turn.md`). Holds when `task_state` is `blocked`, `completed`, `failed`, or `cancelled`, or when `needs-owner` holds (attention, or `awaiting_approval`). Exits as `wait` does (0, 1 on exit without it, 4 at the timeout). It reads the existing `ThreadSummary`, so it is CLI-only. A message alone does not wake it.

**D5. `spawn --worktree [--base <ref>]`.** `spawn` args gain `worktree?: { base_ref? }`; `cwd` is inside the repository; the launch runs at the worktree's root; `SpawnResult` gains `worktree` (record or `null`). Git runs as the workspace probe's does: a tracked child under the shared spawn lock (`with_spawn_lock`), `CREATE_NO_WINDOW` on Windows.

1. Resolve the top level, `base_ref` (default `HEAD`) to `base_commit`, and `worktree_base`; failure: 409 `worktree_failed`, nothing recorded.
2. Commit `worktree_changed { state: creating, owner_thread_id: null, created_by }`.
3. Run `git worktree add -b chaldea/<id> <worktree_base>/<id> <base_commit>`.
4. Success: the reservation job also records `active`, owned by the new thread. Failure: D7 records the outcome; the spawn answers `worktree_failed`.

**D6. `worktree_base` comes from git config `chaldea.worktreeBase`.** Read in the repository, so it is per workspace, persistent, and settable globally; absolute, else `worktree_failed`; default `<state_dir>/wt`. Rejected: a per-spawn flag (repeated by every orchestrator) and a Chaldea config file (a new store). The real Windows check stays P-24 (deferred); Windows CI runs the creation tests with a short base.

**D7. Reconciliation deletes nothing.** After a git failure, and at startup for each `creating` record: registered in `git worktree list --porcelain` → `active`, owner unchanged (the human when no reservation took it); unregistered and absent → `failed`; else `uncertain`; a git error leaves `creating` for the next start. No `prune`, removal, or branch deletion. `close` passes ownership to the parent or the human in its job (mvp §2.6). Nothing sets `released`.

## 3. Plan layer

| ID | Claim | Test that fails if it breaks |
|---|---|---|
| O1-C1 | An agent token is minted only by its launch's reservation, works only while that launch is current and live, and dies at restart and `close`. | `supervisor_e2e::agent_token_lifetime`; `reservation_refusal_mints_no_token` |
| O1-C2 | A `task set` from a grandparent's token is 403 and appends nothing; from itself or its parent it is accepted. | `http_commands::task_set_grandparent_refused` |
| O1-C3 | An agent's message to a non-parent, non-child thread is refused; one to the human lands on its own stream, and the store refuses any other. | `http_commands::mailbox_send_scope`; `store::mailbox_stream_check` |
| O1-C4 | The `creating` record commits before git runs. | `worktree_creating_before_git` (pause before git, read the record) |
| O1-C5 | After a crash between `git worktree add` and its record, restart reconciles it and deletes nothing. | `worktree_crash_after_add` (`active`, files intact) |
| O1-C6 | A reservation on a worktree not `active` or `released` (`removed` included) is refused. | `reservation_refuses_worktree_state` (each state) |
| O1-C7 | No exit, close, or restart removes a worktree (CL-21). | `worktree_survives_exit_close_restart` |
| O1-C8 | Worktree git runs only under the spawn lock. | `worktree_git_waits_for_spawn_lock` |
| O1-C9 | `close` passes worktree ownership to the parent, else the human. | `close_passes_worktree_owner` |
| O1-C10 | `wait --until task` holds exactly on D4's states. | CLI unit `wait_conditions` |
| O1-C11 | With `CHALDEA_AGENT_TOKEN` set, the CLI never reads the owner token file. | CLI unit `agent_env_skips_owner_token` |

## 4. Canonical-doc changes (with the implementation)

- `docs/mvp-design.md`: §2.1 `mailbox_message` row; §2.4 commands (D2, D4, D5, `worktree_failed`); §2.5 agent token row and `mailbox send` agent cell; §2.6 (tracked child in place of `process-wrap`, D6, D7); §4 O1 test line; §6.1 P-4 becomes `P-4 (M3)` (O1-1 to O1-4) in the checklist; §6.2 CL-21 falsifier.
- `docs/design/event-store.md` (stream check), `http-surface.md` (`ParentAndChildren`), `wait-turn.md` (D4); `docs/architecture.md` §1 (an orchestrator outside Chaldea, messages to the human); `README.md` status.

## 5. Slices

1. **O1a: report path.** D1, D2, D4. Done when O1-C1 to O1-C3, O1-C10, O1-C11 pass and O1-2, O1-3 pass with a worker spawned without `--worktree`.
2. **O1b: worktrees.** D5 to D7. Done when O1-C4 to O1-C9 pass on macOS and Windows CI and O1-1 to O1-4 pass: M3's check.

## 6. Risks and limits

- **Codex workers:** Codex's default `shell_environment_policy` drops names containing `TOKEN`, and its sandbox may block localhost, so a Codex worker may need user configuration to report (**unverified**); M3 checks Claude only.
- **Permissions:** a worker not allowed `chaldea` raises a card when reporting (O1-3).
- **A worker that never reports** is seen only at the timeout, or on exit (exit 1). Out of scope: a turn left `unknown` after a background test, `input_gate_timeout` on a busy worker, a dialog swallowing an input.
- **Not a sandbox:** a same-user worker can read the owner token file; the agent scope binds cooperating agents. After the daemon stops, a request carries a dead token to whatever owns the port.
- **Hand removal:** a removed worktree stays `active`; a resume into it ends `spawn_failed`.
- **Slow checkout:** past the reply deadline the spawn answers `in_progress`; the CLI retries its `command_id`.
- `in_reply_to` is unchecked. An existing id directory fails the spawn.
- No death-proof work: a worktree's in-use rule is the reservation guard.
