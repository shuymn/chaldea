# O1: Orchestration Base (main path)

O1 (`docs/mvp-design.md` §4, PR 16 without `worktree remove`) closes M3: an orchestrator outside Chaldea, holding the owner token, spawns a worker in its own worktree and learns its outcome and report from `wait`, reading the screen only in §1's setup step. Code, bounds, and fixtures: `o1-orchestration-impl-notes.md`.

## 1. Acceptance criteria (M3 dogfooding)

They replace P-4: one run on macOS with real Claude Code, CLI only, repository `/work/repo`, rows in run order. The base commit's `.claude/settings.json` asks for `touch` and allows the file write and `chaldea task set` (impl notes, "M3 runbook"). The brief carries a unique value V: `touch ask-V`, write V to `o1-check.txt` uncommitted, then `task set completed --summary` with V and the initial cwd. Owner reads: the thread snapshot (`GET /api/events?stream_id=thread:<t>&after_seq=9007199254740991`) and `GET /api/worktrees`. No Windows in M3 (D6).

**Setup step (unscored), only while Claude Code has not trusted the source repository:** Claude Code keeps folder trust under the main repository's path, so only a repository's first worktree shows the trust dialog, which blocks binding; `wait --until task` returns on `needs-owner`. Who may answer it (`chaldea key <t> down enter --launch <l>`) follows the impl notes' M3 runbook; then wait for a non-null `snapshot.session`.

| ID | Criterion | Source | Pass / fail | Real check |
|---|---|---|---|---|
| O1-1 | When the orchestrator runs `chaldea spawn --agent claude --cwd /work/repo --worktree --task <t> --prompt <brief>`, it shall create branch `chaldea/<id>` at `<state_dir>/wt/<id>` from `HEAD` and run Claude there, the record `active`, owned by the new thread. | mvp §2.6; dogfooding (hand-made worktree) | Pass: all hold. | `spawn`'s `worktree` record; `git worktree list --porcelain`; `snapshot.thread.cwd`. |
| O1-3 | While the worker's turn waits on an approval card, `chaldea wait <thread> --until task` shall exit 0 with `awaiting_approval` and `task_state` `active`. | dogfooding (`inspect` loop) | Pass: exit 0, both fields. | First scored `wait`; `snapshot.open_approvals[].approval_id`, `snapshot.launch.launch_id`; `key <t> 1 --approval <id> --launch <l>` (allow once); the card seen resolved in the snapshot; wait again. |
| O1-2 | When the worker runs `task set completed --summary <report>`, `wait --until task` shall exit 0 with `completed` and print that summary. | P-4; dogfooding | Pass: exit 0, V printed, no screen read after setup. | Second scored `wait`. A second worker told to report `blocked` returns `blocked` with its summary. |
| O1-4 | After `chaldea stop <thread>` and a daemon restart, `o1-check.txt` with V and the record (path, branch, owner, `active`) shall be unchanged. | P-4; CL-21 | Pass: unchanged. | `git status --porcelain` and the file; `GET /api/worktrees` before and after. |

## 2. Decisions

**D1. Agent tokens** (mvp §2.5, §2.9). Each reservation transaction (`spawn`, `resume`) issues and persists an `agent` token beside the hook token; a refused reservation mints neither. The launch env adds `CHALDEA_AGENT_TOKEN` to `CHALDEA_URL` and `CHALDEA_THREAD_ID`. `verify_hash_in` holds it to its live current launch; restart and `close` revoke it. **CLI credential mode**, chosen first once `spawn`, `send`, or `resume` has read and validated any `--prompt-file`: when any of `CHALDEA_AGENT_TOKEN`, `CHALDEA_THREAD_ID`, or `CHALDEA_URL` is set (launch context), the CLI requires `CHALDEA_AGENT_TOKEN` and a URL exactly `http://127.0.0.1:<port>` or `http://localhost:<port>`, else fails naming the variable; it never resolves the state directory or reads the owner token file, and `open` and `daemon` are refused. `task set` without `--thread` requires a valid `CHALDEA_THREAD_ID`.

**D2. A worker reports with `task set <state> --summary <text>`**, and leaves longer detail in its worktree. `task_set { thread_id, to, summary? }` → `{ thread_id, task_state }`; the summary is at most 4 KiB; a closed thread answers 409 `thread_closed`. The mailbox moves to mvp §4 "Deferred", built when real use shows summary plus worktree files are not enough, or longer reports must be visible remotely; its `501` inventory route stays.

**D3. Thread-to-thread orchestration is off M3's path;** an agent token takes every command and read on any thread of its host except terminal writes and the `stop --assume-dead --launch` assertion (mvp §2.5). A spawn by an agent records its thread as the parent; the parent link grants nothing.

**D4. `wait --until task`** (extends `docs/design/wait-turn.md`). Holds when `task_state` is `blocked`, `completed`, `failed`, or `cancelled`, or `needs-owner` holds. Exit 0 means the condition matched; other exits as `wait`. A task-state match is decided on the thread snapshot: the newest `task_set` at or below its `as_of_seq`, same epoch, is printed as `task_summary` (string or `null`) in the one stdout JSON object. The match counts only once that event is read; otherwise exit 1 with "state observed, report unavailable" on stderr. CLI-only.

**D5. `spawn --worktree [--base <ref>]`.** `spawn` args gain `worktree?: { base_ref? }`; the launch runs at the worktree root; `SpawnResult` gains `worktree` (record or `null`). Every git call is a tracked child under the spawn lock (`CREATE_NO_WINDOW` on Windows), outside `GitSlot`, killed and reaped by shutdown, except as §6 says. Creations overlap.

1. Resolve the top level and common directory (one `rev-parse`) and `base_ref` (default `HEAD`, after `--end-of-options`) to `base_commit`. Failure: 409 `worktree_failed`, no worktree or launch record (an invalid `cwd` keeps its 400).
2. Commit `worktree_changed { creating, owner_thread_id: null }`.
3. Run `git worktree add`. Failure: the record becomes `uncertain` (D7); 409 `worktree_failed`.
4. One writer transaction: check this command's `creating` row, set it `active` owned by the new thread, apply the reservation guard (a refusal rolls all back), append `launch_reserved { worktree_id }`. A later PTY failure is the existing `spawn_failed` result, with the record.

The CLI retries one `command_id` for 190 s (on `in_progress`, 408, 503, transport failures), then exits 4 naming it with an unknown outcome (§6).

**D6. `worktree_base` is `<state_dir>/wt`, not configurable in M3.** The configurable short base path (mvp §2.6) is deferred with P-24.

**D7. An interrupted creation is `uncertain`, and Chaldea deletes nothing** (git's own rollback: §6). At startup one short write job turns every `creating` record `uncertain`, with no git call; a step-3 failure does the same. `close` passes ownership to the parent or the human in its job. Nothing sets `released` or `failed`.

## 3. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| O1-C1 | An agent token is persisted only by its launch's reservation, works only for its live current launch, and is revoked at `close` and restart. | §2.5, §2.9 | `agent_token_lifetime` |
| O1-C2 | `task set` by self, the direct parent, a grandparent, or an unrelated thread's token is accepted. | §2.2, §2.5 | `task_set_scope` |
| O1-C4 | `creating` commits before `git worktree add` starts. | §2.6 | `worktree_creating_before_add` |
| O1-C5 | After a crash between `git worktree add` and the reservation, the record is `uncertain` after restart, files and branch intact. | §2.6; §4 O1 | `worktree_crash_after_add` |
| O1-C6 | A reservation on a worktree not `active` or `released`, `removed` included, is refused; those two pass. | CL-18 | `reservation_worktree_states` |
| O1-C7 | No exit, close, or restart removes files, registration, or an unpublished commit. | CL-21 | `worktree_survives_exit_close_restart` |
| O1-C8 | `git worktree add` starts only under the spawn lock. | AGENTS.md PTY seam | `worktree_git_waits_for_spawn_lock` |
| O1-C9 | `close` passes ownership to the parent, else the human; a refused close keeps it. | §2.6, §2.11 | `close_passes_worktree_owner` |
| O1-C10 | `wait --until task` holds exactly on D4's conditions and prints the latest summary on a task-state match. | D4 | `wait_conditions`; `wait_until_task_e2e` |
| O1-C11 | In launch context the CLI never reads the owner token or resolves the state directory, and fails without a complete agent configuration. | D1; invariant 5 | `dispatch_launch_context` |

## 4. Canonical-doc changes (with the implementation)

Applied: `mvp-design.md` §2.1, §2.4 to §2.6, §4, §6; `supervisor.md` §2.7; `http-surface.md` §2.8; `event-store.md`; `wait-turn.md`; deferred `mailbox` and short base override in `AGENTS.md`, `architecture.md`, `README.md`.

## 5. Slices

1. **O1a: report path** (D1 to D4). Done: O1-C1, O1-C2, O1-C10, O1-C11; O1-2, O1-3 without `--worktree`.
2. **O1b: worktrees** (D5 to D7). Done: O1-C4 to O1-C9 on macOS and Windows CI; §1, M3's check.

## 6. Risks and limits

- **Codex workers** may drop `TOKEN` variables or block localhost (**unverified**); D1 then fails clearly.
- **Report size:** 4 KiB; longer detail stays in the worktree and is not in the report.
- **A worker that never reports** is seen only at the timeout or its exit. A terminal `task_state` kept across a resume matches at once; `wait --until task --input <id>` passes over a report made before that input (`r2-role-tag.md` D5).
- **Not a sandbox:** a same-user process can read the owner token, or swap `<state_dir>/wt` or its leaf before git or the PTY opens it.
- **Unknown spawn outcome:** past the cutoff a worker may still start (`GET /api/threads`), or only a record remain (`GET /api/worktrees`).
- **Retained records:** `uncertain` worktrees are listed in `GET /api/worktrees`; a refusal whose `uncertain` write is not recorded leaves one `creating` until restart.
- **Git's own effects:** git or its subprocesses may outlive a stalled or hard-ended shutdown or its kill, descendants also a successful add; git's rollback of a failed add can remove the partial checkout and registration (branch stays).
- **Folder trust:** see §1's setup step.
- **Step 4** accepts a same-actor `creating` row of another command.
- **Windows paths:** a long `<state_dir>` can push an MSVC build past 260 characters (P-24).
- Git lock contention or an existing id directory fails creation.
