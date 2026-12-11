# R2: Named Threads and the Role Convention

R2 makes arch §1 "Roles continue" hold on one host. The core holds only **a thread name and at most one live thread per name**. A role is a convention outside it: files in `roles/<name>/`, the `chaldea-role` skill, and its `role-continue` script, which picks agent, path, prompt, and spawn. Detail and runbook: `r2-role-tag-impl-notes.md`.

## 1. Acceptance criteria (R2 dogfooding)

One macOS run with real Claude Code, the owner token, a clean state directory, and `/work/repo` with `roles/orchestrator/brief.md`, no `state.md`, and the skill (D6). Day 1's prompt is the runbook's, ending at a decision `D-<4 hex>`. No Codex or Windows run (the name is OS- and agent-independent).

| ID | Criterion (EARS) | Source | Pass / fail | Check |
|---|---|---|---|---|
| R2-1 | When the owner runs `role-continue orchestrator --agent claude --cwd /work/repo --prompt <instruction>` for an unused name, a thread named `orchestrator` shall start there, and `chaldea wait <t1> --until task --input <i1>` shall return `blocked` naming `D-…`. | arch §1 | Pass: `name`; the report. | `role_continue_script`; day 1. |
| R2-2 | When, after `chaldea stop @orchestrator` confirms death and a daemon restart, the owner runs `role-continue orchestrator` alone, `t2 ≠ t1` shall start with the same agent and path and the prompt `orchestrator, continue`, and `chaldea wait <t2> --until task --input <i2>` shall return `blocked` with the same `D-…`. | arch §1 scenario 1 | Fail: day 2 needs a path, agent, old thread id, or key. | `role_continue_script`; day 2. |
| R2-3 | While a thread of the name is live (D2), `role-continue` shall start nothing and exit 1 naming that thread. | arch §1 "at most one active" | Pass: no new thread; exit 1. | `role_continue_script`; day 2 rerun. |
| R2-4 | When the owner runs `chaldea send @orchestrator "D-…: <option>"` and `chaldea wait <t2> --until task --input <i3>`, the wait shall pass over the earlier `blocked` and return `completed`. | D5 | Pass: `completed`; answer in `state.md`. | `supervisor_e2e::wait_task_after_input`; day 2. |
| R2-5 | The role thread shall report its decision by `task set blocked` and its end by `task set completed`, never a question tool, and pick a decision id without a command. | D6 | Fail: a question tool, an id-making command, no `completed`. Without tool activity in a gapless replay to the recorded head: inconclusive. | Replay of `t1`, `t2`. |

## 2. Decisions

**D1. The name is an additive field.** `thread_registered` gains `name?`, omitted when absent (never `null`) as `launch_exited.failed_start` is, so earlier payloads keep their spelling and `schema_version` stays (mvp §2.1); a `null` or invalid name makes a generic event. `spawn`'s `name: null` reads as omitted. The projection keeps `proj_threads.name`, indexed with `registered_seq`, rebuilt by replay; V5 bumps `PROJECTION_VERSION` so an older open writer is fenced. `ThreadInfo` gains `name` (or `null`). Names match `[a-z0-9][a-z0-9_-]{0,63}`: one spelling, never an option, no quoting in a URL, path, or POSIX shell.

**D2. At most one live thread per name.** A thread is **live** while it is not closed and (it has no launch, or its current launch has not exited, or it exited without confirmed death). `reservation_job`, the single write that makes a thread live, refuses a named `spawn` or a `resume` of a named thread with 409 `name_active` while another thread of the name is live (an older thread may resume when none is), so concurrent launches cannot both pass. One code covers running and exited-unconfirmed blockers; the caller reads the thread.

An intent-time refusal (an early `name_active`) rolls back with its receipt. A late `name_active` reserves nothing and answers 409, never unrecorded; a losing `spawn --worktree` keeps its worktree as o1 D7 keeps a refused reservation's.

**D3. Naming is a spawn argument, open to every token that may spawn.** `spawn { …, name? }`, omitted when absent so an unnamed spawn keeps its request identity; CLI `chaldea spawn --name <name>`. The spawn intent checks D2 before creating any worktree. A name adds no authorization: an agent's named spawn starts a child of itself exactly as its unnamed spawn does, and its `resume` of a named thread needs the same grant as of an unnamed one (self+, mvp §2.5), so a role thread can start or resume another role (arch §1). D2 alone guards the name: a spawn or resume that would make a second live thread of it is 409, whoever asks; an agent holding a name shows in the thread list and ends with `stop`. `name_active` joins the launch commands' 409 codes (http-surface §2.8).

**D4. Addressing by name is the CLI's.** `send`, `ready`, `wait`, `inspect`, and `stop` take `@<name>` in place of a thread id; other verbs stay id-only. `ThreadsResponse` gains `live_named`: the ids of live named threads, computed in the list's read transaction under its grant filter. The CLI resolves `@<name>` from that one read to the name's live thread, else its newest registration, prints `@<name>: <thread_id>` on stderr, and runs the command on that id, so the daemon's grant check applies and a later move of the name does not redirect it. A name with no readable thread prints only `chaldea: no thread named <name>` and exits 1, missing or outside the grant alike. No route or query is added.

**D5. `wait --until task --input <id>`** matches only a `task_set` after that input's `input_created`, or `needs-owner` (W4); a stale report polls on. `--input` alone means `idle`.

**D6. The role is a skill and a script.** `skills/chaldea-role/SKILL.md`: a role lives in `roles/<name>/`; on "<name>, continue" read `brief.md` and `state.md`; before ending a turn write the state; report a decision with `chaldea task set blocked --summary "<id>: <question>"`, never a question tool, choosing the id's four hex digits yourself, with no command; the owner answers `<id>: <option>`.

`skills/chaldea-role/role-continue <name> [--agent A --cwd P] [--prompt T]` (POSIX `sh` with `jq`; not a builtin's name) reads `chaldea inspect @<name> --json`: an unknown name is a first start needing both flags; another read failure passes through; a live thread exits 1 naming it (for an unconfirmed death, the `stop --assume-dead` preview). Else it spawns `--name <name>` with the flags' or the thread's agent and path and `T` (default `<name>, continue`), printing `chaldea wait <thread_id> --until task --input <input_id>`. Flags become the next default. It spawns rather than resumes: the files are the memory and `task_state` starts `none`; `chaldea resume` stays manual.

## 3. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| R2-C1 | Unnamed payloads and spawns keep their bytes and identity; a `null` or invalid name decodes as a generic event. | D1, D3 | `thread_registered_name_wire`; `schema_agreement`; `spawn_identity_fixture` |
| R2-C2 | Replay reproduces names. | D1 | `names_projection_rebuild` |
| R2-C3 | Two named spawns past the intent check register one thread; the other gets 409, with and without `--worktree`. | D2 | `named_spawn_concurrent` |
| R2-C4 | A named resume while another thread of the name is live, or racing a named spawn, launches at most one. | D2 | `named_resume_one_live`; `named_spawn_resume_race` |
| R2-C5 | Each refusal leaves exactly what D2 states. | D2, D3 | `named_refusal_effects` |
| R2-C6 | An agent token's named spawn starts a child of itself, and its resume of a named thread follows its unnamed grant; either is refused `name_active` while another thread of the name is live, as the owner's is. | D2, D3; mvp §2.5 | `named_spawn_by_agent`; `named_resume_by_agent`; `role_continue_by_agent` |
| R2-C7 | `@name` resolves with one successful list read to the live or newest readable thread; an unreadable name submits no command. | D4 | `thread_ref_resolution`; `name_addressing_respects_grant` |
| R2-C8 | A name changes no launch plan: a named spawn launches exactly what the same unnamed spawn launches. | D3 | `named_launch_plan_matches` |
| R2-C9 | `name_active` is a 409 handler code. | http-surface §2.8 | `handler_replies_follow_the_code_table` |
| R2-C10 | `wait --until task --input` passes over a stale report and returns on a later one. | D5 | `supervisor_e2e::wait_task_after_input` |

## 4. Risks and limits

- **No rename or second name:** continuing needs neither.
- **Shared checkout:** allowed; the core holds names, not paths.
- **Windows:** no script port; PowerShell splats `@name`, so quote it (`'@name'`).
- **Cross-host names:** R4. **Cost:** `@name` reads the whole thread list, failing past 16 MiB.
- **Defaults:** with nothing live, the script follows the newest registration, even a failed start; continuing a manually resumed older thread in another checkout, or correcting that start, needs the flags. After `spawn --name --worktree`, that path is reused as a plain `cwd`.
- **R2a stores** (another V5) are refused; the run starts clean.
- **D5** assumes one outstanding owner prompt.
- **Codex roles:** unverified.

## 5. Canonical-doc changes (with the implementation)

`architecture.md` §1, §4.3, §4.4; `AGENTS.md` seam 3 and "No role contents in core"; `mvp-design.md` §2.1, §2.4, §2.5; `supervisor.md` §2.2 (`name_active` and its order); `http-surface.md` §2.7 (`live_named`), §2.8; `event-store.md` §2.4; `wait-turn.md` W1, W4; `README.md`.

## 6. Slices

1. **Named threads** (D1–D4). Complete when R2-C1 to R2-C9 pass on macOS and Windows CI and the contracts and §5's docs are updated.
2. **Role skill and script** (D6), after slice 1 and #177 (D5, merged separately). Complete when `role_continue_script` passes and §1 passes on the real host.
