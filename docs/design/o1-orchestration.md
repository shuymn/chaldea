# O1: Orchestration Base (main path)

O1 (`docs/mvp-design.md` §4, PR 16 without `worktree remove`) closes M3: an orchestrator outside Chaldea (a Claude Code session with the owner token) spawns a worker in its own worktree and learns its outcome from one `wait`, without reading the screen. Code, bounds, and fixtures: `o1-orchestration-impl-notes.md`.

## 1. Acceptance criteria (M3 dogfooding)

They replace P-4: one run on macOS with real Claude Code, CLI only, repository `/work/repo`, rows in run order. Claude runs `chaldea` unprompted; `touch` is set to **ask**. The brief carries a unique value V: `touch ask-V`, write V to `o1-check.txt` uncommitted, `mailbox send --to-human` a report with V, then `task set completed`. Windows is not in M3 (D6).

| ID | Criterion | Source | Pass / fail | Real check |
|---|---|---|---|---|
| O1-1 | When the orchestrator runs `chaldea spawn --agent claude --cwd /work/repo --worktree --task <t> --prompt <brief>`, it shall create branch `chaldea/<id>` at `<worktree_base>/<id>` from `HEAD` and run Claude there, the record `active`, owned by the new thread. | mvp §2.6; dogfooding (hand-made worktree) | Pass: all hold. | `spawn`'s `worktree` record (base shown); `git worktree list --porcelain`. |
| O1-3 | While the worker's turn waits on an approval card, `chaldea wait <thread> --until task` shall exit 0 with `awaiting_approval` and `task_state` `active`. | dogfooding (`inspect` loop) | Pass: exit 0, both fields. | First `wait`; answer through `key --approval`; wait again. |
| O1-2 | When the worker sends its report and then sets `completed`, `wait --until task` shall exit 0 with `completed`, and `chaldea mailbox <thread>` shall list the report with V. | P-4; dogfooding (no outcome signal, no channel) | Pass: exit 0, V listed, no screen read. Fail: otherwise. | Second `wait`; `mailbox`. A second worker told to report `blocked` returns `blocked`. |
| O1-4 | After `chaldea stop <thread>` and a daemon restart, `o1-check.txt` with V and the record (path, branch, owner, `active`) shall be unchanged. | P-4; CL-21 | Pass: equal before and after. Fail: otherwise. | `git status --porcelain` and the file; `GET /api/worktrees` before and after. |

## 2. Decisions

**D1. Agent tokens** (mvp §2.5, §2.9). Each reservation transaction (`spawn`, `resume`) issues and persists an `agent` token for the thread and launch beside the hook token, so a refused reservation mints neither. The launch env adds `CHALDEA_AGENT_TOKEN` to `CHALDEA_URL` and `CHALDEA_THREAD_ID`. The existing check (`verify_hash_in`) holds it to its live current launch; restart and `close` revoke it. **CLI credential mode**, chosen first: when `CHALDEA_THREAD_ID` or `CHALDEA_URL` is set (launch context), the CLI requires `CHALDEA_AGENT_TOKEN` and a URL exactly `http://127.0.0.1:<port>` or `http://localhost:<port>`, else fails naming the variable; it never resolves the state directory or reads the owner token file, and `open` and `daemon` are refused. `task set` and `mailbox` default to that thread.

**D2. A worker reports with a message, then `task set`** (contract change): new kind `mailbox_to_human { message_id, from_thread_id, body: Content, in_reply_to | null }` on the sender's thread stream; `mailbox_message` is unchanged. A new kind is additive, so `schema_version` stays 1 (mvp §2.1), and the store change is triggers only; a nullable `to_thread_id` was rejected because its `CHECK` change rebuilds `events`. Any agent may send to the human; the owner gets 400 `bad_args`. `chaldea mailbox [<thread>]` lists the messages stored on that stream (`mailbox_message` to it, `mailbox_to_human` from it). `task_set { thread_id, to, summary? }` → `{ thread_id, task_state }` (summary ≤ 4 KiB); `mailbox_send { to_thread_id | null, body, in_reply_to? }` → `{ message_id }` (body ≤ 256 KiB). Both answer 409 `thread_closed` on a closed thread (mvp §2.11).

**D3. Thread-to-thread orchestration is off M3's path;** existing §2.5 grants cover it.

**D4. `wait --until task`** (extends `docs/design/wait-turn.md`). Holds when `task_state` is `blocked`, `completed`, `failed`, or `cancelled`, or `needs-owner` holds. Exit 0 means the condition matched (the summary says which); other exits as `wait`. CLI-only.

**D5. `spawn --worktree [--base <ref>]`.** `spawn` args gain `worktree?: { base_ref? }`; `cwd` is inside the repository; the launch runs at the worktree root; `SpawnResult` gains `worktree` (record or `null`). Every git call is a tracked child under the shared spawn lock (`CREATE_NO_WINDOW` on Windows), outside the workspace probe's `GitSlot`, reaped by shutdown. Creations run concurrently under git's own locks.

1. Resolve the top level, `base_ref` (default `HEAD`, passed after `--end-of-options`) to `base_commit`, and `worktree_base`. Failure: 409 `worktree_failed`, nothing recorded.
2. Commit `worktree_changed { creating, owner_thread_id: null }`.
3. Run `git worktree add`. Failure: D7 settles the record; 409 `worktree_failed` with `worktree_id` (`ErrorBody`, additive), which the CLI prints with the record from `GET /api/worktrees`.
4. One writer transaction: check this command's `creating` row, set it `active` owned by the new thread, apply the reservation guard, append `launch_reserved { worktree_id }`. A later PTY failure is the existing `spawn_failed` result, with the record.

The CLI cutoff for `spawn --worktree` exceeds the creation bounds plus the spawn stage, one `command_id` across retries, so it never exits 4 while an unnamed launch may start.

**D6. `worktree_base` is git config `chaldea.worktreeBase`**, read in the repository, so the repository value wins over the global one, and the default `<state_dir>/wt` applies only when the key is absent. It must be absolute, else `worktree_failed`. Rejected: a per-spawn flag, a Chaldea config file. The real Windows check stays P-24 (deferred); Windows CI uses a short base.

**D7. Reconciliation deletes nothing.** At startup, after the supervisor exists and before serving, the daemon reads `creating` rows, runs read-only `git worktree list --porcelain` outside the writer under a short bound and the shutdown gate, then commits transitions for rows still `creating`: registered with a usable checkout → `active`, owner unchanged (the human when no reservation took it); unregistered and absent → `failed`; anything ambiguous → `uncertain`; a git error leaves `creating`. A live step-3 failure is settled alike after git exits. Nothing is pruned or removed. `close` passes ownership to the parent or the human in its job. Nothing sets `released`.

## 3. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| O1-C1 | An agent token is persisted only by its launch's reservation, works only for its live current launch, and is revoked at `close` and restart. | §2.5, §2.9 | `agent_token_lifetime` |
| O1-C2 | `task set` by self or the direct parent is accepted; a grandparent gets 403, an unrelated token 404, nothing appended. | §2.2, §2.5 | `task_set_scope` |
| O1-C3 | Agent mail to a non-parent, non-child is refused; to the human it lands on the sender's stream; the store refuses any other stream or no sender. | §2.1, §2.5 | `mailbox_send_scope`; `store::mailbox_to_human_stream`; `migration_v4_to_v5` |
| O1-C4 | `creating` commits before `git worktree add` starts. | §2.6 | `worktree_creating_before_add` |
| O1-C5 | After a crash between `git worktree add` and the reservation, startup reconciles per D7, deleting nothing. | §2.6; §4 O1 | `worktree_reconcile_outcomes` |
| O1-C6 | A reservation on a worktree not `active` or `released`, `removed` included, is refused; those two pass. | CL-18 | `reservation_worktree_states` |
| O1-C7 | No exit, close, or restart removes files, registration, or an unpublished commit. | CL-21 | `worktree_survives_exit_close_restart` |
| O1-C8 | `git worktree add` and reconciliation git start only under the spawn lock. | AGENTS.md PTY seam | `worktree_git_waits_for_spawn_lock` |
| O1-C9 | `close` passes ownership to the parent, else the human; a refused close keeps it. | §2.6, §2.11 | `close_passes_worktree_owner` |
| O1-C10 | `wait --until task` holds exactly on D4's conditions. | D4 | `wait_conditions`; `wait_until_task_e2e` |
| O1-C11 | In launch context the CLI never reads the owner token or resolves the state directory, and fails without an agent token. | D1; invariant 5 | `dispatch_launch_context` |

## 4. Canonical-doc changes (with the implementation)

- `docs/mvp-design.md`: §2.1 (`mailbox_to_human`); §2.4 (D2, D4, D5, `worktree_failed`, `ErrorBody.worktree_id`); §2.5 agent token row, `mailbox send` agent cell ("and the human"); §2.6 (tracked child, not `process-wrap`; D6, D7); §4 O1 test line; §6.1 `P-4 (M3)` = O1-1 to O1-4, in the checklist; §6.2 CL-21 falsifier.
- `event-store.md` (V5), `http-surface.md`, `wait-turn.md`; `docs/architecture.md` §1; `README.md`.

## 5. Slices

1. **O1a: report path** (D1 to D4). Done: O1-C1 to O1-C3, O1-C10, O1-C11; O1-2, O1-3 without `--worktree`.
2. **O1b: worktrees** (D5 to D7). Done: O1-C4 to O1-C9 on macOS and Windows CI; §1, M3's check.

## 6. Risks and limits

- **Codex workers:** Codex's default `shell_environment_policy` drops names containing `TOKEN`, and its sandbox may block localhost (**unverified**); D1 then fails clearly. M3 checks Claude only.
- **A worker that never reports** is seen only at the timeout or its exit. A terminal `task_state` kept across a resume matches at once. Out of scope: the other hand-orchestration friction (`unknown` turn, `input_gate_timeout`, a dialog swallowing input).
- **Not a sandbox:** a same-user worker can read the owner token file.
- **Hand removal:** the record stays `active`; a resume there ends `spawn_failed`.
- **Daemon stall:** past the cutoff the CLI exits 4; `GET /api/threads` shows the thread.
- Git lock contention or an existing id directory fails a creation. `in_reply_to` is unchecked. No death-proof work.
