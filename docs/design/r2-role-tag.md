# R2: Role Name Tag (main path)

R2 makes arch §1 "Roles continue" hold on one host: the daemon keeps a role name tag (name → agent, working path, current thread) and none of the role's contents, which stay in files the agent reads and writes. R1 (a file convention) carried the context through files but needed five steps beyond "orchestrator, continue": the path, the host, checking the old thread had ended, choosing spawn or resume with its id, and the agent. R2 removes them; folder trust, permission cards, and approval ids stay. Detail and runbook: `r2-role-tag-impl-notes.md`.

## 1. Acceptance criteria (R2 dogfooding)

One macOS run with real Claude Code, CLI only with the owner token, repository `/work/repo` with `roles/orchestrator/{brief,state}.md`, the `chaldea-role` skill installed as a project skill, and a `CLAUDE.md` line pointing to it (D6). Day 1's prompt names the role and asks for a stop at an owner decision `D-<4 hex>` between two options. No Codex or Windows run: the tag is OS- and agent-independent data on the shared spawn path, checked on Windows CI.

| ID | Criterion (EARS) | Source | Pass / fail | Check |
|---|---|---|---|---|
| R2-1 | When the owner runs `chaldea role continue orchestrator --agent claude --cwd /work/repo --prompt <instruction>` for an unknown role, Chaldea shall spawn a thread tagged `orchestrator` there, and `wait <t1> --until task --input <i1>` shall return `blocked` naming `D-…`. | arch §1 | Pass: `snapshot.thread.role_name`; the report. | `role_continue_registers_tag`; day 1. |
| R2-2 | When, after `chaldea stop <t1>` shows `death_confirmed: true` and a daemon restart, the owner runs `chaldea role continue orchestrator` alone, Chaldea shall start a thread other than `t1` with the same agent and path and the prompt `orchestrator, continue`, and `wait <t2> --until task --input <i2>` shall return `blocked` with the same `D-…`. | arch §1 scenario 1; R1 steps 1–5 | Fail: day 2 needs a path, agent, thread id, or key press. | `role_continue_after_restart` (FakeCli); day 2. |
| R2-3 | While the role's current thread is active (D2), `role continue` shall start nothing and exit 1 naming that thread. | arch §1 "at most one active"; R1 step 3 | Pass: 409 `role_active` or `death_unconfirmed`, no event. | `role_continue_refuses_active`; day 2 rerun. |
| R2-4 | When the owner answers with `chaldea send <t2> "D-…: <option>"` and runs `wait <t2> --until task --input <i3>`, the wait shall not return on the earlier `blocked`, and shall return `completed`. | R1 (state kept across inputs) | Pass: `completed`; `state.md` has the answer. | `wait_task_after_input`; day 2. |
| R2-5 | The role thread shall report its pending decision with `task set blocked` and its end with `task set completed`, never by a question tool. | R1 (instruction gaps) | Fail: a question-tool call in the thread's `tool_activity`, or no `completed`. | The turn record of R2-1, R2-2, R2-4. |

## 2. Decisions

**D1. The tag is an additive field.** `thread_registered` gains `role_name?`, omitted when absent (never `null`) exactly as `launch_exited.failed_start` is, so earlier payloads keep their spelling and `schema_version` stays (mvp §2.1). A rebuildable projection maps each name to its current thread; agent and path are that thread's. Rejected: a new kind (repeats registration); a table outside the log (breaks rebuild). The host is not recorded: the event lives in the owning host's store, and R4 adds addressing. `role_name` is arch §1's "role id", named apart from `ThreadRole` (`role`). Names match `[a-z0-9][a-z0-9_-]{0,63}`: usable unquoted in the CLI, URLs, and `roles/<name>/`.

**D2. Current and active.** The current thread is the newest registration with the name. It is active while its current launch has not exited, or exited without confirmed death (no launch: active). A superseded thread stays open: closing is terminal, and the owner addresses the role, not it.

**D3. One owner-only command.** `role_continue { role_name, agent?, cwd?, prompt? }` → `SpawnResult` (`worktree` `null`); CLI `chaldea role continue <name> [--agent] [--cwd] [--prompt]`. An unknown role is registered when `agent` and `cwd` are given, else 404 `not_found`. A known role takes its tag's agent and path; a differing `agent` or `cwd` is 409 `role_mismatch`, compared in the stored form (`spawn` stores the absolute path as given, uncanonicalised). The daemon expands an absent or `null` `prompt` (as in `spawn`) to `<name>, continue` before the request identity is hashed, so every continue returns an `input_id`. The HTTP guard admits owners only. The reservation transaction repeats the activity check, so concurrent continues start one thread. `ThreadInfo` gains `role_name` (string or `null`). No `role list`: a refusal names the current thread. Rejected: `spawn --role <name>` (collides with the deferred `spawn --role rescue`).

**D4. Continue starts a new thread when it can.**

| Current thread | Continue does | Why |
|---|---|---|
| (a) none, or closed | spawn | arch §1: a new thread takes the role. |
| (b) exited, death confirmed | spawn; the old thread is left as it is | Files are the memory (R1); `task_state` starts `none`, unlike a resume; no old id needed. Claude Code 2.1.333 keeps folder trust per path in the user's profile (o1 impl notes), so with the same profile day 2 asks none. |
| (c) exited, death unconfirmed | 409 `death_unconfirmed`; the CLI previews `stop <t> --assume-dead` | The existing rule that a resume waits for confirmed death, applied to the role's next thread. |
| (d) running, idle; (e) busy, starting, stopping | 409 `role_active` | Main path only; `send <t>` reaches a live thread. |

**D5. `wait --until task --input <id>`** matches only a `task_set` after that input's `input_created`; `needs-owner` matches as in W4. A stale report polls on at the normal interval; an exit then is exit 1. `--input` alone still means `idle`; plain `wait` is unchanged. Continue-then-wait and answer-then-wait use one rule.

**D6. The convention is a skill,** `skills/chaldea-role/SKILL.md`, installed in the repository's `.claude/skills/` (or the user's) so Claude Code discovers it, with a `CLAUDE.md` line pointing to it: a role lives in `roles/<name>/`; on "<name>, continue" read `brief.md` and `state.md`; before ending a turn write the state and pending decisions to `state.md`; report a pending owner decision with `chaldea task set blocked --summary "<id>: <question>"` and end the turn, never through a question tool; the owner answers `<id>: <option>`; report `completed` (or `failed`) when the asked work ends. The daemon injects none of it.

## 3. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| R2-C1 | An untagged `thread_registered` keeps its encoding; both decoders accept a valid name, refuse `null` and invalid. | D1; mvp §2.1 | `thread_registered_role_name_wire`; `schema_agreement` cases |
| R2-C2 | Clearing projection rows and replaying reproduces each role's current thread. | D1 | `roles_projection_rebuild` |
| R2-C3 | Two continues that passed the first check against the same tag append one `thread_registered`; the other gets `role_active`. | D2, D3 | `role_continue_concurrent` |
| R2-C4 | A continue appends nothing to the old thread's stream in any D4 state. | D4 | `role_continue_leaves_old_thread` |
| R2-C5 | An unknown role lacking agent or path, a bad name, and a mismatch append nothing. | D3 | `role_continue_refusals` |
| R2-C6 | Non-owner tokens get 403 before any receipt, event, or launch. | D3; mvp §2.5 | `role_continue_owner_only` (HTTP matrix) |
| R2-C7 | A role launch's spawn spec equals a plain spawn's (same agent, path, prompt). | D6; AGENTS.md "No role contents in core" | `role_launch_spec_matches_spawn` |
| R2-C8 | `wait --until task --input` passes over a stale report and returns on a later one. | D5 | `wait_task_after_input` (unit and e2e) |
| R2-C9 | `role_active` and `role_mismatch` are handler codes at 409. | http-surface §2.8 | `handler_replies_follow_the_code_table` |

## 4. Risks and limits

- **Rename, move, delete:** not built; a new name is a new role. A path differing only by symlink (`/tmp`, `/private/tmp`) is refused.
- **Path gone:** continue fails as `spawn` does (400 `bad_args`).
- **One active** holds for `role continue` only: an explicit `resume` of a superseded thread can run beside the current one, and a plain `spawn` or a second role can run in the same checkout.
- **Stop without confirmed death** leads to D4(c) and the existing recovery.
- **D5 freshness** assumes one outstanding owner prompt: a previous turn's late `task_set`, or a report for another input, after `input_created` matches. A rejected or cancelled input with no later report polls until the timeout.
- **Old thread ids** keep their wait behaviour (`wait t1 --until task` returns the stale `blocked`).
- **Live role:** reached by thread id only (R5).
- **Codex roles:** unverified.

## 5. Canonical-doc changes (with the implementation)

`architecture.md` §1, §4.3, §4.4; `AGENTS.md` seam 3 and negative space; `mvp-design.md` §2.1, §2.4, §2.5; `http-surface.md` §2.8; `wait-turn.md` W1, W4; `event-store.md`; `o1-orchestration.md` §6; `README.md`.

## 6. Slices

1. **R2a: tag and continue** (D1–D4). Done: R2-C1 to R2-C7 and R2-C9 on macOS and Windows CI; contracts regenerated.
2. **R2b: wait and convention** (D5, D6). Done: R2-C8; §1 on the real host.
