# R2 Implementation Notes

Code-level detail for `r2-role-tag.md`. The design's decisions (D1–D6) and criteria govern; these notes say where each lands in the current code and what each test must do to fail when its claim breaks.

## Wire (slice 1)

- `crates/core/src/ids.rs`: `ThreadName` through `string_form!` with the pattern `^[a-z0-9][a-z0-9_-]{0,63}$`, so the Rust decoder and the generated JSON Schema (`pattern`) agree. A thread id is a UUID and a name may look like one; the CLI's `@` prefix (D4) keeps them apart.
- `crates/core/src/payload.rs` `ThreadRegistered`: `name: Option<ThreadName>` with exactly `LaunchExited::failed_start`'s attributes: `#[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::wire::present")]`, `#[ts(optional)]`, `#[schemars(with = "ThreadName")]`. Old events (no member) decode; an explicit `null` or an invalid name fails the payload schema and becomes a `GenericEvent` (mvp §2.1), never a stream failure. Decoder agreement assumes unique JSON members, as the daemon's serializer writes them.
- `crates/core/src/sync.rs` `ThreadInfo`: `name: Option<ThreadName>`, present as `null` (a projection type). Update the constructors in `packages/web` (`src/sync/state.ts`, `src/sync/model/server.ts`, `src/sync/reducer.ts`) and their fixtures.
- `crates/core/src/command.rs` `SpawnArgs`: `name: Option<ThreadName>` with the `serde(default, skip_serializing_if = "Option::is_none")` and `#[ts(optional)]` of `task`, so an unnamed spawn's canonical form, and so its request identity, are unchanged.
- `crates/core/src/http.rs` `ErrorCode`: `NameActive`, `NameSuperseded`, both classified in `handler_code` (`crates/daemon/src/http/commands.rs`) in the launch commands' arm at 409, without `retry_after`.
- No new `Action`, `CommandSpec`, or route: naming rides on `spawn`.

R2-C1: `thread_registered_name_wire` compares an unnamed payload with a stored fixture byte for byte and round-trips a named one; `crates/core/tests/schema_agreement.rs` adds absent, valid, `null`, and invalid (`Orchestrator`, empty, 65 characters, `-x`) cases through the serde decoder and the generated schema; `spawn_identity_fixture` asserts that a spawn without `name` hashes to the identity stored before the field existed.

## Store (slice 1)

- Migration `V5`: `ALTER TABLE proj_threads ADD COLUMN name TEXT;` and `CREATE INDEX proj_threads_name ON proj_threads (name, registered_seq) WHERE name IS NOT NULL;`. Add its fingerprint to `FINGERPRINTS`. `PROJECTION_VERSION` stays: no stored event carries `name`, so existing rows' `NULL` is what a replay gives (the v4 precedent, event-store §2.4). No `CHECK` on `name`: only decoded payloads reach the projection.
- `project.rs`: on `thread_registered`, write `name` into the inserted row.
- `readers.rs`: `newest_named(name) -> Option<(ThreadRow, Option<LaunchRow>)>`: `SELECT … FROM proj_threads WHERE name = ?1 ORDER BY registered_seq DESC LIMIT 1`, then its current launch. `thread_rows` reads the column into `ThreadRow.name`; `thread_info` copies it.
- `ops.rs`: `live(t: &ThreadRow, l: Option<&LaunchRow>) -> bool`: `!t.closed && l.is_none_or(|l| l.exit_reason.is_none() || !l.death_confirmed)`.

R2-C2 (`names_projection_rebuild`): two registrations of one name interleaved with another name and an unnamed thread; after clearing projection rows and replaying, assert the expected newest thread ids from literal expectations, not from rows read before the rebuild.

## Spawn and resume (slice 1)

- `SpawnHandler` intent (`crates/daemon/src/supervisor/commands.rs`): when `name` is set and the token is not `owner`, refuse `forbidden` beside the existing agent-parent rule. Then read `newest_named`; live → `NameActive`. This check runs before `launch_op` creates a worktree.
- `LaunchKind::Spawn` gains `name: Option<ThreadName>`. In `reservation_job`'s `Spawn` arm, before pushing `thread_registered`: re-read `newest_named`; live → `Err(crate::http::refused(code(ErrorCode::NameActive)))`. A refusal through `refused` (not `Ok(Err(…))`) takes `launch_op`'s existing path that sets a just-created worktree `uncertain` (o1 D7). The reserved launch has no exit reason, so a thread is live from the commit that registers it, before its PTY starts; the single writer serializes the check.
- `LaunchKind::Resume` arm: after `NotFound` and `ThreadClosed`, if the thread has a name and `newest_named(name)` is another thread → `Ok(Err(ErrorCode::NameSuperseded))`, before the `launch_live` and `death_unconfirmed` checks, so no `resume_blocked` is raised. The newest thread needs nothing more: its own previous launch passes the existing checks, and no older thread of the name can be live.
- `name` never reaches `LaunchInput`, so the plan, argv, and env equal an unnamed spawn's.

Tests:

- `named_spawn_concurrent` (R2-C3): two command ids held at a new `Pause::BeforeReserve` (in `launch_op`, after the CLI version read and before the reservation job) after both passed the intent check; release; one `thread_registered`, one launch, one 409 `name_active`. Without the pause the loser fails the intent check and the test passes with the reservation re-check removed.
- `resume_superseded_refused` and `named_spawn_resume_race` (R2-C4): `X` then `Y` named alike, `Y` exited with death confirmed; resume `X` → 409 `name_superseded`; resume `Y` and a named spawn both held at `BeforeReserve`, released in each order: exactly one launch reserved, the other refused with the code of that order (`name_active`, or `name_superseded`).
- `named_refusals_append_nothing` (R2-C5): a bad name (400 `bad_args`), `name_active` against a running, a starting, a stopping, and an exited-unconfirmed newest thread, `name_superseded`, and an agent's name; every stream head unchanged.
- `named_spawn_owner_only` (R2-C6): through the production router, an `agent` token's spawn with `name` → 403 with no event or launch; the same agent spawning an unnamed child still starts; the owner's named spawn starts.
- R2-C9: add `("name_active", 409)` and `("name_superseded", 409)` to `CODES` and `HANDLER_CODES` in `crates/daemon/tests/http_commands.rs`, and assert both production refusals come back 409 without `retry_after`.

## CLI (slice 1)

- `args.rs`: `spawn --name <NAME>` (`ThreadName` parser). Every thread argument (the positional of `resume`, `send`, `ready`, `key`, `stop`, `close`, `inspect`, `wait`, and `task set --thread`) parses as `ThreadRef::{Id(ThreadId), Name(ThreadName)}`: `@` plus a valid name is a name, else the existing UUID parse.
- `agent_cmd.rs`: `resolve(ThreadRef) -> ThreadId` before the command's first request: `GET /api/threads`, the **last** entry whose `name` matches (the list is in registration order), else exit 1 "no thread named <name>". Print `@<name>: <thread_id>` on stderr; stdout stays the command's own. The command's retry loop reuses the resolved id; nothing re-resolves.
- `spawn` on 409 `name_active`: resolve the name and print the thread and its process state from `GET /api/threads/{id}` on stderr (the bare code when the read fails), exit 1. `resume` on `name_superseded`: print the newest thread, exit 1.
- R2-C7: `thread_ref_resolution` (unit, scripted `/api/threads`: newest of three, an ended newest still chosen, missing name, a UUID-shaped name only with `@`); `name_addressing_respects_grant` (e2e: an agent token's `inspect @<name>` for a thread outside its grant says "no thread named", and the same thread's id still answers 404).
- R2-C8 `no_role_word_in_surface`: scans every `packages/contracts/schema/*.json` property, definition, and enum value, `ErrorCode`'s values, `MVP_COMMANDS`, and the CLI's clap command tree (subcommands and long flags) for `role`, allowing only the `ThreadRole` type and the `role` member that carries it (today's whole set; the CLI has none).

## `wait --until task --input` (#177, D5)

- `lib.rs` parse gate: accept `--input` with `--until task`; keep refusing every other value except `idle`. `verb()`: map `until: None` with `--input` to `Until::Idle`, keep `None` without `--input` as `Exited`.
- `agent_cmd.rs` `wait`: `(Idle, Some(id))` → the existing `input_turn` waiter; `(Task, Some(id))` → the task-after-input path; `(_, None)` → unchanged.
- Task-after-input path: poll `summary_until` at `self.period`. When the summary shows a task outcome, read the snapshot (`task_report` with the input id):
  - Page backward with `before_seq = as_of_seq + 1` (exclusive), in the snapshot's epoch, until `input_created(id)` is found, even when a `task_set` is in `recent_events`. Inspect each ascending page from its highest seq down. A `task_set` met before `input_created(id)` is the fresh report: print it, after W4's checks that the epoch is unchanged and the snapshot still shows a task outcome. Reaching `input_created(id)` with no newer `task_set` is stale. Reaching the stream start without it: exit 1, "input <id> not found on this thread".
  - Stale: if `needs-owner` holds on that snapshot, match it (W4); else, if the process is `exited`, exit 1; else sleep `self.period` (bounded by the cutoff) and poll again.
- Tests (`wait_task_after_input`): a stale `blocked` then a later `blocked` with another summary, a later `completed`, both events in one page with the fresh report at `as_of_seq`, a fresh report before the input's ack, the input below `recent_events` with a `task_set` inside them, an unknown input, an exit with only a stale report, `needs-owner` on the stale snapshot, and the poll interval after a stale read; e2e in `orchestration` with FakeCli holding the turn at the stop gate.

## Skill and script (slice 2)

`skills/chaldea-role/SKILL.md`, following the `writing-for-agents` conventions the rescue skill uses: frontmatter `name: chaldea-role` and a description that triggers on "<name>, continue" and on an instruction naming a role. Content per D6:

- Start of a turn: read `roles/<name>/brief.md` and `state.md` (create `state.md` on a first start); match an answer `<id>: <option>` to the pending decision `<id>` and record it; on "<name>, continue" with a pending decision, report it again under its id and end the turn.
- End of a turn: write `state.md` (done, next, each pending decision with id, question, options), then exactly one report: `chaldea task set blocked --summary "<id>: <question>"` for a decision (ask the owner only this way; a question tool blocks the terminal), or `completed` / `failed`. A new decision's id is `D-` and four hex digits the agent writes itself, not used in `state.md`; it runs no command to make them. Summaries are at most 4 KiB.
- Owner's setup: copy the skill into the repository's `.claude/skills/chaldea-role/` (or the user's), add the `CLAUDE.md` line "Roles live in `roles/<name>/`; follow the `chaldea-role` skill.", allow `chaldea task set` and writes under `roles/` in `.claude/settings.json`, write `brief.md`. Start with `continue <name> --agent <agent> --cwd <repository> --prompt "<name>, start: <instruction>"`, later `continue <name>`; after each prompt `chaldea wait @<name> --until task --input <input_id>`; keep one prompt outstanding; an exit 0 without `task_summary` or an exit 4 means the thread needs the owner (`chaldea inspect @<name>`), then wait again on the same input.

`skills/chaldea-role/continue` (mode 0755, `#!/bin/sh`, `set -eu`), using `chaldea`, `/usr/bin/jq` (macOS 15 and later), and POSIX utilities:

1. Parse `<name>` and `--agent`, `--cwd`, `--prompt`. `--agent` and `--cwd` come together or not at all (exit 2 otherwise).
2. `chaldea inspect @<name> --json`; a failure with neither flag given exits 1: "no thread named <name>: give --agent and --cwd". From `snapshot.thread` take `agent`, `cwd`, `closed`, and from `snapshot.launch` `exit_reason` and `death_confirmed`; a `null` snapshot (the summary fallback) without flags exits 1 asking for them.
3. Live (D2): not closed and (no launch, or `exit_reason` `null`) → exit 1, "<name> is running as <t>; chaldea send @<name> …"; exited with `death_confirmed` false → exit 1, printing `chaldea stop <t> --assume-dead`.
4. `chaldea spawn --name <name> --agent <A> --cwd <P> --prompt "<T>"`, `T` defaulting to `<name>, continue`; on its exit 0, print its JSON on stdout and `chaldea wait @<name> --until task --input <input_id>` on stderr; else pass its stderr and exit code through.

Test `continue_script` (`crates/cli/tests`, `cfg(unix)`, FakeCli, the script run by `/bin/sh`, `jq` from `PATH`, skipped with a message when absent): first start with flags; with the thread running, exit 1 naming it and no new thread; after a stop with confirmed death and a daemon restart, the name alone starts another thread in the same agent and cwd, and the prompt FakeCli reports equals `<name>, continue`; an exited-unconfirmed launch prints the `--assume-dead` line.

## R2 runbook (real host)

macOS, real Claude Code (record its version), the same user profile on both days, an isolated daemon (own state directory, free port, as in `o1-orchestration-impl-notes.md` "M3 runbook"), CLI only with the owner token, `/work/repo` set up as in "Skill and script". Export `CHALDEA_STATE_DIR` in the owner's shell for setup and both days, and put `skills/chaldea-role/` on `PATH` as `continue`, so day 2's command names only the role.

1. Day 1: `continue orchestrator --agent claude --cwd /work/repo --prompt "orchestrator, start: <instruction>"`. Answer folder trust only on the path's first use (unscored). `chaldea wait @orchestrator --until task --input <i1>` → `blocked` with `D-…`; `state.md` names it.
2. `chaldea stop @orchestrator`; check `death_confirmed: true`. If not confirmed, record it and follow `stop --assume-dead`; the run then exercises step 3's refusal, not the main path. Stop the daemon by its PID; start it on the same state directory.
3. Day 2: `continue orchestrator` → `t2 ≠ t1`, same cwd, no key press. `wait @orchestrator --until task --input <i2>` → `blocked`, same id (R2-2). Then, read-only: `t2`'s stream holds a `user_message` with `input_id` `i2` and the prompt exactly `orchestrator, continue`. Rerun `continue orchestrator`: exit 1 naming `t2`; `chaldea spawn --name orchestrator --agent claude --cwd /work/repo` → exit 1 `name_active` (R2-3).
4. `chaldea send @orchestrator "D-…: alpha"` → `i3`; `wait @orchestrator --until task --input <i3>` → `completed`; `state.md` records `alpha` (R2-4).
5. R2-5 (read-only): replay each role thread's full stream (`GET /api/events?stream_id=thread:<t>&after_seq=0`, paging to the head, falling back to `before_seq` paging when a page returns a snapshot) and look for `tool_activity` with a question tool (Claude Code's `AskUserQuestion`) or a command producing the decision id; any is a fail.
6. Stop `t2` and the daemon by PID.
