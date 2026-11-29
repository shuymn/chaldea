# Esc Orphan Card: Implementation Notes

Companion to `esc-orphan-card.md`; where code goes and what to watch.

## Core (`crates/core`)

- `command.rs` `ReadyArgs`: add `dismiss_approval_ids: Option<Vec<ApprovalId>>` with `#[serde(default, skip_serializing_if = "Option::is_none")]` and `#[ts(optional)]`. Regenerate the TS and JSON-schema contracts.
- `http.rs` `ErrorCode`: add `CardOpen` (409, `card_open`). Update every exhaustive match, the code table in mvp §2.5, and `docs/design/http-surface.md`.
- `state.rs`: add an internal input with no wire cause, for example `StateInput::OwnerDismissedReady`. It applies only to a live launch, sets `awaiting_approval` (or any turn) to `idle`, and its `cause()` is `StatusCause::ReadinessObserved`. Plain `ReadinessObserved` keeps today's rule, so `ApprovalsAllResolved` and `Interrupted` stay untouched. Extend the `reduce` proptests: the new input gives `idle` and one `status_changed`.

## Daemon (`crates/daemon/src/supervisor/send/commands.rs`)

- `prepare`: with ids, refuse `bad_args` when `expected_launch_id` is missing, the array is empty or longer than 32, or an id repeats. `ready_checks` stays first, so `launch_changed` is decided before any card check.
- `ready_op` with ids:
  1. `fence_advance(&sl.fence)` before the basis sample.
  2. Release it with `fence_release` on every exit path, using a drop guard.
  3. The card key's `Guard.fence` expects the older word, so a key dispatched after the advance writes zero bytes. `human_up` runs before `submit`, so either the writer sees the advance or the job sees `human_flag > 0` (both `SeqCst`).
- The write job, after `ready_checks`:
  1. `unit_running` when `running_flag` is set, or, with ids, when `human_flag > 0`.
  2. Read `open_approvals(thread)` filtered by `launch_id == launch`.
  3. Without ids and the set non-empty: answer `card_open`.
  4. With ids, a non-empty set, and a mismatch: answer `card_open`.
  5. With ids and a non-empty, matching set: append `approval_resolved { superseded }` per card, with keys `command_key(cid, 1 + i)` in the order of the sorted ids. Then call `readiness_in` with the new reducer input. Today `readiness_in` builds a `ThreadJob` from `t.state`; pass the state input through, or add a sibling `dismissal_in`.
- The `cards` memory: drop the dismissed ids from `sl.state().cards` after the commit, as a resolution does.
- The open job and settle skip a pass while the fence is advanced; no change is needed there.
- `ready` refusing with `card_open` is decided in the job, not in `intent`, so a `PermissionRequest` that commits between them is still seen (EC-4).

## Quint (`specs/thread_input.qnt`, `specs/thread_input_traces.qnt`)

- `ownerReady(dismiss: Set[int])`: refuse when the current launch's open cards are non-empty and differ from `dismiss`. Otherwise `closeCards(..., CardSuperseded)` and then `applyReady` in one `commit`. Add stale-set and other-launch-card nondeterminism.
- Traces: dismissal then dispatch; a stale set refused; a late `PostToolUse` after dismissal; a card key after dismissal refused. Regenerate `specs/traces/*.itf.json` for `crates/core/tests/quint_traces.rs`. The pending-key race stays in daemon tests: Quint makes the card key atomic.

## CLI (`crates/cli`)

- `ready`: a repeatable `--dismiss-card <approval_id>`. The launch is pinned as today (`agent_cmd.rs` `ready`). On `card_open`, exit 1 with the design's message, naming the thread and the pinned launch.

## PWA (`packages/web`, after the key bar work lands)

- `ui/ThreadActions.tsx` `useLaunchConfirm`: compute the open cards of the pinned launch from the synced state. Pin them with the launch, and treat a changed set as stale, which closes the dialog.
- `ui/ops.ts` `ready(thread, launch, cards?)`; `commands/messages.ts`: the `card_open` text.
- `AttentionBanner.tsx`: the second Mark ready hint while an input is queued with the turn `unknown` after a dismissal.

## Docs

- mvp §2.2 `turn_state` row and §2.5 `ready` args and codes.
- send §2.4 "Owner assertion" (C3): refusal and dismissal.
- C1 §3 risks: replace "A denied card stays open until the boundary" with the dismissal path.
- `skills/chaldea-rescue/SKILL.md` table and hand-back rules.
- `formal-specs.md` (the `ownerReady` change).

## Tests

- Flip `orphan_card_blocks_ready` into `plain_ready_refused_with_card_open` and `dismiss_closes_confirmed_cards`.
- `typed_prompt_after_orphan_card_does_not_settle` loses its plain `ready` before the typed prompt (it would now be 409) and keeps the rest.
- `typed_prompt_after_unhooked_end_does_not_settle` stays unchanged as the SB14 limit test.
- `old_launch_card_ignored` needs an open card on an older launch. Exit expires such cards, so seed one through a store fault or a direct insert in the test store.
- The Windows row: `SRig::on(HostOs::Windows, ..)` with `Agent::Codex`.
