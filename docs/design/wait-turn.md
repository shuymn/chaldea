# `chaldea wait` for a Sent Turn and an Owner's Moment

Issue #113 reports three gaps in `chaldea wait` (`docs/mvp-design.md` §2, supervisor SD16): `send` then `wait --until idle` returns at once, before the prompt's turn starts; no `--until` value returns while a permission card is open with no attention cause; and a timeout says "the daemon did not answer in time" though it answered. The change is CLI-only.

## Decisions

**W1. `--input <input_id>`.** `chaldea wait <thread> --input <id>` (the id `send` prints) waits for the turn that input starts. It implies `--until idle`, takes `--until task` (W4 carries that rule), and refuses any other `--until`. With `idle`, each poll reads the thread snapshot `chaldea inspect` reads (`GET /api/events` past the head, under its 16 MiB bound), whose `inputs` lists the non-terminal inputs with `state` and `launch_id` (`crates/core/src/sync.rs` `ThreadSnapshot`):

- listed `queued`, `sending`, or `sent` → poll again, unless the `input_gate_timeout` rule below applies; the first listing fixes the input's launch;
- listed `unconfirmed` → exit 1, naming the state and `chaldea input resolve`;
- listed while the thread's `attention` has `input_gate_timeout` for this input (the gate held it `queued` for 60 s) → exit 1, naming the state and, for the owner to assert readiness once the composer is empty and in normal edit mode, `chaldea ready <thread> --launch <launch>` with the input's launch; attention for another input or another cause does not change the wait;
- not listed → it has left the gate (never listed: acked before the first read, so its launch is the one current then): the process `exited` or another launch current → exit 1; the process `running` and the turn `idle` → print the summary, exit 0; else poll again.

An acked input leaves the list in the job that starts its turn, so the `idle` before the prompt never satisfies the wait.

**W2. `--until needs-owner`.** Holds when `attention_count > 0` or `turn_state` is `awaiting_approval`, so an open card counts, the orphan card after an Esc included. `attention` keeps its meaning.

**W3. Timeout wording.** Exit 4 stays. After at least one usable read (a decoded `200`), the line says `the wait's condition (<condition>) was not reached within <timeout>`; for `--input` the condition names the input and where it stands. Without one, it still says the daemon did not answer.

**W4. `--until task`** (`docs/design/o1-orchestration.md` D4). Holds when `task_state` is `blocked`, `completed`, `failed`, or `cancelled`, or W2's `needs-owner` holds; exit 0 means the condition matched, the other exits are as above. A poll whose summary shows one of those task states reads the thread snapshot and decides the match on the snapshot's `task_state`: when it no longer matches, `needs-owner` is decided on that same snapshot (a match prints its summary), else polling goes on. The report is the newest `task_set` at or below the snapshot's `as_of_seq`, taken from its recent events, else from backward pages from `as_of_seq + 1` (the limit halved after a body-limit error) in the snapshot's epoch; a page of another epoch ends the read. This read has its own 10 s cutoff, independent of `--timeout`. Stdout is one JSON object, the snapshot's summary plus `task_summary` (a string, or `null` for a `task_set` without one), so the state and the report always come from one read. A report that cannot be read (an error, the cutoff, an epoch change, no `task_set`) is exit 1 with `chaldea: state observed, report unavailable: <reason>` on stderr and nothing on stdout. A `needs-owner` match prints the summary without `task_summary`. With `--input <id>` (`docs/design/r2-role-tag.md` D5) the report must be made after that input: the backward pages from `as_of_seq + 1` are read, even past a `task_set` in the recent events, down to the input's `input_created`, and only a `task_set` above it matches (the input's ack is not needed). A stale report (none above it) matches `needs-owner` on that same snapshot, else is exit 1 when the snapshot's process has exited, else polls on at the normal interval; when that history search, which runs only once a task outcome is observed, reaches the stream's start without the input, the wait exits 1 (`input <id> not found on this thread`). Before an outcome, an id the thread never had waits as plain `--until task` does (a `needs-owner` match, exit 1 when the launch exits first, or the timeout). Continue-then-wait and answer-then-wait use this one rule.

## Acceptance criteria

- **AC-1.** When `chaldea wait <t> --input <id>` runs right after `chaldea send <t> -- <prompt>` printed `<id>`, the CLI shall not exit before the input's turn has started and returned to `idle`, and shall then exit 0 with the summary, unless a poll sees `input_gate_timeout` for the input while the input is still listed, when it shall exit 1 (W1).
- **AC-2.** While the current launch has an open permission card and no attention cause, `chaldea wait <t> --until needs-owner` shall exit 0 with that summary.
- **AC-3.** If a wait's cutoff passes after a usable read without its condition, then the CLI shall exit 4 and say the condition was not reached within the timeout.

## Verification

- `supervisor_e2e::send_then_wait_turn`: FakeCli `echo --stop-gate` holds the turn's `Stop`; with the input acked and the turn `running`, `wait --input` is still waiting; after the release it returns `idle`.
- `supervisor_e2e::wait_needs_owner_on_card`: `needs-owner` times out with the new line before the card, and returns `awaiting_approval` with no attention after `@fake permission-hold`.
- Unit tests: `wait_input` (snapshot scripts: listed then gone returns only at `idle`; another input's `input_gate_timeout` keeps waiting; `unconfirmed`, this input's `input_gate_timeout`, another launch → 1), `wait_input_acked_before_first_read`, `wait_input_cutoff`, `wait_input_args`, `wait_conditions`, `wait_cutoff`.
- W4: unit tests `wait_task::wait_conditions` (each task outcome, an open card alone, attention alone, `active` with an idle turn timing out, an exit before a match, an outcome kept after the exit) and `wait_task::task_report` (the report paged backward past the recent events, the snapshot's state with its own report after a later `task set`, a `task_set` above `as_of_seq` ignored, a snapshot without the outcome polling on, or matching `needs-owner` on that snapshot, the report read's own cutoff, and the unreadable report's exit 1); `orchestration::wait_until_task_e2e` against a daemon with FakeCli; with `--input`, unit tests `wait_task::wait_task_after_input*` (a stale `blocked` then a later `blocked` or `completed`, the fresh report at `as_of_seq` in the input's page, a report before the ack, the input below the recent events, an unknown input, an exit or `needs-owner` with only a stale report, the timeout line, and the poll interval after a stale read) and `supervisor_e2e::wait_task_after_input` (FakeCli's turn held at its `Stop` while a new report lands); `orchestration::worker_reports_from_launch_env`, where the launched PTY child runs `chaldea task set` with only its launch environment.
- Dogfooding: drive a worker agent with `spawn`, `send`, and `wait` only.

## Limits

- An acked input whose turn ends and a new turn starts on the same launch before the next poll waits until that later turn ends.
- A turn that never reaches `idle` (for example, a `Stop` that does not settle) times the wait out.
- An input the owner resolves as delivered returns at the next `idle`.
- A `dismissed` or `cancelled` input leaves the list too, so the wait returns at the next `idle` on the same launch.
- An id the thread never had is never listed, so the wait returns at the next `idle`.
- `--until task` on a thread whose task outcome was kept across a resume matches at once.
- A worker that never reports is seen only at the timeout, or at its exit (exit 1).
