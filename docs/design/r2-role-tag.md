# R2: Named Threads and the Role Convention

R2 makes arch §1 "Roles continue" hold on one host. The core holds only **a thread name and at most one live thread per name**. A role is a convention outside it: files in `roles/<name>/`, the `chaldea-role` skill, and its `continue` script, which picks the agent, path, prompt, and spawn over resume. Detail and runbook: `r2-role-tag-impl-notes.md`.

## 1. Acceptance criteria (R2 dogfooding)

One macOS run with real Claude Code, CLI only with the owner token, repository `/work/repo` with `roles/orchestrator/{brief,state}.md` and the skill installed (D6); `continue` is `skills/chaldea-role/continue`. Day 1's prompt asks for a stop at an owner decision `D-<4 hex>`. No Codex or Windows run: the name is OS- and agent-independent (Windows CI).

| ID | Criterion (EARS) | Source | Pass / fail | Check |
|---|---|---|---|---|
| R2-1 | When the owner runs `continue orchestrator --agent claude --cwd /work/repo --prompt <instruction>` for an unused name, a thread named `orchestrator` shall start there, and `chaldea wait @orchestrator --until task --input <i1>` shall return `blocked` naming `D-…`. | arch §1 | Pass: the thread's `name`; the report. | `continue_script` (first start); day 1. |
| R2-2 | When, after `chaldea stop @orchestrator` shows `death_confirmed: true` and a daemon restart, the owner runs `continue orchestrator` alone, a thread other than `t1` shall start with the same agent and path and the recorded prompt `orchestrator, continue`, and `wait @orchestrator --until task --input <i2>` shall return `blocked` with the same `D-…`. | arch §1 scenario 1; R1 steps 1–5 | Fail: day 2 needs a path, agent, thread id, or key. | `continue_script` (later start, FakeCli); day 2. |
| R2-3 | While the name's thread is live (D2), `continue` shall start nothing and exit 1 naming that thread. | arch §1 "at most one active" | Pass: no new thread; exit 1. | `continue_script`; day 2 rerun. |
| R2-4 | When the owner runs `chaldea send @orchestrator "D-…: <option>"` and `wait @orchestrator --until task --input <i3>`, it shall pass over the earlier `blocked` and return `completed`. | R1 | Pass: `completed`; answer in `state.md`. | `wait_task_after_input`; day 2. |
| R2-5 | The role thread shall report its decision with `task set blocked` and its end with `task set completed`, never by a question tool, and pick a decision id without running a command. | R1; the R2 host run (`openssl rand` raised a card) | Fail: a question tool or an id-making command in `tool_activity`; no `completed`. | The turn records of R2-1, R2-2, R2-4. |

## 2. Decisions

**D1. The name is an additive field.** `thread_registered` gains `name?`, omitted when absent (never `null`) as `launch_exited.failed_start` is, so earlier payloads keep their spelling and `schema_version` stays (mvp §2.1); a `null` or invalid name makes a generic event. The projection keeps `proj_threads.name`, indexed with `registered_seq`: a name's **newest thread** is its latest registration, rebuilt by replay. `ThreadInfo` gains `name` (or `null`). Names match `[a-z0-9][a-z0-9_-]{0,63}`: lowercase so `roles/<name>/` cannot collide on case-insensitive file systems, never an option, unquoted in shells and URLs. The host is the store holding the event.

**D2. At most one live thread per name.** A thread is **live** while it is not closed and has no launch, or its current launch has not exited, or exited without confirmed death (where `resume` answers `launch_live` or `death_unconfirmed`). The core keeps a simpler, stronger invariant: **only a name's newest thread can be live**, enforced in `reservation_job`, the single write that makes any thread live:

- a named `spawn` is 409 `name_active` while the name's newest thread is live;
- a `resume` of a named thread other than its name's newest is 409 `name_superseded`; the newest resumes under the existing rules.

One `name_active` covers running and exited-unconfirmed blockers; the caller reads the thread to tell them apart. A refusal appends nothing (no `resume_blocked`).

**D3. Naming is a spawn argument, owner only.** `spawn { …, name? }`, omitted when absent so an unnamed spawn keeps its request identity; CLI `chaldea spawn --name <name>`. The spawn intent checks D2 before any worktree is created; `reservation_job` decides. Only the owner may name a thread; an agent's spawn with `name` is 403 `forbidden` in the object check, as `--role rescue` is (mvp §2.5): names are host-wide, and an agent could otherwise occupy a role's name. Both codes join the launch commands' 409 handler codes (http-surface §2.8). Nothing in the CLI or API says "role" beyond the existing privilege kind `ThreadRole`.

**D4. Addressing by name is the CLI's.** Wherever the CLI takes a thread id it also takes `@<name>`, resolved once, before the command, from `GET /api/threads` to the newest thread with that name, live or not, printed as `@<name>: <thread_id>` on stderr. The command then runs on that id unchanged, so the daemon's grant check applies to the resolved thread; a name with no readable thread is "no thread named <name>" (exit 1), missing or outside the grant alike. No route or query is added. If the name moves meanwhile, the command acts on the printed thread. An ended newest thread behaves as its id does (`send` is `no_live_launch`, `stop` `already_exited`, `wait --until task` its last outcome).

**D5. `wait --until task --input <id>`** matches only a `task_set` after that input's `input_created`; `needs-owner` matches as in W4. A stale report polls on; an exit then is exit 1. `--input` alone still means `idle`; plain `wait` is unchanged.

**D6. The role is a skill and a script.** `skills/chaldea-role/SKILL.md`: a role lives in `roles/<name>/`; on "<name>, continue" read `brief.md` and `state.md`; before ending a turn write the state; report a decision with `chaldea task set blocked --summary "<id>: <question>"`, never a question tool, choosing the id's four hex digits yourself, with no command; the owner answers `<id>: <option>`.

`skills/chaldea-role/continue <name> [--agent A --cwd P] [--prompt T]` is POSIX `sh` needing only `chaldea` and macOS's `/usr/bin/jq`. Without `--agent` and `--cwd` it takes them from `chaldea inspect @<name> --json` (no thread: exit 1 asking for both). If that thread is live it exits 1, naming it, or printing `chaldea stop <t> --assume-dead` when its death is unconfirmed. Else it runs `chaldea spawn --name <name>` with the prompt `T` (default `<name>, continue`) and prints the result with the `wait --input` line. It spawns, never resumes: the files are the memory (R1), `task_state` starts `none`, and no session or resume flag is involved; `chaldea resume @<name>` stays available by hand.

## 3. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| R2-C1 | Unnamed payloads and spawns keep their bytes and identity; both decoders accept a valid name, refuse `null` and invalid. | D1, D3 | `thread_registered_name_wire`; `schema_agreement`; `spawn_identity_fixture` |
| R2-C2 | Clearing projection rows and replaying reproduces each name's newest thread. | D1 | `names_projection_rebuild` |
| R2-C3 | Two named spawns past the intent check register one thread; the other gets `name_active`. | D2 | `named_spawn_concurrent` |
| R2-C4 | Resuming a superseded named thread is `name_superseded`; resuming the newest while a named spawn races launches exactly one. | D2 | `resume_superseded_refused`; `named_spawn_resume_race` |
| R2-C5 | Every refusal (bad name, D2's codes, an agent's name) appends nothing. | D2, D3 | `named_refusals_append_nothing` |
| R2-C6 | Agent tokens cannot name a thread; the owner can. | D3; mvp §2.5 | `named_spawn_owner_only` |
| R2-C7 | `@name` resolves to the newest readable thread, outside the grant as missing; the daemon checks the id. | D4 | `thread_ref_resolution`; `name_addressing_respects_grant` |
| R2-C8 | No CLI or API name adds "role" beyond `ThreadRole`. | D3 | `no_role_word_in_surface` |
| R2-C9 | `name_active` and `name_superseded` are handler codes at 409. | http-surface §2.8 | `handler_replies_follow_the_code_table` |
| R2-C10 | `wait --until task --input` passes over a stale report and returns on a later one. | D5 | `wait_task_after_input` |

## 4. Risks and limits

- **Not built:** renaming, two names for one thread. A name reused for an unrelated job keeps the old agent and path unless given.
- **Superseded threads** cannot be resumed (D2). Another name or a plain spawn can share the checkout.
- **Windows:** the script needs a PowerShell port; PowerShell splats `@name`, so quote it (`'@name'`).
- **Cross-host names:** R4. **Cost:** `@name` reads the whole thread list. A snapshot too large for `inspect` leaves the script without agent and path.
- **D5** assumes one outstanding owner prompt; a cancelled input without a later report polls until the timeout.
- **Codex roles:** unverified.

## 5. Canonical-doc changes (with the implementation)

`architecture.md` §1, §4.3, §4.4; `AGENTS.md` seam 3 and "No role contents in core" (the daemon keeps only a thread name); `mvp-design.md` §2.1, §2.4, §2.5; `http-surface.md` §2.8; `event-store.md` §2.4; `wait-turn.md` W1, W4; `README.md`.

## 6. Slices

1. **Named threads** (D1–D4). Done: R2-C1 to R2-C9 on macOS and Windows CI; contracts and §5's docs updated.
2. **Role skill and script** (D6), after slice 1 and #177 (D5, merged on its own without the skill). Done: `continue_script`; §1 on the real host.
