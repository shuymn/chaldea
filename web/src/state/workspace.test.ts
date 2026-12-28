import { describe, expect, test } from "vitest";

import { leafIds } from "./splits";
import type { Placement, Zone } from "./workbench";
import {
  closeSlot,
  focusedSession,
  focusSlot,
  initialWorkspace,
  placeSession,
  reconcileWorkspace,
  showSession,
  slotOf,
  takesSession,
  type SessionState,
  type WorkspaceLayout,
} from "./workspace";

const shown = ({ slots, splits }: WorkspaceLayout) =>
  leafIds(splits).map((id) => slots[id]?.sessionId);
const at = (layout: WorkspaceLayout, sessionId: string | null, zone: Zone): Placement => ({
  id: slotOf(layout, sessionId) ?? "",
  zone,
});
const states = (known: Record<string, SessionState>) => (id: string) => known[id] ?? "missing";
const start = initialWorkspace({ sessionId: "a" });
const pair = placeSession(start, { sessionId: "b" }, at(start, "a", "right"));

describe("slots", () => {
  test.each([
    { zone: "left", order: ["b", "a"], axis: "row" },
    { zone: "right", order: ["a", "b"], axis: "row" },
    { zone: "top", order: ["b", "a"], axis: "column" },
    { zone: "bottom", order: ["a", "b"], axis: "column" },
  ] as const)("a session dropped at the $zone opens beside", ({ zone, order, axis }) => {
    const layout = placeSession(start, { sessionId: "b" }, at(start, "a", zone));
    expect(shown(layout)).toEqual(order);
    expect(layout.splits).toMatchObject({ axis, ratio: 0.5 });
    expect(focusedSession(layout)).toBe("b");
  });

  test("a session dropped on the centre replaces only that slot", () => {
    const layout = placeSession(pair, { sessionId: "c" }, at(pair, "a", "center"));
    expect(shown(layout)).toEqual(["c", "b"]);
    expect(focusedSession(layout)).toBe("c");
  });

  test("an open session moves instead of opening twice", () => {
    const three = placeSession(pair, { sessionId: "c" }, at(pair, "b", "bottom"));
    expect(shown(three)).toEqual(["a", "b", "c"]);
    expect(shown(placeSession(three, { sessionId: "a" }, at(three, "c", "right")))).toEqual([
      "b",
      "c",
      "a",
    ]);
    expect(shown(placeSession(three, { sessionId: "a" }, at(three, "b", "center")))).toEqual([
      "a",
      "c",
    ]);
  });

  test("a session is not dropped on its own slot", () => {
    const placement = at(pair, "a", "left");
    expect(takesSession(pair, "a", placement)).toBe(false);
    expect(takesSession(pair, "b", placement)).toBe(true);
    const layout = placeSession(pair, { sessionId: "a" }, placement);
    expect(layout).toEqual(focusSlot(pair, placement.id));
  });

  test("a new session splits beside an open session and moves instead of opening twice", () => {
    const split = placeSession(start, { sessionId: null }, at(start, "a", "right"));
    expect([shown(split), focusedSession(split)]).toEqual([["a", null], null]);
    expect(takesSession(split, null, at(split, null, "right"))).toBe(false);
    const moved = placeSession(split, { sessionId: null }, at(split, "a", "left"));
    expect([shown(moved), focusedSession(moved)]).toEqual([[null, "a"], null]);
  });

  test("showing a session focuses its slot or replaces the focused one", () => {
    const focused = showSession(pair, { sessionId: "a" });
    expect([shown(focused), focusedSession(focused)]).toEqual([["a", "b"], "a"]);
    const replaced = showSession(focused, { sessionId: "c" });
    expect([shown(replaced), focusedSession(replaced)]).toEqual([["c", "b"], "c"]);
    expect(shown(showSession(replaced, { sessionId: null }))).toEqual([null, "b"]);
  });

  test("closing the focused slot hands the focus on and keeps the last one", () => {
    const layout = closeSlot(pair, slotOf(pair, "b") ?? "");
    expect([shown(layout), focusedSession(layout)]).toEqual([["a"], "a"]);
    expect(closeSlot(layout, layout.focusedSlotId)).toBe(layout);
  });
});

describe("reconciliation", () => {
  test("keeps a layout whose sessions are live", () => {
    expect(reconcileWorkspace(pair, () => "live")).toBe(pair);
  });

  test.each(["archived", "missing"] as const)("closes slots of %s sessions", (state) => {
    const layout = reconcileWorkspace(pair, states({ a: "live", b: state }));
    expect([shown(layout), focusedSession(layout)]).toEqual([["a"], "a"]);
    expect(shown(reconcileWorkspace(pair, states({ a: state, b: state })))).toEqual([null]);
  });

  test("keeps a session that was opened from the archive", () => {
    const layout = showSession(pair, { sessionId: "old", archived: true });
    const archived = states({ a: "live", old: "archived" });
    expect(reconcileWorkspace(layout, archived)).toBe(layout);
  });
});
