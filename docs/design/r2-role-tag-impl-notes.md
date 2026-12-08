# R2 Implementation Notes

Code-level detail for `r2-role-tag.md`. The design's decisions (D1–D6) and criteria govern; these notes say where each lands in the current code and what each test must do to fail when its claim breaks.

## Wire (R2a)

- `crates/core/src/ids.rs`: `RoleName` through `string_form!` with the pattern `^[a-z0-9][a-z0-9_-]{0,63}$`, so the Rust decoder and the generated JSON Schema (`pattern`) agree.
- `crates/core/src/payload.rs` `ThreadRegistered`: `role_name: Option<RoleName>` with exactly `LaunchExited::failed_start`'s attributes: `#[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::wire::present")]`, `#[ts(optional)]`, `#[schemars(with = "RoleName")]`. Old events (no member) decode; an explicit `null` or an invalid name fails the payload schema and becomes a `GenericEvent` (mvp §2.1), never a stream failure. The `content.rs` walker needs no change.
- `crates/core/src/sync.rs` `ThreadInfo`: `role_name: Option<RoleName>`, present as `null` (a projection type, not a payload). Update the constructors in `packages/web` (`src/sync/state.ts`, `src/sync/model/server.ts`) and their fixtures so the PWA compiles.
- `crates/core/src/command.rs`: `RoleContinueArgs { role_name, agent?, cwd?, prompt? }` with `deny_unknown_fields`; the result is `SpawnResult`. `crates/core/tests/contracts_export.rs` gains `export_ts` and `export_schema` for `RoleContinueArgs` and `RoleName`.
- `crates/core/src/http.rs` `ErrorCode`: `RoleActive`, `RoleMismatch`, both handler codes at 409 without `retry_after`, classified in `handler_code` (`crates/daemon/src/http/commands.rs:129`).
- `crates/core/src/auth.rs`: `Action::RoleContinue` added to `Action::ALL` (the array length grows), granted to `TokenKind::Owner` only; `CommandSpec { name: "role_continue", action: Action::RoleContinue, … }` in `MVP_COMMANDS`, so the HTTP guard refuses other kinds with 403 `forbidden` before the body is read or a receipt exists. `CommandRegistry::register` panics for a name outside `MVP_COMMANDS`, so the registration and the handler land together.

R2-C1 tests: `thread_registered_role_name_wire` compares an untagged payload with a stored pre-R2 fixture byte for byte and round-trips a tagged one; `crates/core/tests/schema_agreement.rs` adds absent, valid, `null`, and invalid-name (`Orchestrator`, empty, 65 characters) cases through both the serde decoder and the generated schema, so a regenerated but wrong schema fails.

## Store (R2a)

- Migration `V5`: `CREATE TABLE proj_roles (role_name TEXT PRIMARY KEY, current_thread_id TEXT NOT NULL REFERENCES proj_threads (thread_id)) STRICT;` and `proj_threads.role_name TEXT NULL`. Add its fingerprint to `FINGERPRINTS` and bump `PROJECTION_VERSION`, so `open` clears projection rows and replays `events` (`project.rs:512` discovers `proj_*` tables and their FK order). A V4 upgrade fixture checks that the epoch, the history, and untagged threads survive and that no role appears for an untagged registration. No `CHECK` on `role_name`: only decoded payloads reach the projection, and the type already enforces the pattern.
- `project.rs`: on `thread_registered` with `role_name`, set the thread's column and upsert `proj_roles` to that thread. Host-stream order is registration order, live and on replay.
- `readers.rs`: `role(name) -> Option<(ThreadRow, Option<LaunchRow>)>`: `proj_roles`, then the current thread and its current launch.

R2-C2 (`roles_projection_rebuild`): two registrations of one role interleaved with another role and an untagged thread; after clearing projection rows and replaying, assert the expected newest thread ids and their agent and path from literal expectations, not from the rows read before the rebuild.

## Command (R2a)

`RoleContinueHandler` in `crates/daemon/src/supervisor/commands.rs`, beside `SpawnHandler`, sharing `launch_effect`:

1. `prepare`: parse `RoleContinueArgs` (the name is validated by `RoleName`). The guard has already checked the action.
2. Intent closure: read the role. None: require `agent` and `cwd` (else 404 `not_found`). Some: take the tag's agent and cwd; a given `agent` or `cwd` not byte-equal to the stored value is 409 `role_mismatch`. `spawn` stores `cwd` as the CLI sent it after `std::path::absolute` (`agent_cmd.rs:1322`) and the daemon only checks it is absolute and a directory (`ops.rs:155`), without canonicalising; the comparison uses the same form (design §4 limit). Default an absent `prompt` to `format!("{name}, continue")`, then run `admit_prompt` with the resolved agent, as `ResumeHandler` does (`commands.rs:209`), since `agent` may be absent from the args. Then D4's table on the current thread: active → `role_active`; exited without confirmed death → `death_unconfirmed`. A refusal appends nothing, not even the `resume_blocked` attention a resume raises.
3. Effect: `launch_op` with `LaunchKind::Spawn { agent, cwd, task: None, parent: None, worktree: None, role: Some(RoleCheck { name, expected_current }) }`, `expected_current` the current thread read in step 2 (or `None`).
4. `reservation_job` (`ops.rs:484`), in the `Spawn` arm before pushing `thread_registered`: re-read the role; if its current thread is not `expected_current`, or is active, return `Ok(Err(RoleActive))` (or `DeathUnconfirmed`), mapped to 409 by `launch_op` with nothing appended. The writer is single and the reserved launch has no exit reason, so it counts as active from the commit that registers it, before the PTY starts.

`role_name` never reaches `LaunchInput`, so the plan, argv, and env equal a plain spawn's.

Tests:

- `role_continue_registers_tag` (R2-1): an unknown role with agent and cwd; `snapshot.thread.role_name` and `GET /api/threads` carry it.
- `role_continue_after_restart` (R2-2, FakeCli): continue, stop, assert `death_confirmed: true` on `t1`'s launch, restart the daemon on the same state directory, continue with the name alone; assert `outcome: "started"`, `t2 ≠ t1`, the same agent and cwd, the queued input's text exactly `orchestrator, continue`, and the FakeCli-reported `task set blocked` summary carrying the same decision id.
- `role_continue_refuses_active` (R2-3): current thread starting, running idle, running busy, stopping, and exited unconfirmed; each 409 with stream heads unchanged.
- `role_continue_concurrent` (R2-C3): two command ids; hold both at a new pause point before the reservation job (after step 2) so both pass the first check on the same old tag; release; assert one `thread_registered`, one launch, one 409 `role_active`, with the winner held in `starting`. Without the pause the loser can see the winner's tag at step 2 and pass with the transactional re-check removed.
- `role_continue_leaves_old_thread` (R2-C4): a successful replacement in state (b) and a `death_unconfirmed` refusal in (c); the old thread's stream head is unchanged in both (the refusal must not copy resume's `resume_blocked`).
- `role_continue_refusals` (R2-C5): unknown role without `agent`, without `cwd`, a bad name (400 `bad_args`), and a mismatch of each field against a real tag; host stream head unchanged.
- `role_continue_owner_only` (R2-C6): through the production HTTP router and guard, valid `agent`, `hook`, and other non-owner credentials get 403 with no receipt, event, or launch; a valid owner token through the same route starts one.
- `role_launch_spec_matches_spawn` (R2-C7): run `role_continue` and `spawn` (same agent, cwd, prompt) through the supervisor with FakePty and compare the captured `SpawnSpec` (argv, cwd, env) after normalising per-launch ids and tokens. Comparing two `plan` calls on one hand-built `LaunchInput` is vacuous.
- R2-C9: add `("role_active", 409)` and `("role_mismatch", 409)` to `CODES` and both names to `HANDLER_CODES` in `crates/daemon/tests/http_commands.rs`, and assert both production refusals come back 409 without `retry_after`. The exhaustive `handler_code` match forces classification but not the status.

## CLI

- `args.rs`: `Command::Role { command: RoleCommand::Continue { name, agent: Option<AgentArg>, cwd: Option<PathBuf>, prompt: Option<String> } }`. `--cwd` has no default (unlike `spawn`), so running in another directory never mismatches; it goes through `std::path::absolute` as `spawn`'s does. `--prompt` absent is sent absent (the daemon applies the default).
- Owner credential mode only: in launch context it fails like `daemon` and `open`; the refusal string in `lib.rs:244` names `chaldea role` too.
- Retries one `command_id` as `spawn` does. Output and exits follow `spawn`: the `SpawnResult` JSON, and exit 1 on `outcome: "spawn_failed"` (the result can still hold a registered thread).
- Refusals, formatted by the command itself rather than the shared `refused()` (whose 404 text names a thread): 404 → "unknown role <name>; give --agent and --cwd to create it"; 409 `role_mismatch` → names the field. On `role_active` or `death_unconfirmed`, read `GET /api/threads`, take the **last** thread whose `role_name` matches (the list is in registration order, so earlier ones are superseded), then read `GET /api/threads/{id}` for its process state, launch id, and `death_confirmed` (`ThreadInfo` has no launch facts). Print them on stderr; for `death_unconfirmed` print `chaldea stop <t> --assume-dead` as the preview, which shows the evidence and then needs `--launch <l>` to confirm. The daemon's error body stays `ErrorBody { code }`. Exit 1.

## `wait --until task --input` (R2b)

- `lib.rs` parse gate (`:169`): accept `--input` with `--until task`; keep refusing every other value except `idle`. `verb()` (`:395`): map `until: None` with `--input` to `Until::Idle` (it maps to `Exited` today and `wait` ignores it for `--input`), keep `None` without `--input` as `Exited`.
- `agent_cmd.rs` `wait`: dispatch three ways: `(Idle, Some(id))` → the existing `input_turn` waiter (unchanged); `(Task, Some(id))` → the new task-after-input path; `(_, None)` → unchanged.
- Task-after-input path: poll `summary_until` at `self.period`. When the summary shows a task outcome, read the snapshot (`task_report` with the input id):
  - Page backward from `as_of_seq` until `input_created(id)` is found, even when a `task_set` is in `recent_events` (the shortcut for the plain report would skip verifying the input). A `task_set` met before `input_created(id)` (higher seq) is the fresh report: match and print it. Reaching `input_created(id)` with no newer `task_set` is stale. Reaching the stream start without it: exit 1, "input <id> not found on this thread".
  - Stale: if `needs-owner` holds on that same snapshot, match it (W4); else, if the snapshot's process is `exited`, exit 1 ("the launch exited"); else sleep `self.period` (bounded by the cutoff) and poll again. No immediate re-read: the summary keeps showing the stale outcome, and an unslept loop would hammer the summary, snapshot, and history reads.
- Tests (`wait_task_after_input`): unit scripts for a stale `blocked` followed by a later `blocked` with a different summary (catches a state-transition check), a later `completed`, the input below `recent_events` with a `task_set` inside them, an unknown input (exit 1), an exit with only a stale report (exit 1), `needs-owner` on the stale snapshot, and the poll interval honoured after a stale read. E2E in `orchestration`: FakeCli holds `blocked` visible, the wait starts, a poll is observed, then the fake commits a new report before the input's ack while the turn is held; the wait returns with that report while the turn is still running.

## Skill (R2b)

`skills/chaldea-role/SKILL.md` with D6's content: frontmatter `name: chaldea-role` and a description that triggers on "<name>, continue" and on an instruction naming a role. Claude Code discovers project skills under `.claude/skills/<name>/SKILL.md` and user skills under `~/.claude/skills/`; the runbook copies it into the repository's `.claude/skills/chaldea-role/`, and the repository's `CLAUDE.md` has one line: "Roles live in `roles/<name>/`; follow the `chaldea-role` skill." The skill states the owner's answer form `<id>: <option>` and that a pending decision ends the turn after `task set blocked`. The project's `.claude/settings.json` must allow `chaldea task set` and writes under `roles/`; the skill says so for the owner's setup. Follow the `writing-for-agents` conventions the rescue skill uses.

## R2 runbook (real host)

macOS, real Claude Code (record its version; the trust observation in `o1-orchestration-impl-notes.md` is from 2.1.333), the same user profile on both days, an isolated daemon as in that file's "M3 runbook" (own `--state-dir`, free port), CLI only with the owner token, repository `/work/repo` set up as in "Skill" above:

1. Day 1: `chaldea role continue orchestrator --agent claude --cwd /work/repo --prompt "orchestrator, start: <instruction>"` (the prompt names the role). Answer the folder-trust dialog only on the path's first use (setup, unscored). `chaldea wait <t1> --until task --input <i1>` → `blocked` with `D-…`; `state.md` names it.
2. `chaldea stop <t1>`; check `death_confirmed: true` on `t1`'s launch (`GET /api/threads/<t1>`). If it is not confirmed, record it and follow the existing recovery (`stop --assume-dead`); the run then exercises D4(c), not the main path. Stop the daemon by its PID; start it on the same state directory.
3. Day 2: `chaldea role continue orchestrator` → `t2 ≠ t1`, same cwd, no key press. `wait <t2> --until task --input <i2>` → `blocked`, same id (R2-2). Rerun `role continue orchestrator`: exit 1 naming `t2` (R2-3).
4. `chaldea send <t2> "D-…: alpha"` → `i3`; `wait <t2> --until task --input <i3>` → `completed`; `state.md` records `alpha` (R2-4).
5. R2-5: read each thread's events for `tool_activity` with a question tool (Claude Code's `AskUserQuestion`); any is a fail, whether or not a card was sampled.
6. Stop `t2` and the daemon by PID.
