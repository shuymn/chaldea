import { describe, expect, test } from "vitest";

import {
  activateTab,
  closePane,
  closeTab,
  initialWorkbench,
  isRestorable,
  isVisible,
  openTab,
  openTabs,
  placeTab,
  takesTab,
  paneOf,
  reconcile,
  resizeSplit,
  splitPane,
  tabId,
  toggleMaximized,
  updateTab,
  type Inventory,
  type Tab,
  type Workbench,
} from "./workbench";
import { clampRatio, leafIds, placements, type Split } from "./splits";

const main = "main";
const primary = `chat:${main}`;
const terminal = (terminalId: string): Tab => ({ kind: "terminal", terminalId });
const chat = (sessionId: string): Tab => ({ kind: "chat", sessionId });
const canvas: Tab = { kind: "canvas", sessionId: main, artifactId: "a", title: "Latency" };
const inventory = (changes: Partial<Inventory> = {}): Inventory => ({
  mainId: main,
  terminalIds: [],
  sideIds: new Set(),
  sessionIds: new Set(),
  ...changes,
});
const open = (...tabs: Tab[]) =>
  tabs.reduce((workbench, tab) => openTab(workbench, tab), initialWorkbench(main));
const layout = ({ panes, splits }: Workbench) =>
  leafIds(splits).map((id) => panes[id]?.tabs.map(tabId));
const split = ({ splits }: Workbench) => splits as Split;

describe("tabs", () => {
  test("opens once and focuses the existing tab again", () => {
    const workbench = openTab(open(terminal("1"), canvas), terminal("1"));
    expect(layout(workbench)).toEqual([[primary, "terminal:1", "canvas:a"]]);
    expect(isVisible(workbench, "terminal:1")).toBe(true);
    expect(isVisible(workbench, "canvas:a")).toBe(false);
  });

  test("splits beside a single pane and then reuses the other pane", () => {
    const beside = openTab(initialWorkbench(main), canvas, { beside: "1" });
    expect(layout(beside)).toEqual([[primary], ["canvas:a"]]);
    expect(beside.focusedPaneId).toBe(paneOf(beside, "canvas:a"));
    const again = openTab(beside, { kind: "subagents", openSessionId: null }, { beside: "1" });
    expect(layout(again)).toEqual([[primary], ["canvas:a", "subagents"]]);
  });

  test("activates the neighbour of a closed tab and remembers only restorable ones", () => {
    const workbench = activateTab(open(terminal("1"), canvas), "terminal:1");
    const closed = closeTab(closeTab(workbench, "terminal:1", false), "canvas:a", true);
    expect(layout(closed)).toEqual([[primary]]);
    expect(isVisible(closed, primary)).toBe(true);
    expect(closed.closedTabs).toEqual([canvas]);
    expect(openTab(closed, canvas).closedTabs).toEqual([]);
  });

  test("collapses a pane when its last tab closes", () => {
    const workbench = openTab(initialWorkbench(main), canvas, { beside: "1" });
    const closed = closeTab(workbench, "canvas:a", true);
    expect(closed.splits).toBe("1");
    expect(closed.focusedPaneId).toBe("1");
    expect(Object.keys(closed.panes)).toEqual(["1"]);
  });

  test("replaces the state of an open tab in place", () => {
    const workbench = open({ kind: "subagents", openSessionId: null }, canvas);
    const drilled = updateTab(workbench, { kind: "subagents", openSessionId: "child" });
    expect(openTabs(drilled)[1]).toEqual({ kind: "subagents", openSessionId: "child" });
    expect(isVisible(drilled, "canvas:a")).toBe(true);
  });
});

test("leaves the layout alone when the active tab is activated again", () => {
  const workbench = open(canvas);
  expect(activateTab(workbench, "canvas:a")).toBe(workbench);
  expect(activateTab(workbench, "missing")).toBe(workbench);
});

describe("splits", () => {
  test("moves the active tab into the new pane", () => {
    const workbench = splitPane(open(terminal("1"), canvas), "1", "right", primary);
    expect(layout(workbench)).toEqual([[primary, "terminal:1"], ["canvas:a"]]);
    expect(workbench.focusedPaneId).toBe(leafIds(workbench.splits)[1]);
  });

  test("keeps the primary chat in place and opens an empty pane", () => {
    const workbench = splitPane(activateTab(open(canvas), primary), "1", "bottom", primary);
    expect(layout(workbench)).toEqual([[primary, "canvas:a"], []]);
    expect(split(workbench).axis).toBe("column");
  });

  test("nests, uses fresh ids, and merges back without losing tabs", () => {
    let workbench = splitPane(open(terminal("1"), terminal("2"), canvas), "1", "right", primary);
    workbench = splitPane(workbench, "1", "bottom", primary);
    expect(layout(workbench)).toEqual([[primary, "terminal:1"], ["terminal:2"], ["canvas:a"]]);
    const identifiers = [split(workbench).id, ...leafIds(workbench.splits)];
    expect(new Set(identifiers).size).toBe(identifiers.length);
    for (const paneId of leafIds(workbench.splits).slice(1)) {
      workbench = closePane(workbench, paneId);
    }
    expect(layout(workbench)).toEqual([[primary, "terminal:1", "terminal:2", "canvas:a"]]);
    expect(closePane(workbench, "1")).toBe(workbench);
  });

  test("hides the other panes while one is maximized", () => {
    const workbench = openTab(initialWorkbench(main), canvas, { beside: "1" });
    const maximized = toggleMaximized(workbench, "1");
    expect(isVisible(maximized, "canvas:a")).toBe(false);
    expect(toggleMaximized(maximized, "1").maximizedPaneId).toBeNull();
    expect(activateTab(maximized, "canvas:a").maximizedPaneId).toBeNull();
  });

  test("places panes by ratio and marks only one top-left pane", () => {
    let workbench = splitPane(open(terminal("1"), canvas), "1", "right", primary);
    workbench = splitPane(workbench, "1", "bottom", primary);
    workbench = resizeSplit(workbench, split(workbench).id, 0.25);
    const { panes, splits } = placements(workbench.splits);
    expect(panes.map(({ rect }) => rect)).toEqual([
      { x: 0, y: 0, width: 0.25, height: 0.5 },
      { x: 0, y: 0.5, width: 0.25, height: 0.5 },
      { x: 0.25, y: 0, width: 0.75, height: 1 },
    ]);
    expect(panes.map(({ edges }) => edges.top && edges.left)).toEqual([true, false, false]);
    expect(panes.map(({ edges }) => edges.top && edges.right)).toEqual([false, false, true]);
    expect(splits).toHaveLength(2);
  });

  test("reserves the minimum size of every nested pane", () => {
    const inner: Split = { id: "4", axis: "row", ratio: 0.5, first: "2", second: "3" };
    const outer: Split = { id: "5", axis: "row", ratio: 0.5, first: "1", second: inner };
    expect(clampRatio(outer, 1200, 0.01)).toBeCloseTo(0.2);
    expect(clampRatio(outer, 1200, 0.99)).toBeCloseTo(0.6);
    expect(clampRatio(outer, 1200, 0.4)).toBe(0.4);
    expect(clampRatio(outer, 300, 0.9)).toBe(0.5);
  });
});

describe("placing tabs", () => {
  const beside = openTab(open(terminal("1")), canvas, { beside: "1" });
  const canvasPane = paneOf(beside, "canvas:a") ?? "";

  test.each([
    { zone: "left", order: [["terminal:1"], [primary], ["canvas:a"]] },
    { zone: "right", order: [[primary], ["terminal:1"], ["canvas:a"]] },
    { zone: "top", order: [["terminal:1"], [primary], ["canvas:a"]] },
    { zone: "bottom", order: [[primary], ["terminal:1"], ["canvas:a"]] },
  ] as const)("splits its own pane at the $zone", ({ zone, order }) => {
    const placed = placeTab(beside, terminal("1"), { id: "1", zone });
    expect(layout(placed)).toEqual(order);
    expect(placed.focusedPaneId).toBe(paneOf(placed, "terminal:1"));
  });

  test("moves into another pane and collapses the emptied one", () => {
    const moved = placeTab(beside, canvas, { id: "1", zone: "center" });
    expect(layout(moved)).toEqual([[primary, "terminal:1", "canvas:a"]]);
    expect(isVisible(moved, "canvas:a")).toBe(true);
    const below = placeTab(beside, canvas, { id: "1", zone: "bottom" });
    expect(layout(below)).toEqual([[primary, "terminal:1"], ["canvas:a"]]);
    expect(below.splits).toMatchObject({ axis: "column" });
  });

  test("opens a new or closed tab where it is dropped", () => {
    const closed = closeTab(beside, "canvas:a", true);
    const reopened = placeTab(closed, canvas, { id: "1", zone: "left" });
    expect(layout(reopened)).toEqual([["canvas:a"], [primary, "terminal:1"]]);
    expect(reopened.closedTabs).toEqual([]);
  });

  test("ignores drops that change nothing and panes that are gone", () => {
    expect(takesTab(beside, canvas, { id: canvasPane, zone: "center" })).toBe(false);
    expect(takesTab(beside, canvas, { id: canvasPane, zone: "left" })).toBe(false);
    expect(takesTab(beside, terminal("1"), { id: "1", zone: "left" })).toBe(true);
    expect(layout(placeTab(beside, terminal("2"), { id: "9", zone: "left" }))).toEqual([
      [primary, "terminal:1"],
      ["canvas:a", "terminal:2"],
    ]);
  });
});

const file = (line?: number): Tab => ({
  kind: "file",
  sessionId: "side",
  path: "/srv/a.ts",
  ...(line !== undefined && { line }),
});

test("a file has one tab that follows the linked line", () => {
  const first = openTab(initialWorkbench(main), file(3), { beside: "1" });
  const again = openTab(activateTab(first, primary), file(9), { beside: "1" });
  expect(layout(again)).toEqual([[primary], ["file:side:/srv/a.ts"]]);
  expect(openTabs(again)[1]).toEqual(file(9));
  expect(isVisible(again, "file:side:/srv/a.ts")).toBe(true);
  const known = inventory({ sessionIds: new Set(["side"]) });
  expect(isRestorable(file(), known)).toBe(false);
  expect(layout(reconcile(again, known))).toHaveLength(2);
  expect(layout(reconcile(again, inventory()))).toEqual([[primary]]);
});

describe("reconciliation", () => {
  test("starts with the primary chat", () => {
    expect(layout(reconcile(undefined, inventory()))).toEqual([[primary]]);
    expect(layout(reconcile(undefined, inventory({ mainId: null })))).toEqual([["chat"]]);
  });

  test("drops tabs whose terminal or session is gone", () => {
    const stored = openTab(open(chat("child"), terminal("1")), terminal("2"), { beside: "1" });
    const reconciled = reconcile(stored, inventory({ terminalIds: ["1"] }));
    expect(layout(reconciled)).toEqual([[primary, "terminal:1"]]);
    expect(reconciled.closedTabs).toEqual([]);
  });

  test("drops tabs of a kind that no longer exists", () => {
    const settings = { kind: "settings" } as unknown as Tab;
    const stored = openTab(open(settings, canvas), settings, { beside: "1" });
    const closed = { ...activateTab(stored, "settings"), closedTabs: [settings, canvas] };
    const reconciled = reconcile(closed, inventory());
    expect(layout(reconciled)).toEqual([[primary, "canvas:a"]]);
    expect(isVisible(reconciled, "canvas:a")).toBe(true);
    expect(reconciled.closedTabs).toEqual([canvas]);
    const alone = splitPane(open(settings), "1", "right", primary);
    expect(layout(alone)).toHaveLength(2);
    expect(layout(reconcile(alone, inventory()))).toEqual([[primary]]);
  });

  test("surfaces terminals opened elsewhere without taking focus", () => {
    const reconciled = reconcile(undefined, inventory({ terminalIds: ["1", "2"] }));
    expect(layout(reconciled)).toEqual([[primary, "terminal:1", "terminal:2"]]);
    expect(isVisible(reconciled, primary)).toBe(true);
  });

  test("remembers closed side chats and artifacts only while they can be reopened", () => {
    const beside: Tab = { ...canvas, sessionId: "side", artifactId: "b" };
    const gone: Tab = { ...canvas, sessionId: "gone", artifactId: "c" };
    const tabs = [chat("side"), chat("settled"), chat("agent"), canvas, beside, gone];
    const closed = { ...initialWorkbench(main), closedTabs: tabs };
    const known = inventory({
      sideIds: new Set(["side"]),
      sessionIds: new Set(["side", "settled", "agent"]),
    });
    expect(reconcile(undefined, known).closedTabs).toEqual([]);
    expect(reconcile(closed, known).closedTabs).toEqual([chat("side"), canvas, beside]);
    expect(tabs.map((tab) => isRestorable(tab, known))).toEqual([
      true,
      false,
      false,
      true,
      true,
      false,
    ]);
    expect(isRestorable({ kind: "side-chats", openSessionId: null }, known)).toBe(false);
  });
});
