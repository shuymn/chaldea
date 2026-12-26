import { insertLeaf, leafIds, removeLeaf, withRatio, type SplitNode } from "./splits";
import type { Placement } from "./workbench";

export type Slot = { sessionId: string | null; archived?: true };
export type WorkspaceLayout = {
  slots: Readonly<Record<string, Slot>>;
  splits: SplitNode;
  focusedSlotId: string;
};
export type SessionState = "live" | "archived" | "missing";
export type Sessions = (sessionId: string) => SessionState;

export function initialWorkspace(slot: Slot): WorkspaceLayout {
  return { slots: { "1": slot }, splits: "1", focusedSlotId: "1" };
}

export function slotIds({ splits }: WorkspaceLayout): string[] {
  return leafIds(splits);
}

export function isSplit({ splits }: WorkspaceLayout): boolean {
  return typeof splits !== "string";
}

export function focusedSession({ slots, focusedSlotId }: WorkspaceLayout): string | null {
  return slots[focusedSlotId]?.sessionId ?? null;
}

export function slotOf(layout: WorkspaceLayout, sessionId: string | null): string | undefined {
  return slotIds(layout).find((id) => layout.slots[id]?.sessionId === sessionId);
}

export function focusSlot(layout: WorkspaceLayout, slotId: string): WorkspaceLayout {
  return layout.focusedSlotId === slotId || !layout.slots[slotId]
    ? layout
    : { ...layout, focusedSlotId: slotId };
}

export function fillSlot(layout: WorkspaceLayout, slotId: string, slot: Slot): WorkspaceLayout {
  return { ...layout, slots: { ...layout.slots, [slotId]: slot } };
}

export function showSession(layout: WorkspaceLayout, slot: Slot): WorkspaceLayout {
  const open = slotOf(layout, slot.sessionId);
  return open === undefined
    ? fillSlot(layout, layout.focusedSlotId, slot)
    : focusSlot(layout, open);
}

export function closeSlot(layout: WorkspaceLayout, slotId: string): WorkspaceLayout {
  const removed = removeLeaf(layout.splits, slotId);
  if (removed === null) {
    return layout;
  }
  const { [slotId]: _removed, ...slots } = layout.slots;
  const { focusedSlotId } = layout;
  return {
    slots,
    splits: removed.splits,
    focusedSlotId: focusedSlotId === slotId ? removed.heir : focusedSlotId,
  };
}

export function takesSession(
  layout: WorkspaceLayout,
  sessionId: string | null,
  { id }: Placement,
): boolean {
  return layout.slots[id] !== undefined && slotOf(layout, sessionId) !== id;
}

export function placeSession(
  layout: WorkspaceLayout,
  slot: Slot,
  placement: Placement,
): WorkspaceLayout {
  const { id: target, zone } = placement;
  const source = slotOf(layout, slot.sessionId);
  if (!takesSession(layout, slot.sessionId, placement)) {
    return source === undefined ? layout : focusSlot(layout, source);
  }
  const { splits, id } =
    zone === "center"
      ? { splits: layout.splits, id: target }
      : insertLeaf(layout.splits, target, zone);
  const placed = { ...fillSlot(layout, id, slot), splits, focusedSlotId: id };
  return source === undefined ? placed : closeSlot(placed, source);
}

export function resizeSlots(
  layout: WorkspaceLayout,
  splitId: string,
  ratio: number,
): WorkspaceLayout {
  return { ...layout, splits: withRatio(layout.splits, splitId, ratio) };
}

export function reconcileWorkspace(layout: WorkspaceLayout, sessions: Sessions): WorkspaceLayout {
  let reconciled = layout;
  for (const id of slotIds(layout)) {
    const { sessionId = null, archived } = layout.slots[id] ?? {};
    const state = sessionId === null ? "live" : sessions(sessionId);
    if (state === "live" || (state === "archived" && archived)) {
      continue;
    }
    reconciled = isSplit(reconciled)
      ? closeSlot(reconciled, id)
      : fillSlot(reconciled, id, { sessionId: null });
  }
  return reconciled;
}
