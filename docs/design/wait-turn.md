# `chaldea wait` for a Sent Turn and an Owner's Moment

Issue #113 (from #115's Phase 1 dogfooding) reports three gaps in `chaldea wait` (`docs/mvp-design.md` §2, supervisor SD16):

1. `send` then `wait --until idle` returns at once: the turn is still `idle` while the input is `queued` or `sending`.
2. While a permission card is open (`turn_state: awaiting_approval`, no attention cause), no `--until` value returns.
3. At the timeout, `wait` exits 4 saying "the daemon did not answer in time", though it answered and the condition did not hold.

The change is CLI-only (`crates/cli`); the daemon, its API, and the PWA are unchanged.

## 1. Decisions

### W1. `--input <input_id>`: wait for the turn an input starts

`chaldea wait <thread> --input <input_id> [--timeout <dur>]` holds when the input is `acked` and, at a summary read after that ack was seen, the process is `running` and the turn `idle`. `--input` implies `--until idle` and is a usage error with any other `--until`. The id is the `input_id` `send` prints (`SendResult.input_id`, `crates/core/src/command.rs:258-263`).

It runs in two phases against the one cutoff, as SD16's wait does:

- **Input phase.** The CLI reads the thread stream backward from the head (`GET /api/events?stream_id=thread:<t>&before_seq=<max>&limit=<n>`, `crates/daemon/src/http/sync_api.rs:108-130`; the backward page of `crates/cli/src/agent_cmd/preview.rs:87-115`, halving `limit` on a body-limit error) until it finds the input's `input_created` (`crates/core/src/event.rs:194`, `crates/core/src/payload.rs:463`). The newest `input_state_changed` of that id seen on the way (`event.rs:195`, `payload.rs:474-478`, `to`) is its state; the first page's highest seq is the cursor. Each later poll reads forward from the cursor (`after_seq`) and takes that id's newest `to`. Reaching a `launch_reserved` before `input_created` ends the wait with exit 1, "the input is not one of this thread's current launch". Then:
  - `queued`, `sending`, `sent` → poll again.
  - `acked` → the turn phase.
  - `rejected`, `cancelled`, `dismissed`, `unconfirmed` → exit 1, "the input ended `<state>`" (for `unconfirmed`: "the owner decides with `chaldea input resolve`"). `unconfirmed` is not terminal (`crates/core/src/input.rs:39-48`), but only the owner moves it, and its `input_unconfirmed` attention already asks for them.
- **Turn phase.** The existing `idle` condition on `GET /api/threads/{thread_id}` (`ThreadSummary`, `crates/core/src/sync.rs:394-404`): `process_state` `running` and `turn_state` `idle` → print the summary, exit 0; `exited` → exit 1, "the launch exited".

Why "acked, then idle" is the end of that input's turn: the daemon acks an input and applies `PromptSubmitted` (turn → `running`) in one job (`crates/daemon/src/supervisor/send/hooks.rs:415-456`), so no committed state has the input `acked` and the turn still in its pre-prompt `idle`. After that job the turn returns to `idle` only through `Stop` (→ `unknown`, `crates/core/src/state.rs:188`) and then readiness, or an owner's `ready`. A launch's exit moves `queued` to `cancelled` and `sending`/`sent` to `unconfirmed` in its exit job (`docs/design/supervisor.md:488`), so the input phase never waits on a dead launch.

The condition stays level-triggered: a `wait --input` started after the turn already ended returns at once.

### W2. `--until needs-owner`

Holds when `attention_count > 0` or `turn_state` is `awaiting_approval` (`sync.rs:398`, `sync.rs:401`; `TurnState::AwaitingApproval`, `state.rs:36`). It covers every attention cause and every open card of the current launch, the orphan card after an Esc included (its turn stays `awaiting_approval`). `exited` without it → exit 1, as for `idle` and `attention`. `attention` keeps its meaning.

### W3. The timeout says what was not reached

Exit 4 (`ExitCode::Timeout`) stays. When a wait passes its cutoff after at least one read was answered, it prints `the wait's condition (<condition>) was not reached within <timeout>`, where `<condition>` is `exited`, `idle`, `attention`, `needs-owner`, or `the end of input <id>'s turn (input <state>)`. When no read was answered, it keeps "the daemon did not answer in time" (`crates/cli/src/agent_cmd.rs:345-347` stays for other commands). Only `wait` changes.

## 2. Alternatives

| Alternative | Rejected because |
|---|---|
| Edge-triggered `idle`: wait to see the turn leave `idle`, then return to it | A turn shorter than the 250 ms poll (`agent_cmd.rs:39`) is never seen and the wait hangs; a wait started late misses the edge. |
| Polling the thread snapshot's `inputs` (`sync.rs:225-226`) | SD16 rejected the snapshot as the wait's read: its size grows with the thread, beyond the CLI's 1 MiB bound, four times a second. |
| A new `ThreadSummary` field (last acked input, or open inputs) | A daemon and public-schema change the stream already answers. Revisit if paging proves costly. |
| `chaldea send --wait` | Couples send's retries and exit codes to the wait; `--input` also serves a script that sends, works, then waits. It can become sugar later. |
| Counting an open card as `attention` | Changes a documented value whose count is the attention set; new attention causes are out of scope. |
| A new exit code for "not reached" | 4 is the documented timeout code (`chaldea stop` shares it) and scripts already branch on it; only the message was wrong. |

## 3. Acceptance criteria

- **AC-1.** When `chaldea wait <t> --input <id>` runs right after `chaldea send <t> -- <prompt>` printed `<id>`, the CLI shall not exit while the input is `queued`, `sending`, or `sent`, and shall exit 0 with the summary only after the input is `acked` and the turn has returned to `idle`. Observed: send, then `wait --input` on a Claude FakeCli launch whose `Stop` comes 2 s after the prompt; `wait` returns after the `Stop`'s settle, not at once.
- **AC-2.** While the current launch has an open permission card and no attention cause, `chaldea wait <t> --until needs-owner` shall exit 0 with a summary whose `turn_state` is `awaiting_approval`. Observed: FakeCli `@fake permission-hold`, then the wait.
- **AC-3.** If a wait's cutoff passes after the daemon answered a read and the condition did not hold, then the CLI shall exit 4 and print that the condition was not reached within the timeout, not that the daemon did not answer. Observed: `wait --until exited --timeout 1s` on a running thread.

## 4. Public contract change (`docs/mvp-design.md` §2, described only)

The `chaldea wait` sentence becomes: `chaldea wait <thread> [--until exited|idle|attention|needs-owner] [--input <input_id>] [--timeout <dur>]` (default `exited`, 10 min). `needs-owner` holds when the thread has attention or an open card (`turn_state` `awaiting_approval`). `--input` (only with `idle`) holds once that input is `acked` and the turn is `idle` again, read from the thread stream and the summary; the wait exits 1 when the input ends in any other state or is not the current launch's. Exits stay 0 / 1 / 4; at 4 it says the condition was not reached within the timeout, or that the daemon did not answer when no read was answered. Supervisor SD16 and its CL-26 row get the same text, and SD16's "left for 10b's `send` then `wait` pattern" points here.

`skills/chaldea-rescue/SKILL.md:16` (`wait --until idle --timeout 5m` to observe) stays correct: `idle` is unchanged.

## 5. Invariants and tests

| Invariant | Guard |
|---|---|
| An `--input` wait never exits 0 before its input is `acked`, whatever the turn. | `agent_cmd::tests::wait_input` (stub server): pages with the input `queued` then `sending` and an `idle` summary keep polling; `acked` then `idle` → 0; each of `rejected`, `cancelled`, `dismissed`, `unconfirmed` → 1 naming it; `launch_reserved` before `input_created` → 1; a body-limit error halves `limit`; `exited` in the turn phase → 1. |
| `needs-owner` holds on a card alone and on attention alone. | `agent_cmd::tests::wait_conditions`: `awaiting_approval` with count 0 → 0; `running`/`idle`/0 → polls; `exited` → 1. |
| The timeout exit is 4 and its message tells "not reached" from "no answer". | `agent_cmd::tests::wait_cutoff`: an answered-but-false read, then the cutoff → 4 with the new line; only 503s → 4 with the old line. |
| The real CLI meets AC-1 and AC-2. | `supervisor_e2e::send_then_wait_turn` (FakeCli `echo` gains a testkit option emitting `Stop` a set delay after each prompt) and `supervisor_e2e::wait_needs_owner_on_card`. |
| The rescue skill's commands still parse. | `rescue_skill::rescue_skill_commands`, unchanged. |

## 6. Risks and limits

- W1 relies on ack and `PromptSubmitted` sharing one job (`hooks.rs:427-456`). Splitting them would let the pre-prompt `idle` satisfy the wait. The e2e catches a turn that never started only through its timing.
- An input `acked` by `chaldea input resolve` has no turn tied to it; the wait returns at the next `idle`.
- If another turn starts (a human prompt, a later send) before the wait reads `idle`, the wait lasts until that turn ends.
- A turn left `unknown` (a `Stop` that does not settle, supervisor-send SB14) never becomes `idle`; the wait times out. `needs-owner` does not cover it.
- An `--input` wait does not return when a card opens during the turn; it runs to its timeout. A caller waits on `needs-owner` separately.
- A long turn adds forward pages to each poll; each page is bounded by `limit` and the body limit.

## 7. Open questions

1. Should `--input` also return (with a distinct exit) when the thread needs the owner during the turn, so one wait covers both moments? Not in the reported cases; left out under the main-path rule.
2. Is `needs-owner` the name, or should it be `owner`?
