# `chaldea wait` for a Sent Turn and an Owner's Moment

Issue #113 reports three gaps in `chaldea wait` (`docs/mvp-design.md` §2, supervisor SD16):

1. `send` then `wait --until idle` returns at once: the turn is still `idle` while the input is `queued` or `sending`.
2. While a permission card is open (`turn_state: awaiting_approval`, no attention cause), no `--until` value returns.
3. At the timeout, `wait` says "the daemon did not answer in time", though it answered.

The change is CLI-only; the daemon, API, and PWA are unchanged.

## 1. Decisions

### W1. `--input <input_id>`: wait for the turn an input starts

`chaldea wait <thread> --input <input_id> [--timeout <dur>]` holds when the input is `acked` and, at a summary read after that ack was seen, the process is `running` and the turn `idle`. `--input` implies `--until idle` and is a usage error with any other `--until`. The id is `SendResult.input_id` (`crates/core/src/command.rs:258-263`).

Two phases share the one cutoff:

- **Input phase.** The CLI reads the thread stream backward from the head (`GET /api/events?…&before_seq=<max>&limit=<n>`, `crates/daemon/src/http/sync_api.rs:108-130`) until it finds the input's `input_created`. The newest `input_state_changed` of that id seen on the way is its state, else `input_created.initial_state`; the first page's `head_seq` is the cursor and its `epoch` the run's. Reaching a `launch_reserved` before `input_created` ends the wait with exit 1, "the input is not one of this thread's current launch". Each later poll reads forward from the cursor (`after_seq`), takes that id's newest `to`, and moves the cursor to the last returned event's seq, reading the next page at once while `has_more`. A `Snapshot` reply or another `epoch` starts the backward scan again from the head. Either direction halves `limit` on a body over the client's limit.
  - `queued`, `sending`, `sent` → poll again.
  - `acked` → the turn phase.
  - `rejected`, `cancelled`, `dismissed`, `unconfirmed` → exit 1, "the input ended `<state>`" (for `unconfirmed`: "the owner decides with `chaldea input resolve`"). A late `UserPromptSubmit` can still ack `unconfirmed` (§6), but its attention already asks for the owner.
- **Turn phase.** The existing `idle` condition on the summary (`crates/core/src/sync.rs:394-404`) → exit 0 with it; `exited`, or a current launch other than the input's (`input_created.launch_id`) → exit 1.

"Acked, then idle" ends that input's turn: on the non-stale path (§6), the ack and `PromptSubmitted` (turn → `running`) commit in one job (`crates/daemon/src/supervisor/send/hooks.rs:415-456`), and the turn returns to `idle` only through `Stop` and readiness (`crates/core/src/state.rs:188`) or an owner's `ready`. A launch's exit moves `queued` to `cancelled` and `sending`/`sent` to `unconfirmed` in its exit job (`docs/design/supervisor.md:488`). It stays level-triggered: started after the turn ended, it returns at once.

### W2. `--until needs-owner`

Holds when `attention_count > 0` or `turn_state` is `awaiting_approval` (`sync.rs:398-401`, `state.rs:36`), so it covers every open card, the orphan card after an Esc included. `exited` without it → exit 1, as for `idle` and `attention`. `attention` keeps its meaning.

### W3. The timeout says what was not reached

Exit 4 (`ExitCode::Timeout`) stays. After at least one usable read (a decoded `200`; a `408` or `503` is not one), a wait past its cutoff prints `the wait's condition (<condition>) was not reached within <timeout>`, where `<condition>` is `exited`, `idle`, `attention`, `needs-owner`, or `the end of input <id>'s turn (input <state>)`. Without one, it keeps "the daemon did not answer in time". Other commands are unchanged.

## 2. Alternatives

| Alternative | Rejected because |
|---|---|
| Edge-triggered `idle` (leave, then return) | A turn shorter than the 250 ms poll, or ended before the wait, is never seen. |
| Polling the snapshot's `inputs` (`sync.rs:225-226`) | SD16 rejected it: its size grows with the thread past the CLI's 1 MiB bound. |
| A new `ThreadSummary` field (last acked input, or open inputs) | A daemon and public-schema change the stream already answers. |
| `chaldea send --wait` | Couples send's retries and exits to the wait; `--input` also serves a script that sends, works, then waits. |
| Counting an open card as `attention` | Changes a documented value whose count is the attention set; new attention causes are out of scope. |
| A new exit code for "not reached" | 4 is the documented timeout code scripts branch on; only the message was wrong. |

## 3. Acceptance criteria

- **AC-1.** When `chaldea wait <t> --input <id>` runs right after `chaldea send <t> -- <prompt>` printed `<id>`, the CLI shall not exit while the input is `queued`, `sending`, or `sent`, and shall exit 0 with the summary only after the input is `acked` and the turn has returned to `idle`. Observed: FakeCli holds its `Stop`; with the input `acked` and the turn `running`, `wait` is still running; after the `Stop` is released, it returns 0.
- **AC-2.** While the current launch has an open permission card and no attention cause, `chaldea wait <t> --until needs-owner` shall exit 0 with a summary whose `turn_state` is `awaiting_approval`. Observed: FakeCli `@fake permission-hold`, then the wait.
- **AC-3.** If a wait's cutoff passes after a usable read and the condition did not hold, then the CLI shall exit 4 and print that the condition was not reached within the timeout. Observed: `wait --until exited --timeout 1s` on a running thread.

## 4. Public contract (`docs/mvp-design.md` §2)

`chaldea wait <thread> [--until exited|idle|attention|needs-owner] [--input <input_id>] [--timeout <dur>]` (default `exited`, 10 min). `needs-owner` holds when the thread has attention or an open card (`turn_state` `awaiting_approval`). `--input` (only with `idle`) holds once that input is `acked` and the turn is `idle` again, exiting 1 when the input ends in any other state or is not the current launch's. Exits stay 0 / 1 / 4, with W3's line at 4. SD16 and CL-26 point here.

`skills/chaldea-rescue/SKILL.md:16` (`wait --until idle`) stays correct.

## 5. Invariants and tests

| Invariant | Guard |
|---|---|
| An `--input` wait never exits 0 before its input is `acked`, whatever the turn. | `wait_input::wait_input` (stub server): the input `queued` (from `initial_state`) then `sending` with an `idle` summary keeps polling; `acked` then `idle` → 0; each of `rejected`, `cancelled`, `dismissed`, `unconfirmed` → 1 naming it; `launch_reserved` before `input_created` → 1; `exited`, or another launch `idle`, in the turn phase → 1. `wait_input_sent_is_not_acked`: `sent` with `idle` keeps waiting. |
| The input phase reads every event once and recovers from the stream's fallbacks. | `wait_input::wait_input_pages`: a backward scan across two pages; a forward read with `has_more` reads on from the last event's seq; a `Snapshot` reply rescans from the head; a body-limit error halves `limit`. |
| `--input` goes only with `idle`. | `wait_input::wait_input_args`: `--input` with `--until exited`, `attention`, or `needs-owner` is a usage error; alone, or with `--until idle`, it parses. |
| `needs-owner` holds on a card alone and on attention alone. | `agent_cmd::tests::wait_conditions`: `awaiting_approval` with count 0 → 0; `running` with count 2 and no card → 0; `running`/`idle`/0 → polls; `exited` → 1. |
| The timeout exit is 4 and its message tells "not reached" from "no answer". | `agent_cmd::tests::wait_cutoff`: a usable false read, then the cutoff → 4 with the new line; only 503s → 4 with the old line; `wait_input::wait_input_cutoff`: an `--input` wait names the input and its state. |
| The real CLI meets AC-1 and AC-2. | `supervisor_e2e::send_then_wait_turn` (FakeCli `echo --stop-gate` holds each prompt's `Stop` until a file exists) and `supervisor_e2e::wait_needs_owner_on_card`. |
| The rescue skill's commands still parse. | `rescue_skill::rescue_skill_commands`, unchanged. |

## 6. Risks and limits

Recorded, not fixed (outside #113's cases):

- W1 relies on ack and `PromptSubmitted` sharing one job (`hooks.rs:427-456`). Splitting them would let the pre-prompt `idle` satisfy the wait.
- A stale `UserPromptSubmit` (below the turn watermark, `hooks.rs:400-403`) acks without `PromptSubmitted`: the turn stays `unknown` (timeout), an earlier eligible `Stop` settles to `idle` too soon (early 0), or the prompt's own eligible `Stop` commits first and the wait returns 0 after the turn ends.
- When the wait observes `unconfirmed`, a later ack by a late `UserPromptSubmit` comes after its exit 1 (one page holding both: the newest wins).
- A user `Stop` hook that makes Claude continue after the daemon settled the turn: the wait may return 0 before Claude finishes.
- An input `acked` by `chaldea input resolve` has no turn tied to it; the wait returns at the next `idle`.
- Another turn on the same launch started before the wait reads `idle` extends it to that turn's end (a resumed launch exits 1).
- A turn left `unknown` (an unsettled `Stop`, supervisor-send SB14) times the wait out; `needs-owner` does not cover it.
- A card opened mid-turn does not end an `--input` wait; callers wait on `needs-owner` separately.
- Forward reads run only in the input phase, each poll reading only new events. One that falls behind the replay bounds while the thread snapshot exceeds the client's body limit exits 1 instead of rescanning.
- The AC-1 e2e cannot tell a FakeCli `Stop` sent before its gate opened if it lands inside the settle window.
