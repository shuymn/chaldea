# Esc Orphan Card: Implementation Notes

Companion to `esc-orphan-card.md`: where the code goes, the ordering argument, and the test detail.

## Core (`crates/core`)

- **`command.rs` `ReadyArgs`:**
  - Add `dismiss_approval_ids: Option<Vec<ApprovalId>>` with `#[serde(default, skip_serializing_if = "Option::is_none")]` and `#[ts(optional)]`.
  - `prepare` refuses with `bad_args` when `expected_launch_id` is missing, the array is empty, or an id repeats. It then sorts the ids before the normalized (canonical) form is taken.
  - No count cap: the command body bound applies.
  - Regenerate the TS and JSON-schema contracts.
- **`http.rs` `ErrorCode::CardOpen`:**
  - 409 `card_open`, classified in the HTTP handler table.
  - Update every exhaustive match, mvp §2.5's code list, and `http-surface.md`.
  - Keep the check that `ReadyResult` has no top-level `code`.
- **`state.rs`:**
  - Add an internal `StateInput::OwnerDismissedReady`. It needs a live launch and sets the turn to `idle` from any state. Its `cause()` is `StatusCause::ReadinessObserved`, so it adds no wire cause.
  - Plain `ReadinessObserved` keeps today's rule.
  - Proptests:
    - The new input always ends `idle`.
    - It emits one `status_changed` from a non-`idle` turn and zero from `idle`.
    - `TurnStopped` alone still never sets `idle`.

## Daemon (`crates/daemon/src/supervisor/send`)

- **Card fence (E5):** `SendLaunch.card_fence: Arc<AtomicU64>` (cloned into the card key's recheck), driven by the existing `fence_advance`, `fence_release`, and `fence_quiet` helpers. It is never the launch fence, and a plain `ready` never touches it.
  - **Card keys:**
    - Before its store reads, a card key loads the word (`Acquire`) and answers `key_not_written` unless it is quiet. A raw key never loads it.
    - Its `Guard.recheck` closure compares a `SeqCst` load with that word. A mismatch is `Err("card_dismissed")`, a zero-byte refusal that answers `key_not_written`.
    - Raw keys, sends, and attach never read the word.
  - **Dismissal:**
    1. A bounded read decides only whether to hold the word: the thread is open, the pinned launch is current, and its open cards are exactly the named set. It never answers a refusal.
    2. When it saw the exact set, advance the word (`SeqCst`); a drop guard releases it after `record()` returns, so the advance is held through commit or rollback. On a mismatch, or a read that fails or cannot complete in time, skip the advance: an unchanged exact set then ends `card_open` too, and the owner retries with a fresh command id once reads recover (the same id replays the stored 409).
    3. Sample the basis and submit the job. The job answers in the published order (target codes, `unit_running`, `card_open`), reading `human_flag` (`SeqCst`) after its target checks. Without the advance it only refuses: a set that matches only at the job answers `card_open`, so every committed dismissal held the word.
  - **Why this is enough:**
    - `human_up` (`SeqCst`) precedes `submit`, which precedes the recheck load.
    - If the recheck saw the pre-advance word, it came before the advance. The job reads `human_flag` after the advance, so it sees the unit and answers `unit_running`; or the unit was already recorded, and the key is ordered first.
    - If the recheck sees the advanced word, or the key arrives while the advance is held, the key writes nothing.
    - Release does not restore the old word (the high count moved), so a key that read before the advance stays refused.
- **No launch fence:**
  - The dismissal never calls `fence_advance` on `sl.fence`, so a send that is open and not yet submitted keeps its guard word (EC-8).
  - The worker never reads `card_fence`, so holding it skips no pass.
  - The commit wakes the worker through the commit driver, as a plain `ready` does.
- **`ready_op` and the job:**
  1. The effect keeps plain `ready`'s fast paths (`no_live_launch`, `unit_running`, `launch_busy`), where they were before the dismissal; the dismissal adds no refusal to the effect.
  2. With ids, the dismissal steps above. The job then:
     - Runs `ready_checks(Some(launch))`, then answers `unit_running` on `running_flag`, and also on `human_flag > 0` when dismissing (the published order: target codes, `unit_running`, `card_open`).
     - Takes `open = open_approvals(thread)` filtered to `launch_id == launch`.
     - Refuses with `card_open` when `open` ≠ `ids.unwrap_or_default()`, compared as sets, or when dismissing without the held word.
  3. With ids: append `approval_resolved { superseded }` per id in sorted order with keys `command_key(cid, 1 + i)`. Then append readiness through `readiness_in` with `OwnerDismissedReady`: add a reducer-input parameter, or a sibling `dismissal_in`.
  4. The card cache keeps the dismissed ids: whether a card is open is the store's. A dismissed card's entry lives until an admitted key's store read finds the card closed (it drops the entry) or the launch's send state is dropped at teardown; a fresh key is refused `card_closed` at intent and never reaches it. So an entry left, or reinserted by a `PermissionRequest` observer that runs after the dismissal, changes no reply and permits no write.
- **Test points:**
  - `SendHooks.ready_before_read`, in a dismissal's effect before its fresh read, for the precedence tests.
  - `SendHooks.ready_before_job`, in the effect after the advance decision and before the job is submitted, for EC-4 and `card_key_during_dismissal`. A parked write job would hold the single writer, so the pause is not inside the job.
  - `SendHooks.key_after_reads`, after `key_op`'s step 2 and before `human_up`, for EC-7's parked order.
  - `SendHooks.key_before_card_fence`, before a card key loads the word, for `card_key_while_dismissal_commits`.

## Daemon tests (`tests/orphan_card.rs`)

| Test | Fixture and assertions |
|---|---|
| `plain_ready_refused_with_card_open` | Replaces `orphan_card_blocks_ready`. Asserts the exact 409 body, an unchanged thread head and PTY bytes, the card still open, and the input still queued after passes. |
| `dismiss_closes_confirmed_cards` | Two cards. Asserts exact event order and counts, and one commit naming the thread. A `BusyBeforeCommit` armed at `ready_before_job` refuses the job's `COMMIT`; at `record()`'s backoff (`Pause::RecordBackoff`) the thread head, both cards, the turn, and the readiness are unchanged; the retry appends each event once. |
| `dismiss_after_raw_esc_unconfirmed` | Raw Esc, then dismissal. One write, `unconfirmed` after the matching hook, no resend. |
| `dismiss_after_card_esc_acked` | `chaldea key escape --approval <c>` is written (origin `card_key`, leaving `last_human_write_seq` unchanged), then the dismissal: the released send ends `acked`, and the bytes after the dismissal are exactly its one paste and Enter. |
| `dismiss_paste_off_then_on` | `queued` while DECSET 2004 is off; turning it on releases the same input. |
| `dismiss_set_mismatch_refused` | At `ready_before_job`: a new card, the last card resolved by `PostToolUse`, or one of two named cards resolved (a superset at the job). At the effect: a superset, a disjoint set, and none open. |
| `dismiss_args_refused`, `dismiss_stale_pin_at_intent` | Missing launch, empty array, repeated id. A stale `expected_launch_id` answers `launch_changed` at intent, not `card_open`. The fast-path `no_live_launch` race (the entry removed after intent) is not a precedence claim. |
| `dismiss_receipts` | A completed success and a recorded `card_open` replayed after state changes; the refused set names a card (its hook prepared first) that opens before the replay, so the set matches and the replay still answers `card_open`. The same id with different args (`conflict`). The same id while pending (`in_progress`). |
| `dismiss_vs_card_key_parked` | A valid key (control: it writes without a dismissal) parked at `key_after_reads`. The dismissal commits, the key is released, zero bytes. |
| `card_key_during_dismissal` | The dismissal parked at `ready_before_job`. A card key admitted then answers `key_not_written`, zero bytes. Release; the dismissal commits. |
| `dismiss_vs_card_key_in_write` | A key unit held in the OS write or before its record. The dismissal answers `unit_running`. Do not park at the writer's dispatch probe: it holds the queue lock the basis sample needs. |
| `dismiss_unit_running_before_card_open` | The same held key unit and a set with a stale id: `unit_running`, not `card_open`; after the record, `card_open` (the control). |
| `dismiss_read_silent_while_stopping` | A stale set; at `ready_before_read`, a stop commits `StopRequested` and is held at `Pause::StopWritten`. The fresh read runs while it is held and answers nothing (the effect reaches `ready_before_job`); the reply is `no_live_launch`. That code can come from the basis sample once the stop goes on (the session gone), so the test claims only the silent read, not the job's target order; the job's unit-before-set order is `dismiss_unit_started_before_card_open`. |
| `dismiss_read_timeout_refused` | The exact set; at `ready_before_read` every reader is held and the clock runs past `READ_WAIT`: no advance, so the job answers `card_open`, no event, no byte. The same command id replays the 409; a fresh id after the readers return dismisses the card. |
| `dismiss_unit_started_before_card_open` | A stale set; at `ready_before_read`, an input unit starts and is held at `hooks.completion` (`running_flag` set after the effect's first check): `unit_running`. |
| `dismiss_set_exact_after_read_refused` | Cards A and B named while only A is open: no advance; B opens at `ready_before_job`, so the set matches at the job, which still answers `card_open` and appends nothing. |
| `card_key_while_dismissal_commits` | The dismissal at `ready_before_job`; a card key admitted and parked at `key_before_card_fence`; the dismissal resumes and its job (past the human check) waits at the store's `before_commit`; the key is released and ends (its receipt's completion attempt) or its writer reaches a parked `Dispatching`; the commit, then dispatch, is released. Zero bytes and `key_not_written`; also with that `COMMIT` refused once (`BusyBeforeCommit`) and retried. Moving the hold's drop to right after `ready_before_job` makes the key write. |
| `plain_ready_leaves_card_fence` | The word is unchanged at `ready_before_job` and after a plain `ready`. |
| `dismiss_keeps_open_send` | On an idle launch, a send parked at `before_submit`. A dismissal with stale ids is refused; the send is still written. |
| `dismiss_wakes_worker` | Stopped clock. The pass that sees the queued input is held in its open job (`hooks.open_job`, refused by the gate); `slept` is sampled there, the pass released, and the test waits for the increment. It asks for no pass, so the dismissal's commit is the only wake, and the queued input is dispatched with no tick. |
| `card_key_after_dismiss` | A fresh `command_id` after the commit gets `card_closed`, zero bytes. |
| `post_tool_use_after_dismiss` | A matching completion. Positive control: the same completion without a dismissal resolves `ran`. Here the card stays `superseded` and the turn is unchanged. FakeDecoder emits no `tool_activity`; `claude::post_tool_use_after_dismiss_keeps_activity` (ClaudeDecoder, the captured `permission-approved` hooks) checks it is kept. |
| `late_completion_vs_new_card` | Two orders. Taken in before the newer card and committed after it: the ordinal guard ignores it. Taken in after the newer card: it marks the newer card `ran` (E8's pinned limit). |
| `old_launch_card_ignored` | Seed an open row on the previous launch through the test store. Cases: old card only, and current plus old. Plain `ready`; a dismissal naming the old card (refused); a dismissal naming only the current card (succeeds, the old card stays open). |
| `dismiss_then_sb14_ready` | After a card-key Esc and the dismissal, the released turn's `UserPromptSubmit` and `Stop`, then `SETTLE`: no settle, the next send stays `queued`. With the ordinary guards met, one `ready` releases it. Control: a hooked turn settles. |
| `dismiss_after_raw_esc_resolved_then_ready` | The raw leg: raw Esc, dismissal, the released send `unconfirmed`, `input_resolve` delivered, its `Stop` does not settle, and one pinned `ready` releases the next send; the first is never resent. |
| `typed_prompt_after_orphan_card_does_not_settle` | Kept, minus the plain `ready` before the typed prompt (now 409). |
| `typed_prompt_after_unhooked_end_does_not_settle` | Kept as the SB14 limit test, with its settle control. |
| `dismiss_codex_rows` | `SRig::on(HostOs::Macos / Windows)` with `Agent::Codex` and FakeDecoder. The cards are proven open first. The real-unbound `not_bound` path is kept. |

- **Authorization:** `dismiss_refused_for_agent_token`. Through the router, a dismissal with valid args and an open card sent with an agent token is refused with 403. No thread event, no PTY write.

## Quint (`specs/thread_input.qnt`, `thread_input_traces.qnt`)

- Mirror `OwnerDismissedReady` in `StateInput`, `reduce`, and `causeOf` (cause `ReadinessObserved`). `applyReady` must not be reused for a dismissal: it feeds `ReadinessObserved`, which keeps `AwaitingApproval`.
- `ownerReady(pin)` (0: unpinned) keeps the `ReadinessObserved` path. `ownerChecks` holds the Rust job's checks: the pin is the current launch, which is `Running` (not `Stopping`) and bound, and no unit of it may still write or has an unrecorded writer result (`unitUnrecordedIn`: `running_flag` holds until the completion job). It also refuses with open cards of the current launch. A refusal is a step that writes nothing.
- `ownerDismiss(pin, dismiss)` is a separate action:
  - It needs a pin, `ownerChecks`, and a non-empty set equal to the current launch's open cards.
  - In one `commit` it runs `closeCards(…, CardSuperseded)`, then the dismissal input and readiness.
- Traces: `trace_dismiss_orphan_card` (plain refusal, stale set, dismissal, dispatch, `acked`), `trace_dismiss_after_raw_esc` (`unconfirmed`, a card key after the dismissal, a late resolution), `trace_dismiss_refusals` (an unrecorded unit, a stale pin for both forms, a stopping launch), and its card-free plain controls `trace_owner_ready_refusals` (a stale pin refused, the current pin taken, a stopping launch refused). `trace_stall_keeps_gate_blocked` records the stalled unit's completion before its `ready`. Regenerate `specs/traces/*.itf.json` and replay them in `crates/core/tests/quint_traces.rs`. Rust replay checks only reducer calls, states, and the gate, so a refusal's check there is that nothing changed; card checks need the Quint-side expectations.
- The pending-key race stays in daemon tests: Quint makes a card key atomic.

## CLI (`crates/cli`)

- `ready`: a repeatable `--dismiss-card` with clap's `requires = "launch"`. When it is given without `--launch`, the parser refuses it (usage exit 2) and nothing is sent. Test: `agent_cmd::tests::ready_dismisses_cards`.
- On `card_open`: exit 1. The message (tested as a whole) says a queued input can be written at once, so go on only with no dialog and an empty composer in normal edit mode; lists the cards with `chaldea inspect <thread> --json`, keeping those whose `launch_id` is the launch (the default `inspect` lists cards thread-wide); and shows the repeated `--dismiss-card` form and, when none is open, the pinned plain form.

## PWA (`packages/web`)

- **`commands/controls.ts`:** `readyCards(s, t, launch)` is the launch's open cards, sorted (another launch's never count); `canReady(s, t, launch, cards)` needs `readyLaunch(s, t) === launch` and those cards equal to `cards` (`[]` for a plain `ready`). `targetGate`'s `case "ready"` reads `dismiss_approval_ids` from the frozen body and applies `canReady`, so a Retry with a changed set is refused (as `case "key"` applies `canKey`). `refusal` names a refused Mark ready's cause as the launch not available or its open cards changed.
- **`ui/ops.ts` `ready(thread, launch, cards)`:** sends `dismiss_approval_ids` only when `cards` is non-empty; `allowed` is `canReady`, so a set that changed after the dialog rendered sends nothing.
- **`ui/ThreadActions.tsx` `useLaunchConfirm`:**
  - The ready pin holds the launch and its `readyCards` when the dialog opens; the dialog closes when `canReady` stops holding (a card opened or closed, the launch changed, or the copy fell behind). Stop's pin is unchanged. Closing posts no status line: a background command's outcome keeps that slot, and the banner row that owns a dialog can unmount with it. The dialog says instead that a change of the open cards or the launch, if the page sees it before the confirmation, closes it and sends nothing; one it sees later is refused at dispatch or by the daemon (`card_open`).
  - The text keeps the empty-composer warning and adds that queued prompts may be written at once. In both forms (the CLI can show a permission dialog with no card in Chaldea) it says a queued prompt and its Enter can answer a permission dialog still up, and to Cancel, dismiss it in the terminal, and check the composer is empty; with cards it first says confirming closes them only in Chaldea. The list (`aria-label="Open cards"`, tool and preview) has bullets and list semantics, scrolls inside `max-h-48` and is focusable, so the actions stay reachable at 390 px.
  - `ConfirmDialog` opens with focus on its title (`tabIndex={-1}`), so a long body is read from the top.
- **`ui/preview.ts`:** `visible` writes C0/C1 controls and bidi formatting controls as `\uXXXX` escapes (the source holds only ASCII escapes); the banner and the dialog apply it to the tool name. `cardPreview` cuts the `tool_input` preview at 200 code points (never a split surrogate pair), then applies `visible`.
  - The banner's Mark ready uses the same hook, so both entry points pin the cards.
- **`commands/messages.ts` `CODES.card_open`:** "the open permission cards changed, or could not be read in time; nothing was closed. Check the terminal and the listed cards, then Mark ready again". Mark ready again is a new command id; a settled 409 offers no Retry, which would replay it. A plain `ready` sent while the page did not yet hold a card shows the same text.
- **`ui/AttentionBanner.tsx`:** on `input_gate_timeout` with the turn `unknown`, a generic hint (`data-ready-hint`) that one more Mark ready may be needed (SB14). It needs no record of a dismissal and survives a snapshot fallback.
- **Tests:** `src/ui/dismiss.test.tsx` (the set and the gate, both Mark ready entry points, cards added and removed, a launch change, on the banner too; the closing sentence and the terminal warning in both forms; an escaped tool name; a plain ready's dialog closing on a card while Stop's stays; `ops.ready` refusing a stale set; a stale Retry; `card_open` settled with no Retry and its text; the banner hint; title focus; the preview); `e2e/dismiss.spec.ts` `dismiss_confirm` (Ctrl-C first dismisses FakeCli's dialog with no hook) and `dismiss_cancel` on FakeCli's `permission-hold` card.

## Docs

- mvp §2.2 (the `turn_state` row) and §2.5 (`ready` args and codes).
- send §2.4 C3.
- C1 §3 risks: replace "A denied card stays open until the boundary".
- `skills/chaldea-rescue/SKILL.md`: the pinned dismissal, verifying and resolving the `unconfirmed` send, the second `ready`, and the hand-back while a dialog shows.
- `formal-specs.md`.
