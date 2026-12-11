# Esc Orphan Card: Dismissal through `ready`

Claude sends no hook for Esc on its permission dialog (`fixtures/claude/2.1.331/README.md`; 2.1.332 live capture), so the card stays open, the turn `awaiting_approval`, and a plain `ready` is a no-op 200. Here `ready` refuses while a card is open; an explicit dismissal closes confirmed cards. Detail: `esc-orphan-card-impl-notes.md`.

## 1. Decisions

| # | Decision | Reason | Rejected |
|---|---|---|---|
| E1 | A plain `ready` answers 409 `card_open` while the current launch has an open card. | `ready` asserts no dialog is open (send C3). | The no-op 200; always dismissing (pastes into dialogs). |
| E2 | A dismissal names the launch and confirmed cards; its job requires that set to equal the launch's open cards exactly (plain: empty). | A stale confirmation never closes a newer card or asserts readiness into a hook-started turn. | A boolean flag; "no open card" as a plain `ready`. |
| E3 | No new event kind or status cause: `approval_resolved { superseded }` per card, `readiness_observed { owner_asserted }`, one `status_changed` `awaiting_approval → idle` (cause `readiness_observed`); `ReadyArgs` and `ErrorCode` change. | Sync needs no new kinds. | A new cause; `ApprovalsAllResolved`; `Interrupted`. |
| E4 | `card_open` uses the existing `ErrorBody`. | Ids come from sync and `inspect`. | Ids in the body. |
| E5 | A card-only fence word orders a dismissal against card keys: advanced only when a fresh read saw the exact set on the pinned launch, held through commit or rollback; card keys need it quiet before their reads and compare it at their writer recheck. | A key past its store check never writes after the commit; open sends survive. | The launch fence (it cancels sends). |
| E6 | Only the current launch's cards count. | Exit expires old cards. | Thread-wide cards. |
| E7 | SB14 is unchanged: two starts with no end between, so the next `Stop` does not settle. | An Esc'd turn looks like a late `Stop`. | A synthetic end. |
| E8 | C1 D15 is kept: an old call's late completion can mark a newer identical uncorrelated card `ran`; recovery is attach. | Claude's `PermissionRequest` has no correlating id. | Turn-ref matching now. |
| E9 | Every adapter row behaves alike; the transcript's interrupt row stays unused. | `ready` is an explicit readiness assertion by its caller; nothing orders transcript rows against hooks. | Claude only; transcript ends now. |

## 2. Public contract

- **`ready` args:** `{ thread_id, expected_launch_id?, dismiss_approval_ids? }`.
  - `dismiss_approval_ids`: distinct ids, sorted before canonicalization, omitted when not dismissing, bounded only by the command body bound. It requires `expected_launch_id`; otherwise, or empty, or repeated: 400 `bad_args`.
  - The result stays `ReadyResult { launch_id }`.
- **Precedence:**
  - Intent: `bad_args`, then the target codes.
  - The effect may answer `no_live_launch`, `unit_running`, or 504 `launch_busy` first. A dismissal's fresh read answers nothing; it takes the fence only on seeing the exact set.
  - The job: the target codes again, `unit_running`, then `card_open` when the launch's open cards differ from the given set (plain: empty) or a dismissal holds no fence.
- **New code:** 409 `card_open`. A refusal appends no event and writes no byte. Retry with a new command id, after a failed read once reads recover; the same id replays the 409.
- **Receipts:** the runner's rules; one transaction.
- **CLI:** `chaldea ready <thread> [--launch <id>] [--dismiss-card <approval_id>]...`.
  - `--dismiss-card` requires `--launch`; a plain `ready` keeps auto-pinning.
  - On `card_open`, exit 1 with the steps: no dialog and an empty composer in normal edit mode (a queued input may be written at once), `inspect --json` for the launch's cards, then the dismissal, or plain pinned `ready` when none is open.
- **PWA, Mark ready:**
  - The dialog lists the open cards, keeps the empty-composer warning, states the §5 risk and, with cards, that confirming closes them only in Chaldea, and sends the set; submit and Retry require it unchanged (empty for plain); a change closes it, as stated.
  - `card_open` says the cards changed or were unreadable: check, then Mark ready again.
  - On `input_gate_timeout` with the turn `unknown`, the live strip's note says one more Mark ready may be needed (SB14).
- **Recovery** (the rescue skill states it):
  - Recommended: Esc as a card key (`chaldea key <t> escape --approval <c>`, or the PWA key bar): not gate-closing, so the released send can end `acked`.
  - A raw Esc is a human write after the turn start: the released send competes and ends `unconfirmed`, never resent; verify delivery, then `chaldea input resolve <id> --outcome delivered`.
  - With the prior input resolved, a later `queued` send needs one more `ready` (E7).

## 3. Acceptance criteria

### 3.1 Purpose layer (real Claude, macOS, M1 live record)

| ID | Criterion |
|---|---|
| EC-P1 | When the owner presses Esc on a dialog and runs `chaldea ready <t>`, the CLI shall exit 1 with the `card_open` steps. |
| EC-P2 | When the owner runs the pinned dismissal, the card shall show `superseded`, the turn `idle`, and the send be written once: `acked` after a card-key Esc, `unconfirmed` (never resent) after a raw one. |
| EC-P3 | Through the PWA's Mark ready dialog, the result shall be as in EC-P2. |
| EC-P4 | If, with the prior input resolved, a later send stays `queued`, one `ready` shall release it. |

### 3.2 Plan layer (FakeCli/FakePty; `send/tests/orphan_card.rs`)

| ID | Criterion (EARS) | Test |
|---|---|---|
| EC-1 | If a plain `ready` runs while the launch has an open card, then it shall answer `card_open`, writing nothing. | `plain_ready_refused_with_card_open` |
| EC-2 | A matching dismissal shall append, in one commit, one `superseded` per card, one `owner_asserted`, one `status_changed` to `idle`; a refused `COMMIT` changes nothing. | `dismiss_closes_confirmed_cards` |
| EC-3 | When EC-2 commits with the gate otherwise open, a queued input shall be written once, as in EC-P2; `queued` while a pre-open guard fails. | `dismiss_after_card_esc_acked`, `dismiss_after_raw_esc_unconfirmed`, `dismiss_paste_off_then_on` |
| EC-4 | If, at the job, the set differs from the open cards (subset, superset, disjoint, none) or the dismissal holds no fence (the fresh read missed the set or timed out), then it shall answer `card_open`, appending nothing. | `dismiss_set_mismatch_refused`, `dismiss_set_exact_after_read_refused`, `dismiss_read_timeout_refused` |
| EC-5 | If the ids are invalid, then the answer shall be `bad_args`; a stale pin, a stopping launch, or a started unit answers before the job's set check. | `dismiss_args_refused`, `dismiss_stale_pin_at_intent`, `dismiss_read_silent_while_stopping`, `dismiss_unit_started_before_card_open` |
| EC-6 | A replayed request shall follow the receipt rules. | `dismiss_receipts` |
| EC-7 | If a card key is unrecorded, then `unit_running` shall answer before `card_open`; a key whose writer recheck follows the advance, or arriving while held, shall write zero bytes; one past its recheck may still write after the advance, the dismissal answering `unit_running` until it is recorded. | `dismiss_vs_card_key_in_write`, `dismiss_unit_running_before_card_open`, `dismiss_vs_card_key_parked`, `card_key_during_dismissal`, `card_key_while_dismissal_commits` |
| EC-8 | A send open and unsubmitted during a dismissal shall still be written; a plain `ready` shall not move the card fence. | `dismiss_keeps_open_send`, `plain_ready_leaves_card_fence` |
| EC-9 | A dismissal's commit shall wake the sleeping worker, clock stopped. | `dismiss_wakes_worker` |
| EC-10 | If a card key names a dismissed card, then it shall get `card_closed`, zero bytes. | `card_key_after_dismiss` |
| EC-11 | When a `PostToolUse` for a dismissed card arrives, the card shall stay `superseded`, the turn unchanged, its `tool_activity` kept; both intake orders against a newer identical card are pinned (E8). | `post_tool_use_after_dismiss`, `late_completion_vs_new_card`, `claude::post_tool_use_after_dismiss_keeps_activity` |
| EC-12 | `ready` shall ignore another launch's open card: naming it is refused; naming only current cards succeeds. | `old_launch_card_ignored` |
| EC-13 | When the released turn stops after a dismissal, it shall not settle; with the prior input resolved one `ready` releases the next send. | `dismiss_then_sb14_ready`, `dismiss_after_raw_esc_resolved_then_ready` |
| EC-14 | When a `Stop` follows a typed prompt or hookless end, it shall not settle. | `typed_prompt_after_orphan_card_does_not_settle`, `typed_prompt_after_unhooked_end_does_not_settle` |
| EC-15 | EC-1, 2, 4 shall hold on both Codex rows. | `dismiss_codex_rows` |
| EC-16 | When an agent token dismisses a card, including another thread's, the dismissal shall be accepted and write no byte. | `dismiss_by_agent_token` |
| EC-17 | Quint shall model both forms with the pin, running-launch, and unit-recorded checks, asserting refusals and outcomes. | Quint traces, `quint_traces.rs` |
| EC-18 | The CLI shall require `--launch` with `--dismiss-card` and print the steps. | `crates/cli` ready tests |
| EC-19 | The PWA shall list, freeze, recheck on Retry, and invalidate the set, and show the message and SB14 hint. | `ui/dismiss.test.tsx`, `e2e/dismiss.spec.ts` |

## 4. Invariants kept

- **Invariant 1:** cards close only on hooks, exit, or an owner or agent command.
- **Seams:** append-only events, idempotent `command_id`, zero-byte refusals, no resend.
- **Security:** a dismissal writes no byte; `key` and the attach WebSocket stay owner-only.

## 5. Risks

- **A wrong confirmation:** with the dialog still up, the queued prompt and Enter can answer it.
- **Recovery cost:** if frequent, revisit E9's transcript choice.
- **Existing callers** with an open card get 409.
