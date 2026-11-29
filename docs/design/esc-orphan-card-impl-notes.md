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

- **Card epoch (E5):**
  - Add `SendLaunch.card_epoch: AtomicU64`.
  - In `key_op`, for a card key only: load the epoch before its store reads (step 2). Then add it to the `Guard.recheck` closure next to the `app_cursor` check. The writer runs the closure at its first permission and answers `Err("card_dismissed")`, a zero-byte refusal that maps to `key_not_written`.
  - The dismissal job's first statement is `card_epoch.fetch_add(1, SeqCst)`. The job then reads `human_flag`.
  - Why this is enough:
    - `human_up` (`SeqCst`) precedes `submit`, which precedes the writer's recheck load.
    - If the recheck saw the old epoch, the bump came later, so the job sees `human_flag > 0` and answers `unit_running`.
    - If the unit was already recorded, its `human_write` committed earlier on the same writer, so the key is ordered before the dismissal.
    - Otherwise the recheck sees the bump and the key writes nothing.
  - A refused dismissal still bumps the epoch. That affects only card keys in flight, which answer `key_not_written`. Sends and attach never read the epoch.
- **No fence:**
  - The dismissal never calls `fence_advance`, so a send that is open and not yet submitted keeps its guard word (EC-8).
  - Its commit wakes the worker through the commit driver (`driver.rs` `driver`), as a plain `ready` does.
  - Rule for any later change: a hold that makes the worker skip a pass must call `sl.wake.notify_one()` on release, as `SupervisorProbe::finished` does.
- **`ready_op` and the job:**
  1. The effect keeps its fast path (`no_live_launch`, `unit_running`, `launch_busy`).
  2. The job:
     - Bump the epoch.
     - Run `ready_checks(Some(launch))`.
     - Answer `unit_running` on `running_flag`, and also on `human_flag > 0` when dismissing.
     - Take `open = open_approvals(thread)` filtered to `launch_id == launch`.
     - Refuse with `card_open` when `open` ≠ `ids.unwrap_or_default()`, compared as sets.
  3. With ids: append `approval_resolved { superseded }` per id in sorted order with keys `command_key(cid, 1 + i)`. Then append readiness through `readiness_in` with `OwnerDismissedReady`: add a reducer-input parameter, or a sibling `dismissal_in`.
  4. After the commit, drop the ids from `sl.state().cards`.
- **Test points:**
  - `SendHooks.ready_job`, inside the job, for EC-4: commit a `PermissionRequest` after intent and before the job.
  - `SendHooks.key_after_reads`, after `key_op`'s step 2 and before `human_up`, for EC-7's parked order.

## Daemon tests (`tests/orphan_card.rs`)

| Test | Fixture and assertions |
|---|---|
| `plain_ready_refused_with_card_open` | Replaces `orphan_card_blocks_ready`. Asserts the exact 409 body, an unchanged thread head and PTY bytes, the card still open, and the input still queued after passes. |
| `dismiss_closes_confirmed_cards` | Two cards. Asserts exact event order and counts. A commit-fault rollback proves the single transaction. |
| `dismiss_after_raw_esc_unconfirmed` | Raw Esc, then dismissal. One write, `unconfirmed` after the matching hook, no resend. |
| `dismiss_releases_acked` | A card closed with no raw key (a card key refused before writing, or none). `acked`. |
| `dismiss_paste_off_then_on` | `queued` while DECSET 2004 is off; turning it on releases the same input. |
| `dismiss_set_mismatch_refused` | The `ready_job` point: a new card, the last card resolved by `PostToolUse`, a superset, a disjoint set, none open. |
| `dismiss_args_refused`, `dismiss_launch_changed_first` | Missing launch, empty array, repeated id. A launch replaced after intent answers `launch_changed`, not `card_open`. |
| `dismiss_receipts` | A completed success and a recorded `card_open` replayed after state changes. The same id with different args (`conflict`). The same id while pending (`in_progress`). |
| `dismiss_vs_card_key_parked` | A valid key (control: it writes without a dismissal) parked at `key_after_reads`. The dismissal commits, the key is released, zero bytes. |
| `dismiss_vs_card_key_in_write` | A key unit held in the OS write or before its record. The dismissal answers `unit_running`. Do not park at the writer's dispatch probe: it holds the queue lock the basis sample needs. |
| `dismiss_keeps_open_send` | On an idle launch, a send parked at `before_submit`. A dismissal with stale ids is refused; the send is still written. |
| `dismiss_wakes_worker` | Stopped clock. After the commit, the queued input is dispatched with no tick. |
| `card_key_after_dismiss` | A fresh `command_id` after the commit gets `card_closed`, zero bytes. |
| `post_tool_use_after_dismiss` | A matching completion. Positive control: the same completion without a dismissal resolves `ran`. Here the card stays `superseded`, `tool_activity` is kept, and the turn is unchanged. |
| `late_completion_vs_new_card` | Two orders. Taken in before the newer card and committed after it: the ordinal guard ignores it. Taken in after the newer card: it marks the newer card `ran` (E8's pinned limit). |
| `old_launch_card_ignored` | Seed an open row on the previous launch through the test store. Cases: old card only, and current plus old. Plain `ready`, and a dismissal naming the old card. |
| `dismiss_then_sb14_ready` | After the dismissal, resolve any `unconfirmed` input. The released turn's `UserPromptSubmit` and `Stop`, then `SETTLE`: no settle, the next send stays `queued`. One `ready` releases it. Control: a hooked turn settles. |
| `typed_prompt_after_orphan_card_does_not_settle` | Kept, minus the plain `ready` before the typed prompt (now 409). |
| `typed_prompt_after_unhooked_end_does_not_settle` | Kept as the SB14 limit test, with its settle control. |
| `dismiss_codex_rows` | `SRig::on(HostOs::Macos / Windows)` with `Agent::Codex` and FakeDecoder. The cards are proven open first. The real-unbound `not_bound` path is kept. |

- **Authorization:** in the real-router authorization tests, a dismissal with valid args and an open card sent with an agent token is refused. No thread event, no PTY write.

## Quint (`specs/thread_input.qnt`, `thread_input_traces.qnt`)

- Mirror `OwnerDismissedReady` in `StateInput`, `reduce`, and `causeOf` (cause `ReadinessObserved`). `applyReady` must not be reused for a dismissal: it feeds `ReadinessObserved`, which keeps `AwaitingApproval`.
- `ownerReady(dismiss: Set[int], pin: int)`:
  - Refuse when `pin` is not the current launch.
  - Refuse when the current launch's open cards ≠ `dismiss`.
  - Otherwise, in one `commit`: `closeCards(…, CardSuperseded)`, then the dismissal input and readiness.
- Quint tests assert the refusal, the card outcomes, the pins, and atomicity.
- Traces: dismissal then dispatch; a stale set refused; a late `PostToolUse`; a card key after the dismissal. Regenerate `specs/traces/*.itf.json` and replay them in `crates/core/tests/quint_traces.rs`. Rust replay checks only reducer calls and the gate, so card checks need the Quint-side tests.
- The pending-key race stays in daemon tests: Quint makes a card key atomic.

## CLI (`crates/cli`)

- `ready`: a repeatable `--dismiss-card`. When it is given without `--launch`, refuse locally with usage exit 2 and send nothing.
- On `card_open`: exit 1. The message names the thread and the launch, and shows the repeated `--dismiss-card` form.

## PWA (`packages/web`)

Implement only after the coordinator's go: the `t2c-raw-arrival` branch changes `src/terminal` and `src/sync`.

- **`ui/ThreadActions.tsx` `useLaunchConfirm`:**
  - The ready pin adds the frozen sorted card ids of the pinned launch, taken from the synced open cards.
  - A changed set or launch closes only the ready dialog.
  - The text keeps the empty-composer warning and adds that the cards close and queued prompts may be written at once.
- **`ui/ops.ts` `ready(thread, launch, cards)`:** the `allowed` predicate requires `readyLaunch(s, t) === launch` and that the current open cards equal `cards` (`[]` for a plain `ready`).
- **`commands/controls.ts` `targetGate` `case "ready"`:** the same check, so Retry with a stale set is refused. Mirror `case "key"`'s `canKey`.
- **`commands/messages.ts` `CODES.card_open`:** "the open permission cards changed", lowercase like its neighbours.
- **`ui/AttentionBanner.tsx`:** on `input_gate_timeout` with the turn `unknown`, a generic hint that one more Mark ready may be needed (SB14). It needs no record of a dismissal and survives a snapshot fallback.
- **Tests:** both Mark ready entry points; cards added and removed; a launch change; a stale Retry; the HTTP `card_open` message; the banner hint.

## Docs

- mvp §2.2 (the `turn_state` row) and §2.5 (`ready` args and codes).
- send §2.4 C3.
- C1 §3 risks: replace "A denied card stays open until the boundary".
- `skills/chaldea-rescue/SKILL.md`: the pinned dismissal, verifying and resolving the `unconfirmed` send, the second `ready`, and the hand-back while a dialog shows.
- `formal-specs.md`.
