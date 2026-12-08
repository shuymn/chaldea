# R2 Implementation Notes

Code-level detail for `r2-role-tag.md`. The design's decisions (D1–D6) and criteria govern; these notes say where each lands in the current code.

## Wire (R2a)

- `crates/core/src/payload.rs` `ThreadRegistered`: `role_name: Option<RoleName>`, serialized with `skip_serializing_if = "Option::is_none"`, decoded with `crate::wire::present` (an explicit `null` is refused as a schema failure, so the payload has one spelling), `#[ts(optional)]`, as `LaunchExited::failed_start`. The `content.rs` walker needs no change (no `Content` field).
- `RoleName` (`crates/core/src/ids.rs` or beside `ThreadRole`): a string newtype validated on decode, `[a-z0-9][a-z0-9_-]{0,63}`. A stored payload that fails it becomes a `GenericEvent` (mvp §2.1), never a stream failure.
- `crates/core/src/sync.rs` `ThreadInfo`: `role_name: Option<RoleName>`, present as `null` (a projection type, not a payload).
- `crates/core/src/command.rs`: `RoleContinueArgs { role_name, agent?, cwd?, prompt? }` with `deny_unknown_fields` like the other args; the result is `SpawnResult`.
- `crates/core/src/http.rs` `ErrorCode`: `RoleActive`, `RoleMismatch` (409); classified in `handler_code` (`crates/daemon/src/http/commands.rs:129`), whose exhaustive match forces it.
- `packages/contracts`: regenerate the TypeScript types and JSON Schema; the drift tests cover R2-C1.

## Store (R2a)

- Migration `V5`: `CREATE TABLE proj_roles (role_name TEXT PRIMARY KEY, current_thread_id TEXT NOT NULL REFERENCES proj_threads (thread_id)) STRICT;` and `proj_threads.role_name TEXT NULL`. Add its fingerprint to `FINGERPRINTS` and bump `PROJECTION_VERSION`, so `open` rebuilds projections from `events` (the existing path; no data migration).
- `project.rs`: on `thread_registered` with `role_name`, set the thread row's column and upsert `proj_roles` to that thread. Host-stream order is the registration order, so the newest registration wins on rebuild as live (R2-C2).
- `readers.rs`: `role(name) -> Option<(ThreadRow, Option<LaunchRow>)>` reading `proj_roles` then the current thread and its current launch.

## Command (R2a)

`RoleContinueHandler` in `crates/daemon/src/supervisor/commands.rs`, beside `SpawnHandler`, sharing `launch_effect`:

1. `prepare`: parse and validate the name. Owner token only (`grant(auth.kind, Action::RoleContinue)`, a new action whose only `✓` is owner); other kinds 403 `forbidden`.
2. Intent read: the role's row. None: require `agent` and `cwd` (else 404 `not_found`). Some: take the tag's agent and cwd; a given `agent` or `cwd` not byte-equal to the tag's is 409 `role_mismatch`. The CLI sends `--cwd` through `std::path::absolute` as `spawn` does (`agent_cmd.rs:1322`), so the comparison is on the same form. Then D4's table on the current thread: active → `role_active`, or `death_unconfirmed` when exited without confirmed death.
3. Effect: `launch_op` with `LaunchKind::Spawn { agent, cwd, task: None, parent: None, worktree: None, role: Some(RoleCheck { name, expected_current }) }`, where `expected_current` is the current thread id read in step 2 (or `None`).
4. `reservation_job` (`ops.rs:484`), in the `Spawn` arm before pushing `thread_registered`: re-read the role's row; if its current thread is not `expected_current`, or it is active, return `Ok(Err(RoleActive))` (or `DeathUnconfirmed`). The writer is single, so this check and the new registration are atomic (R2-C3). Then push `thread_registered` with `role_name`.

Nothing is appended to the old thread (R2-C4): unlike `resume`, the `death_unconfirmed` refusal raises no `resume_blocked` attention on it.

The prompt is admitted as `spawn`'s is (`admit_prompt`); Claude's first prompt is the queued input created with the launch, so `SpawnResult.input_id` is the id D5's wait takes.

R2-C7 compares `plan(&LaunchInput)` for a role launch and a plain spawn with the same agent, cwd, and prompt: `role_name` never reaches `LaunchInput`.

## CLI

- `args.rs`: `Command::Role { command: RoleCommand::Continue { name, agent: Option<AgentArg>, cwd: Option<PathBuf>, prompt: Option<String> } }`. `--cwd` has no default (unlike `spawn`, which takes the current directory), so running it in another directory never mismatches. `prompt` defaults to `format!("{name}, continue")`.
- Owner credential mode only: in launch context (o1 D1) it fails like `open`.
- Retries one `command_id` as `spawn` does. On `role_active` or `death_unconfirmed`, it reads `GET /api/threads`, prints the role's current thread (id, process state, death confirmed) on stderr, and for `death_unconfirmed` names `chaldea stop <t> --assume-dead`; exit 1.

## `wait --until task --input` (R2b)

- `args.rs` / `agent_cmd.rs` `wait`: accept `--input` with `--until task` (W1 keeps refusing every other value). `--input` without `--until` still means `idle`.
- `task_report.rs`: with an input id, the match requires the newest `task_set` at or below the snapshot's `as_of_seq` to have a `seq` above that input's `input_created`. Paging backward from `as_of_seq` within `REPORT_CUTOFF`: meeting the `task_set` first and then the `input_created` is a match; meeting the `input_created` first (no newer `task_set`) is `NoLonger`, so polling goes on; reaching the stream's start without the input is exit 1 ("input not found on this thread").
- `needs-owner` keeps matching as W4 says (an owner's moment is not a stale report).
- Tests: unit `wait_task_after_input` (stale `blocked` before the input polls on; a later `blocked` and `completed` match; input not found exits 1), e2e in `orchestration` with FakeCli `task set` before and after a `send`.

## Skill (R2b)

`skills/chaldea-role/SKILL.md` with the D6 content, frontmatter `name: chaldea-role` and a description that triggers on "<name>, continue". The project's `.claude/settings.json` must allow `chaldea task set` and writes under `roles/`; the skill says so for the owner's setup. Follow the `writing-for-agents` conventions the rescue skill uses.

## R2 runbook (real host)

macOS, real Claude Code, an isolated daemon as in `o1-orchestration-impl-notes.md` "M3 runbook" (own `--state-dir`, free port), CLI only with the owner token, repository `/work/repo`:

1. Day 1: `chaldea role continue orchestrator --agent claude --cwd /work/repo --prompt "<instruction>"`; answer the folder-trust dialog only if this is the path's first use (setup, unscored). `chaldea wait <t1> --until task --input <i1>` → `blocked` with `D-…`; `state.md` names it (R2-1, R2-5).
2. `chaldea stop <t1>`; stop the daemon by its PID; start it on the same state directory.
3. Day 2: `chaldea role continue orchestrator` → `t2 ≠ t1`, same cwd in `GET /api/threads`; no key press. `wait <t2> --until task --input <i2>` → `blocked`, same id (R2-2). Rerun `role continue orchestrator`: exit 1 naming `t2` (R2-3).
4. `chaldea send <t2> "D-…: alpha"` → `i3`; `wait <t2> --until task --input <i3>` → `completed`; `state.md` records `alpha` (R2-4, R2-5).
5. Stop `t2` and the daemon by PID.
