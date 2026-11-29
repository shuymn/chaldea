# Esc Orphan Card: Owner Dismissal through `ready`

Claude answers Esc on its permission dialog with no hook (2.1.331 capture, 2.1.332 live). The card stays open, the turn stays `awaiting_approval`, and a plain `ready` answers 200 and changes nothing. With this design, `ready` refuses while a card is open, and an explicit dismissal closes the confirmed cards. Implementation: `esc-orphan-card-impl-notes.md`.

## 1. Decisions

| # | Decision | Reason | Rejected |
|---|---|---|---|
| E1 | A plain `ready` answers 409 `card_open` while the current launch has an open card. | `ready` asserts that no dialog is open (send §2.4 C3); an open card contradicts it. | The silent 200; a `ready` that always dismisses (a reflexive `ready` would paste into a live dialog). |
| E2 | A dismissal names the launch and the exact cards confirmed; the write job compares them with the launch's open cards. | A card that opened after the confirmation is never closed. | A boolean flag. |
| E3 | Existing events only: `approval_resolved { superseded }` per card, `readiness_observed { owner_asserted }`, one `status_changed` `awaiting_approval → idle` with cause `readiness_observed`. | No wire change. | A new `StatusCause`; passing through `unknown`; `ApprovalsAllResolved`; `Interrupted`. |
| E4 | `card_open` uses the existing `ErrorBody` (`code` only). | Clients have the card ids from sync and `inspect`. | Ids in the error body. |
| E5 | A dismissal is ordered against human units: it advances the launch fence, and while a human unit is still unrecorded it answers `unit_running`. | A card key can pass its store check and reach the PTY after the commit. | No ordering. |
| E6 | Only the current launch's cards count. | Exit expires old cards; settle filters likewise. | Thread-wide cards. |
| E7 | SB14 is unchanged. After a dismissal, the next turn's `Stop` does not settle and the owner runs `ready` once more. This is documented. | An Esc'd turn cannot be told apart from a late `Stop`. | A synthetic end in the turn log. |
| E8 | C1 D15 is unchanged. | A late `PostToolUse` means a wrong dismissal (§5). | Turn-ref matching. |
| E9 | Every adapter row behaves alike. | `ready` is the owner's, not adapter evidence. | Claude only. |
| E10 | The transcript's interrupt row stays unused. | Nothing orders it against hooks; its text is no contract. | Using it now. |

## 2. Public contract

- **`ready` args:** `{ thread_id, expected_launch_id?, dismiss_approval_ids? }`.
  - `dismiss_approval_ids` holds 1 to 32 distinct ids. It is omitted when not dismissing, so a plain `ready` keeps its canonical form.
  - It requires `expected_launch_id`. A missing launch, an empty array, or a repeated id answers 400 `bad_args`.
  - The result is unchanged: `ReadyResult { launch_id }`.
- **Checks in order:**
  1. The existing target codes (`thread_closed`, `no_live_launch`, `launch_changed`, `not_bound`).
  2. `unit_running`: for any running input unit, and when dismissing, also for an unrecorded human unit.
  3. `card_open`, decided in the write job. Without ids, it is answered when the launch has any open card. With ids, it is answered when the launch has open cards that differ from the ids. With ids and no open card, the command acts as a plain `ready`.
- **New code:** 409 `card_open`. A refusal appends no thread event and writes no byte.
- **Effect:** the E3 events, in one transaction. A retry of the same `command_id` answers the recorded result.
- **CLI:** `chaldea ready <thread> [--launch <id>] [--dismiss-card <approval_id>]...`, pinned to the launch as today.
  - On `card_open` it exits 1.
  - The message says to check the terminal, list the cards with `chaldea inspect <thread>`, and once the dialog is gone, run `chaldea ready <thread> --launch <id> --dismiss-card <id>`.
- **PWA, Mark ready:**
  - With open cards on the pinned launch, the dialog lists each card (tool, input summary). It warns that confirming closes them and that the terminal must show no dialog. Confirm sends the listed set.
  - The dialog closes when the set or the launch changes.
  - On `card_open` it shows "The open permission cards changed. Check the terminal, then mark ready again."
  - While an input stays queued after a dismissal, the gate-timeout banner names the second Mark ready (E7).
- **Rescue skill:** the pinned dismissal, hand-back while a dialog shows, the second `ready`.

## 3. Acceptance criteria

### 3.1 Purpose layer (real Claude, macOS, M1 live record)

| ID | Criterion |
|---|---|
| EC-P1 | When the owner presses Esc on a permission dialog and runs `chaldea ready <t>`, the CLI shall exit 1 with the `card_open` message, the card shall stay open, and the queued send shall stay `queued` with no byte written. |
| EC-P2 | When the owner, seeing the composer on screen, then runs `chaldea ready <t> --launch <l> --dismiss-card <c>`, the card shall show `superseded`, the turn `idle`, and the send shall be written once and end `acked`. |
| EC-P3 | When the owner does this through the PWA's Mark ready dialog, which lists the card, the result shall be as in EC-P2. |
| EC-P4 | If the next send then stays `queued`, one `ready` shall release it. |

### 3.2 Plan layer (FakeCli/FakePty; tests in `crates/daemon/src/supervisor/send/tests/orphan_card.rs` unless named)

| ID | Criterion (EARS) | Test |
|---|---|---|
| EC-1 | If a plain `ready` runs while the current launch has an open card, then it shall answer 409 `card_open`, append no thread event, and write no byte; the turn shall stay `awaiting_approval` and no queued input shall be dispatched. | `plain_ready_refused_with_card_open` |
| EC-2 | When a dismissal whose ids equal the launch's open cards commits, the daemon shall append, in one transaction, one `approval_resolved superseded` per card, one `readiness_observed owner_asserted`, and one `status_changed` `awaiting_approval → idle` (cause `readiness_observed`). | `dismiss_closes_confirmed_cards` |
| EC-3 | When EC-2 commits with an input `queued` and every other gate condition holds, that input shall be written once and never resent; while a condition fails, it shall stay `queued` with zero bytes. | `dismiss_releases_queued_input`, `dismiss_with_paste_off_stays_queued` |
| EC-4 | If the open cards differ from the ids in the write job, then the daemon shall answer `card_open` and append nothing. | `dismiss_stale_set_refused` |
| EC-5 | When a dismissal finds no open card, it shall record as a plain `ready`. | `dismiss_without_open_cards_is_plain_ready` |
| EC-6 | If the ids come without `expected_launch_id`, empty, or repeated, then 400 `bad_args`; if the launch is not current, then `launch_changed` before any card check. | `dismiss_args_refused`, `dismiss_launch_changed_first` |
| EC-7 | When a dismissal is retried with its `command_id`, the recorded result shall be answered and nothing appended. | `dismiss_retry_idempotent` |
| EC-8 | If a card key's unit is unrecorded when a dismissal runs, then the dismissal shall answer `unit_running`; if the dismissal advanced the fence first, then the key shall write zero bytes. | `dismiss_vs_card_key_submitted`, `dismiss_vs_card_key_held_before_dispatch` |
| EC-9 | When a card key names a dismissed card, it shall be refused `card_closed` with zero bytes. | `card_key_after_dismiss` |
| EC-10 | When a `PostToolUse` matching a dismissed card arrives, the card shall stay `superseded`, its `tool_activity` shall be kept, and the turn shall not change. | `post_tool_use_after_dismiss` |
| EC-11 | While only another launch's card is open, `ready` shall neither count nor close it. | `old_launch_card_ignored` |
| EC-12 | When a typed prompt supersedes the card and its turn stops, no `stop_settled` shall follow, and one `ready` shall release the queued input. | `typed_prompt_after_orphan_card_does_not_settle` |
| EC-13 | When a hookless turn end precedes a typed prompt's stopped turn, no `stop_settled` shall follow (SB14). | `typed_prompt_after_unhooked_end_does_not_settle` |
| EC-14 | EC-1, EC-2, and EC-5 shall hold on both Codex rows (FakeDecoder). | `dismiss_codex_rows` |
| EC-15 | Quint `ownerReady` shall refuse open cards unless the set matches, close them and apply readiness atomically, and keep `openCardsAwaitApproval`, `lateResolutionChangesNothing`, `cardKeysOnlyToOpenCards`, and `interruptedOnlyForCodex`. | `crates/core/tests/quint_traces.rs` |
| EC-16 | The CLI shall send `--dismiss-card` ids, pinned, and print the `card_open` message with exit 1. | `crates/cli` ready tests |
| EC-17 | The PWA dialog shall list, send, and invalidate the cards, and show the `card_open` message. | `packages/web` ThreadActions tests |

## 4. Invariants kept

- **Invariant 1:** cards close only on explicit events (hooks, exit, the owner's command). The daemon never reads the screen.
- **Seams:** events stay append-only and of existing kinds; `command_id` stays idempotent; refusals write zero bytes; nothing is resent; the gate's other conditions still apply.
- **Security:** `ready` stays owner-only.

## 5. Risks

- **A wrong confirmation:** with the dialog still up, the queued prompt and Enter can answer it.
- **E7 cost:** each Esc needs a dismissal plus one `ready`; if frequent, revisit E10.
- **A late completion after a wrong dismissal.** Its `PostToolUse` can mark a newer identical card `ran` (D15). The owner then answers through attach.
- **Existing callers** of `ready` with a card open get 409 instead of a 200 that changed nothing.
