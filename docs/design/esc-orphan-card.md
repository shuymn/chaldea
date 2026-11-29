# Esc Orphan Card: Owner Dismissal through `ready`

Claude sends no hook for Esc on its permission dialog (`fixtures/claude/2.1.331/README.md` `permission-denied`; 2.1.332 live capture, seq 46–52). The card stays open, the turn stays `awaiting_approval`, and a plain `ready` answers 200 and changes nothing. Here `ready` refuses while a card is open, and an explicit dismissal closes confirmed cards. Implementation and test detail: `esc-orphan-card-impl-notes.md`.

## 1. Decisions

| # | Decision | Reason | Rejected |
|---|---|---|---|
| E1 | A plain `ready` answers 409 `card_open` while the current launch has an open card. | `ready` asserts no dialog is open (send C3). | The silent 200; always dismissing (a reflexive `ready` pastes into a live dialog). |
| E2 | A dismissal names the launch and the confirmed cards; its job requires that set to equal the launch's open cards exactly, the empty set included. | A stale confirmation never closes a newer card nor asserts readiness into a turn a hook started. | A boolean flag; "no open card" as a plain `ready`. |
| E3 | No new event kind or status cause: `approval_resolved { superseded }` per card, `readiness_observed { owner_asserted }`, one `status_changed` `awaiting_approval → idle` (cause `readiness_observed`) through an internal reducer input. `ReadyArgs` and `ErrorCode` change. | Sync needs no new kinds. | A new `StatusCause`; `unknown` in between; `ApprovalsAllResolved`; `Interrupted`. |
| E4 | `card_open` uses the existing `ErrorBody`. | Ids come from sync and `inspect`. | Ids in the body. |
| E5 | A dismissal is ordered against card keys only: it bumps a per-launch card epoch that a card key's writer recheck compares, and answers `unit_running` while a human unit is unrecorded. It never touches the launch fence. Attach units keep their own fence and write-basis rule. | A key that passed its store check never writes after the commit; a dismissal, even refused, never cancels an open send. | The shared fence (it cancels sends and skips worker passes). |
| E6 | Only the current launch's cards count. | Exit expires old cards. | Thread-wide cards. |
| E7 | SB14 is unchanged: after a dismissal the next `Stop` does not settle. | An Esc'd turn looks like a late `Stop`. | A synthetic end. |
| E8 | C1 D15 is kept with its exposure recorded: an old call's late completion can mark a newer identical uncorrelated card `ran`, even after a correct confirmation. Recovery is attach. | Correlation needs an id Claude's `PermissionRequest` lacks. | Turn-ref matching now. |
| E9 | Every adapter row behaves alike; the transcript's interrupt row stays unused. | `ready` is an owner assertion; nothing orders transcript rows against hooks. | Claude only; transcript ends now. |

## 2. Public contract

- **`ready` args:** `{ thread_id, expected_launch_id?, dismiss_approval_ids? }`.
  - `dismiss_approval_ids`: distinct ids, sorted before canonicalization, omitted when not dismissing, bounded only by the command body bound. It requires `expected_launch_id`; otherwise, or empty, or repeated: 400 `bad_args`.
  - The result stays `ReadyResult { launch_id }`.
- **Precedence:**
  - Intent: `bad_args`, then the target codes (`thread_closed`, `no_live_launch`, `launch_changed`, `not_bound`).
  - The effect may answer `no_live_launch`, `unit_running`, or 504 `launch_busy` first, writing nothing.
  - The job: the target codes again, `unit_running`, then `card_open` when the launch's open cards differ from the given set (empty when none is given).
- **New code:** 409 `card_open`. A refusal appends no thread event and writes no byte.
- **Receipts:** the runner's rules (`completed` replay, `in_progress`, `conflict`, `unknown_after_crash`); one transaction.
- **CLI:** `chaldea ready <thread> [--launch <id>] [--dismiss-card <approval_id>]...`.
  - `--dismiss-card` requires an explicit `--launch` (as `stop --assume-dead --launch`); a plain `ready` keeps auto-pinning.
  - On `card_open`, exit 1 with: check the terminal, list cards with `chaldea inspect <thread>`, then, once no dialog shows, `chaldea ready <thread> --launch <l> --dismiss-card <c1> --dismiss-card <c2>`.
- **PWA, Mark ready:**
  - The dialog lists the launch's open cards, keeps the empty-composer warning, says confirming closes them and queued prompts may be written at once, and sends the set.
  - Submission and Retry require the open cards to equal the frozen set (empty for plain); a change closes only this dialog.
  - `card_open` reads "the open permission cards changed".
  - On `input_gate_timeout` with the turn `unknown`, the banner says one more Mark ready may be needed (SB14).
- **Recovery after a raw Esc:**
  - The Esc is a human write after the turn start, so the first send after the dismissal competes and ends `unconfirmed` (send §2.5, PR10b-CL-10), never resent.
  - The owner verifies delivery, runs `chaldea input resolve <id> --delivered`, and, if a later send stays `queued`, one more `ready`. The rescue skill states this and hands back while a dialog shows.

## 3. Acceptance criteria

### 3.1 Purpose layer (real Claude, macOS, M1 live record)

| ID | Criterion |
|---|---|
| EC-P1 | When the owner presses Esc on a permission dialog and runs `chaldea ready <t>`, the CLI shall exit 1 with the `card_open` steps, writing nothing. |
| EC-P2 | When the owner, seeing the composer, runs `chaldea ready <t> --launch <l> --dismiss-card <c>`, the card shall show `superseded`, the turn `idle`, and the send shall be written once and end `unconfirmed`, never resent; `input resolve --delivered` makes it `acked`. |
| EC-P3 | Through the PWA's Mark ready dialog, the result shall be as in EC-P2. |
| EC-P4 | If a later send stays `queued`, one `ready` shall release it. |

### 3.2 Plan layer (FakeCli/FakePty; daemon tests in `send/tests/orphan_card.rs`)

| ID | Criterion (EARS) | Test |
|---|---|---|
| EC-1 | If a plain `ready` runs while the launch has an open card, then it shall answer `card_open` with no event or byte, the turn staying `awaiting_approval`. | `plain_ready_refused_with_card_open` |
| EC-2 | When a matching dismissal commits, one transaction shall append one `superseded` per card, one `owner_asserted`, one `status_changed` to `idle`. | `dismiss_closes_confirmed_cards` |
| EC-3 | When EC-2 commits with the gate's other conditions met, a queued input shall be written once: `unconfirmed` after a raw Esc, `acked` without a competing write; `queued` while a pre-open guard fails. | `dismiss_after_raw_esc_unconfirmed`, `dismiss_releases_acked`, `dismiss_paste_off_then_on` |
| EC-4 | If the set differs from the open cards in the job (subset, superset, disjoint, none open), then it shall answer `card_open`, appending nothing. | `dismiss_set_mismatch_refused` |
| EC-5 | If the ids are invalid, then the answer shall be `bad_args`; if the launch was replaced, `launch_changed`, before any card check. | `dismiss_args_refused`, `dismiss_launch_changed_first` |
| EC-6 | When a request is replayed, the receipt rules shall hold. | `dismiss_receipts` |
| EC-7 | If a card key is unrecorded at the job, then the answer shall be `unit_running`; if the bump comes first, the key shall write zero bytes. | `dismiss_vs_card_key_parked`, `dismiss_vs_card_key_in_write` |
| EC-8 | When a dismissal runs while a send is open and unsubmitted, that send shall still be written. | `dismiss_keeps_open_send` |
| EC-9 | When a dismissal commits, the worker shall dispatch with the clock stopped. | `dismiss_wakes_worker` |
| EC-10 | If a card key names a dismissed card, then it shall get `card_closed`, zero bytes. | `card_key_after_dismiss` |
| EC-11 | When a `PostToolUse` for a dismissed card arrives, the card shall stay `superseded` and the turn unchanged; both intake orders against a newer identical card are pinned (E8). | `post_tool_use_after_dismiss`, `late_completion_vs_new_card` |
| EC-12 | While another launch's card is open, `ready` and a dismissal naming it shall ignore it. | `old_launch_card_ignored` |
| EC-13 | When the released turn stops after a dismissal, no settle shall follow, and one `ready` shall release the next send. | `dismiss_then_sb14_ready` |
| EC-14 | When a `Stop` follows a typed prompt or a hookless turn end, it shall not settle (SB14). | `typed_prompt_after_orphan_card_does_not_settle`, `typed_prompt_after_unhooked_end_does_not_settle` |
| EC-15 | EC-1, EC-2, EC-4 shall hold on both Codex rows. | `dismiss_codex_rows` |
| EC-16 | If an agent token dismisses, then it shall be refused, no event or byte. | real-router authorization case |
| EC-17 | Quint shall model the dismissal input, asserting refusal, outcomes, pins, atomicity. | Quint tests, `quint_traces.rs` |
| EC-18 | The CLI shall require `--launch` with `--dismiss-card` and print the steps. | `crates/cli` ready tests |
| EC-19 | The PWA shall list, freeze, recheck on Retry, and invalidate the set, and show the message and SB14 hint. | `packages/web` tests |

## 4. Invariants kept

- **Invariant 1:** cards close only on hooks, exit, or the owner's command.
- **Seams:** append-only events, idempotent `command_id`, zero-byte refusals, no resend; attribution and the gate unchanged.
- **Security:** `ready` stays owner-only.

## 5. Risks

- **A wrong confirmation:** while the dialog is still up, the queued prompt and Enter can answer it.
- **Recovery cost:** a dismissal, a resolve, maybe one `ready` per Esc; if frequent, revisit E9's transcript choice.
- **E8:** a late completion can close a newer identical card; answer through attach.
- **Existing callers** with a card open get 409, not a no-op 200.
