# R2: Role Name Tag (main path)

R2 makes arch §1 "Roles continue" hold on one host: the daemon keeps a role name tag (name → agent, working path, current thread; at most one active) and none of the role's contents, which stay in files the agent reads and writes. R1 (a file convention on the earlier build) carried the context through files but needed five steps beyond "orchestrator, continue": the path, the host, checking the old thread had ended, choosing spawn or resume with its id, and the agent. R2 removes them; first-use folder trust, permission cards, and approval ids stay. Detail: `r2-role-tag-impl-notes.md`.

## 1. Acceptance criteria (R2 dogfooding)

One run on macOS with real Claude Code, CLI only with the owner token, repository `/work/repo` holding `roles/orchestrator/{brief,state}.md` and the `chaldea-role` skill (D6). Day 1's instruction asks for a stop at an owner decision `D-<4 hex>` between two options. No Codex or Windows run: the tag is OS- and agent-independent data on the shared spawn path (Windows CI runs the automated checks); scenario 3 is R4's.

| ID | Criterion (EARS) | Source | Pass / fail | Check |
|---|---|---|---|---|
| R2-1 | When the owner runs `chaldea role continue orchestrator --agent claude --cwd /work/repo --prompt <instruction>` for an unknown role, Chaldea shall spawn a thread tagged `orchestrator` there, and `wait <t1> --until task --input <i1>` shall return `blocked` naming `D-…`. | arch §1 | Pass: `role_name` in `GET /api/threads`, the summary. | `role_continue_registers_tag`; day 1. |
| R2-2 | When, after `chaldea stop <t1>` and a daemon restart, the owner runs `chaldea role continue orchestrator` with no other argument, Chaldea shall start a thread other than `t1` with the same agent and path, and `wait <t2> --until task --input <i2>` shall return `blocked` with the same `D-…`. | arch §1 scenario 1; R1 steps 1–5 | Pass: no path, agent, thread id, or key press supplied on day 2. Fail: any of them needed. | `role_continue_after_restart` (FakeCli); day 2. |
| R2-3 | While the role's current thread is active (D2), `role continue` shall start nothing and exit 1 naming that thread. | arch §1 "at most one active"; R1 step 3 | Pass: 409 `role_active` or `death_unconfirmed`, no event. | `role_continue_refuses_active`; day 2, rerun while `t2` runs. |
| R2-4 | When the owner answers with `chaldea send <t2> "D-…: <option>"` and runs `wait <t2> --until task --input <i3>`, the wait shall not return on the earlier `blocked`, and shall return `completed`. | R1 (state kept across inputs) | Pass: `completed`, `state.md` records the answer. | `wait_task_after_input`; day 2. |
| R2-5 | The role thread shall report its pending decision with `task set blocked` and its end with `task set completed`, never by a question card. | R1 (instruction gaps) | Fail: `awaiting_approval` from a question tool, or no `completed`. | Owner evaluation of R2-1, R2-2, R2-4. |

## 2. Decisions

**D1. The tag is an additive field.** `thread_registered` gains `role_name?`, omitted when absent (never `null`), as `launch_exited.failed_start` is, so earlier payloads keep their spelling; no `schema_version` change (mvp §2.1). A rebuildable projection (role name → current thread) follows the newest such registration; agent and path are that thread's. Rejected: a new kind `role_registered` (repeats registration; needed only to move a role, a limit); a table outside the event log (breaks rebuild). The host is not recorded: the event lives in the owning host's store, and R4 adds addressing when routing exists. `role_name` is arch §1's "role id", named apart from `ThreadRole` (`role`).

**D2. Current and active.** The current thread is the newest registration with the name. It is active while its current launch has not exited, or exited without confirmed death. A closed thread, or one whose launch exited with death confirmed, is inactive.

**D3. One owner-only command.** `role_continue { role_name, agent?, cwd?, prompt? }` → `SpawnResult` (`worktree` always `null`); CLI `chaldea role continue <name> [--agent] [--cwd] [--prompt]`. The name matches `[a-z0-9][a-z0-9_-]{0,63}` (else 400 `bad_args`). Unknown role: with `agent` and `cwd`, registers it; without them, 404 `not_found`. A known role takes its tag's agent and path; a differing `agent` or `cwd` is 409 `role_mismatch`. The prompt defaults to `<name>, continue` (CLI). The activity check and the tag re-read run in the spawn's reservation transaction, so two concurrent continues start one thread. `ThreadInfo` gains `role_name` (string or `null`). No `role list`: on a refusal the CLI names the active thread from `GET /api/threads`. Rejected: `spawn --role <name>`, which collides with the deferred `spawn --role rescue` and needs a client-side tag lookup.

**D4. Continue always starts a new thread when it can.**

| Current thread | Continue does | Why |
|---|---|---|
| (a) none, or closed | spawn | arch §1: a new thread takes the role. |
| (b) exited, death confirmed | spawn; the old thread is left as it is | Files are the memory (R1 found the decision unprompted); a fresh thread starts with `task_state` `none`, so no stale report; no old id needed. Claude's trust is per path, so day 2 asks none (R2-2 checks). |
| (c) exited, death unconfirmed | 409 `death_unconfirmed`; CLI names `stop <t> --assume-dead` | The existing rule that a resume waits for confirmed death, applied to the role's next thread: no new proof machinery. |
| (d) running, idle; (e) busy, starting, stopping | 409 `role_active` | Main path only; `send <t>` reaches a live thread. |

Resume, rejected for (b), carries the stale `blocked` and the old session; arch §1 names a new thread.

**D5. `wait --until task --input <id>`** matches only a `task_set` after that input's `input_created`. `--input` today implies `--until idle` and refuses other values (`wait-turn.md` W1); this accepts `task` with it. Without `--input`, `wait` is unchanged for every caller. `role continue` prints the first prompt's `input_id`, so continue-then-wait and answer-then-wait use one rule.

**D6. The convention is a skill,** `skills/chaldea-role/SKILL.md`, installed like `chaldea-rescue`: a role lives in `roles/<name>/`; on "<name>, continue" read `brief.md` and `state.md`; before ending a turn write the state and pending decisions to `state.md`; report a pending owner decision with `chaldea task set blocked --summary "<id>: <question>"` and end the turn, never through an interactive question tool; report `completed` (or `failed`) when the asked work ends. The daemon injects none of it.

## 3. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| R2-C1 | `thread_registered` without `role_name` serializes as before; with it, it round-trips; the schema marks it optional. | D1; mvp §2.1 | `thread_registered_role_name_wire`; contract drift test |
| R2-C2 | Dropping projections and replaying reproduces each role's current thread. | D1; mvp §2.1 | `roles_projection_rebuild` |
| R2-C3 | Two concurrent continues of one inactive role append one `thread_registered`; the other gets `role_active`. | D2, D3 | `role_continue_concurrent` |
| R2-C4 | A continue appends nothing to the old thread's stream in any D4 state. | D4 | `role_continue_leaves_old_thread` |
| R2-C5 | Unknown role without agent and path, a bad name, and a mismatch append nothing. | D3 | `role_continue_refusals` |
| R2-C6 | An agent token gets 403 and nothing runs. | D3; mvp §2.5 | `role_continue_owner_only` |
| R2-C7 | A role launch's argv and env equal a plain spawn's with the same agent, path, and prompt. | D6; AGENTS.md "No role contents in core" | `role_launch_plan_matches_spawn` |
| R2-C8 | `wait --until task --input` ignores a `task_set` at or before the input's creation, and matches a later one. | D5 | `wait_task_after_input` (unit and e2e) |
| R2-C9 | `role_active` and `role_mismatch` are handler codes at 409. | http-surface §2.8 | `handler_replies_follow_the_code_table` |

## 4. Risks and limits

- **Rename, move, delete:** not built. A differing path or agent is refused; a new name is a new role; tags stay with their threads' events.
- **Second role on one path:** allowed; separate `roles/<name>/` files by convention.
- **Path gone:** continue fails as `spawn` does (400 `bad_args`); the role cannot be moved.
- **Superseded threads** stay open with their last task state.
- **Live role:** reached only by thread id (`send`); answering by role is R5's.
- **Plain `spawn`** in the role's path is not prevented.
- **Skill not loaded** fails R2-5; a repository `CLAUDE.md` line can point to it.
- **Codex roles:** unverified on a real host.

## 5. Canonical-doc changes (with the implementation)

`architecture.md` §1 "Roles continue" (planned → built), §4.3 command list, §4.4 roles line; `AGENTS.md` Agent Control seam command list and "No role contents in core" ("will keep" → "keeps"); `mvp-design.md` §2.1 (`thread_registered` payload, projections table), §2.4 (command list, `role_continue` args and codes), §2.5 (actions row `role continue`: owner only); `http-surface.md` §2.8 code table; `wait-turn.md` W1, W4; `event-store.md` projection list; `o1-orchestration.md` §6 (stale task state: see D5); `README.md` command list.

## 6. Slices

1. **R2a: tag and continue** (D1–D4). Done: R2-C1 to R2-C7 and R2-C9 on macOS and Windows CI; contracts regenerated.
2. **R2b: wait and convention** (D5, D6). Done: R2-C8; §1 R2-1 to R2-5 on the real host.
