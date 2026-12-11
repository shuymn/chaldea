# Esc Orphan Card: Implementation Notes

Companion to `esc-orphan-card.md`: where the code goes, the ordering argument, and the fixture detail its acceptance table (§3) does not carry.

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
    2. When it saw the exact set, advance the word (`SeqCst`); a drop guard releases it after `record()` returns, so the advance is held through commit or rollback. On a mismatch, or a read that fails or cannot complete in time, skip the advance: the job then answers `card_open` when it reaches its card check, even for an unchanged exact set, and the owner retries with a fresh command id once reads recover (the same id replays the stored 409).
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

## Daemon tests (`send/tests/orphan_card.rs`)

Each criterion's test is named in the design's acceptance table. The fixtures that carry an argument:

- **Rollback:** `dismiss_closes_confirmed_cards` arms a `BusyBeforeCommit` at `ready_before_job` that refuses the job's `COMMIT`; at `record()`'s backoff (`Pause::RecordBackoff`) the thread head, both cards, the turn, and the readiness are unchanged, and the retry appends each event once.
- **A key during the commit:** `card_key_while_dismissal_commits` parks the dismissal at `ready_before_job` and a card key, admitted then, at `key_before_card_fence`; the dismissal resumes and its job (past the human check) waits at the store's `before_commit`; the key is released and ends (its receipt's completion attempt) or its writer reaches a parked `Dispatching`; the commit, then dispatch, is released. Zero bytes and `key_not_written`, also with that `COMMIT` refused once and retried. Moving the hold's drop to right after `ready_before_job` makes the key write. (`dismiss_vs_card_key_in_write` holds its key unit in the OS write or before its record, not at the writer's dispatch probe, which holds the queue lock the basis sample needs.)
- **The silent pre-read:** `dismiss_read_silent_while_stopping` names a stale set; at `ready_before_read` a stop commits `StopRequested` and is held at `Pause::StopWritten`. The fresh read runs while it is held and answers nothing (the effect reaches `ready_before_job`); the reply is `no_live_launch`. That code can come from the basis sample once the stop goes on (the session gone), so the test claims only the silent read, not the job's target order; the job's unit-before-set order is `dismiss_unit_started_before_card_open`.
- **The sole wakeup:** `dismiss_wakes_worker` runs with the clock stopped. The pass that sees the queued input is held in its open job (`hooks.open_job`, refused by the gate); `slept` is sampled there, the pass released, and the test waits for the increment. It asks for no pass, so the dismissal's commit is the only wake, and the queued input is dispatched with no tick.

## Quint (`specs/thread_input.qnt`, `thread_input_traces.qnt`)

- Mirror `OwnerDismissedReady` in `StateInput`, `reduce`, and `causeOf` (cause `ReadinessObserved`). `applyReady` takes the reducer input: `ReadinessObserved` keeps `AwaitingApproval`, so a dismissal passes `OwnerDismissedReady`.
- `ownerReady(pin)` (0: unpinned) keeps the `ReadinessObserved` path. `ownerChecks` holds the Rust job's checks: the pin is the current launch, which is `Running` (not `Stopping`) and bound, and no unit of it may still write or has an unrecorded writer result (`unitUnrecordedIn`: `running_flag` holds until the completion job). It also refuses with open cards of the current launch. A refusal is a step that writes nothing.
- `ownerDismiss(pin, dismiss)` is a separate action:
  - It needs a pin, `ownerChecks`, and a non-empty set equal to the current launch's open cards.
  - In one `commit` it runs `closeCards(…, CardSuperseded)`, then `applyReady` with `OwnerDismissedReady`.
- Traces: `trace_dismiss_orphan_card` (plain refusal, stale set, dismissal, dispatch, `acked`), `trace_dismiss_after_raw_esc` (`unconfirmed`, a card key after the dismissal, a late resolution), `trace_dismiss_refusals` (an unrecorded unit, a stale pin for both forms, a stopping launch), and its card-free plain controls `trace_owner_ready_refusals` (a stale pin refused, the current pin taken, a stopping launch refused). `trace_stall_keeps_gate_blocked` records the stalled unit's completion before its `ready`. Regenerate `specs/traces/*.itf.json` and replay them in `crates/core/tests/quint_traces.rs`. Rust replay checks only reducer calls, states, and the gate, so a refusal's check there is that nothing changed; card checks need the Quint-side expectations.
- The pending-key race stays in daemon tests: Quint makes a card key atomic.

## CLI (`crates/cli`)

- `ready`: a repeatable `--dismiss-card` with clap's `requires = "launch"`. When it is given without `--launch`, the parser refuses it (usage exit 2) and nothing is sent. Test: `agent_cmd::tests::ready_dismisses_cards`.
- On `card_open`: exit 1. The message (tested as a whole) says a queued input can be written at once, so go on only with no dialog and an empty composer in normal edit mode; lists the cards with `chaldea inspect <thread> --json`, keeping those whose `launch_id` is the launch (the default `inspect` lists cards thread-wide); and shows the repeated `--dismiss-card` form and, when none is open, the pinned plain form.

## PWA (`packages/web`)

- **`commands/controls.ts`:** `readyCards(s, t, launch)` is the launch's open cards, sorted; `canReady(s, t, launch, cards)` needs that launch and exactly `cards` (`[]` for a plain `ready`). `ops.ready` gates on it, and `targetGate`'s `case "ready"` applies it to the frozen body, so neither a click after the set changed nor a Retry once the launch or set no longer matches its frozen body sends; a Retry whose launch and set still match sends. `refusal` names a refused Mark ready's cause as the launch not available or its open cards changed.
- **`ui/ThreadActions.tsx` `useLaunchConfirm`** (both Mark ready entry points): the pin holds the launch and its `readyCards`; the dialog closes when `canReady` stops holding, and says so in advance: a change the page sees before the confirmation closes it and sends nothing; one it sees later is refused at dispatch or by the daemon (`card_open`, or `launch_changed` for a stale pin).
  - The terminal warning shows in both forms, since the CLI can show a permission dialog with no card in Chaldea; with cards it first says confirming closes them only in Chaldea.
  - The list scrolls inside `max-h-48` and is focusable, and `ConfirmDialog` opens with focus on its title (`tabIndex={-1}`): with long cards at 390 px the warning is read from the top and the actions stay reachable.
- **`ui/preview.ts`:** `visible` writes C0/C1 and bidi formatting controls as `\uXXXX` escapes, so a tool name or `tool_input` cannot reorder or hide what the owner confirms (the source holds only ASCII escapes); `cardPreview` cuts at 200 code points, never inside a surrogate pair. The live strip, the list rows, and the dialog share both.
- **`commands/messages.ts` `CODES.card_open`:** the cards changed or could not be read in time, nothing was closed, check, then Mark ready again: a new command id, since a settled 409 offers no Retry, which would replay it.
- **`ui/LiveStrip.tsx`:** on `input_gate_timeout` with the turn `unknown`, a generic hint (`data-ready-hint`) that one more Mark ready may be needed (SB14); it needs no record of a dismissal.
- **Fixtures:** `src/ui/commandFixture.ts` drives the real command reducer for `dismiss.test.tsx` and `retry.test.tsx`; `e2e/dismiss.spec.ts` dismisses FakeCli's dialog with Ctrl-C (no hook) before confirming, the recovery the dialog asks for.

## Docs

- mvp §2.2 (the `turn_state` row) and §2.5 (`ready` args and codes).
- send §2.4 C3.
- C1 §3 risks: replace "A denied card stays open until the boundary".
- `skills/chaldea-rescue/SKILL.md`: the pinned dismissal, verifying and resolving the `unconfirmed` send, the second `ready`, and the hand-back while a dialog shows.
- `formal-specs.md`.
