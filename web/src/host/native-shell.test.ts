import { afterEach, expect, test, vi } from "vitest";

import type { DaemonClient } from "../client/daemon";
import type { Attention } from "../state/attention";
import type { Session, Status } from "../state/protocol";
import { initialState, type State } from "../state/reducer";
import { type MenuState } from "./bridge";
import { trackAttention, trackMenuState } from "./native-shell";
import { reflectWindowFocus, trackWindowFocus } from "./window-focus";
import { WorkbenchController } from "./workbench";

afterEach(() => {
  vi.unstubAllGlobals();
});

function store(state: State) {
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    change(next: Partial<State>) {
      state = { ...state, ...next };
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

const session = (id: string, status: Status, parentId = "") =>
  ({ id, parentId, status, kind: parentId ? "subagent" : "main", title: `Title ${id}` }) as Session;
const sessions = (...all: Session[]) => ({
  sessions: Object.fromEntries(all.map((each) => [each.id, each])),
});

test("a session that starts to wait is reported once with its main session", () => {
  const daemon = store(initialState);
  const reports: Attention[] = [];
  trackAttention(daemon, (attention) => reports.push(attention));
  const main = session("main", "working");

  daemon.change({ ...sessions(session("old", "approval"), session("lost", "failed")) });
  expect(reports).toEqual([]);
  daemon.change({ bootstrapped: true });
  expect(reports.splice(0)).toEqual([{ count: 1 }]);

  daemon.change({ ...sessions(session("old", "approval"), main) });
  daemon.change({ connection: "lost" });
  expect(reports).toEqual([]);

  const child = session("child", "input", "main");
  daemon.change({ ...sessions(session("old", "approval"), main, child) });
  expect(reports.splice(0)).toEqual([
    {
      count: 2,
      alert: { sessionId: "child", mainSessionId: "main", title: "Title child", status: "input" },
    },
  ]);

  daemon.change({ ...sessions(session("old", "failed"), session("main", "approval")) });
  expect(reports.splice(0)).toEqual([
    {
      count: 1,
      alert: { sessionId: "old", mainSessionId: "old", title: "Title old", status: "failed" },
    },
    {
      count: 1,
      alert: { sessionId: "main", mainSessionId: "main", title: "Title main", status: "approval" },
    },
  ]);

  daemon.change({ ...sessions(session("old", "idle"), session("main", "idle")) });
  expect(reports).toEqual([{ count: 0 }]);
});

const closable = (panes: object, splits: unknown, focusedPaneId: string) => {
  const daemon = store({
    ...initialState,
    ...sessions(session("main", "idle")),
    terminals: {
      t: { id: "t", sessionId: "main", createdAt: "" },
    } as unknown as State["terminals"],
    preferences: {
      "workbench:main": { panes, splits, focusedPaneId, maximizedPaneId: null },
    },
  });
  return new WorkbenchController(daemon as unknown as DaemonClient, "main").canCloseActiveTab();
};

test("the root chat and a lone pane cannot be closed", () => {
  const chat = { kind: "chat", sessionId: "main" } as const;
  const terminal = { kind: "terminal", terminalId: "t" } as const;
  const chatPane = { tabs: [chat], activeTab: "chat:main" };
  const split = {
    id: "3",
    axis: "row",
    ratio: 0.5,
    first: "1",
    second: "2",
  } as const;
  const withTerminal = { tabs: [chat, terminal], activeTab: "chat:main" };
  expect(closable({ "1": withTerminal }, "1", "1")).toBe(false);
  expect(closable({ "1": { ...withTerminal, activeTab: "terminal:t" } }, "1", "1")).toBe(true);
  const besideEmpty = {
    "1": { tabs: [chat, terminal], activeTab: "chat:main" },
    "2": { tabs: [], activeTab: null },
  };
  expect(closable(besideEmpty, split, "2")).toBe(true);
  expect(closable(besideEmpty, split, "1")).toBe(false);
  expect(closable({ "1": chatPane }, "1", "1")).toBe(false);
});

test("the menu state is reported when it changes", () => {
  const states: MenuState[] = [];
  vi.stubGlobal("window", { host: { setMenuState: (state: MenuState) => states.push(state) } });
  let canCloseTab = false;
  const [workspace, daemon] = [store(initialState), store(initialState)];
  const stop = trackMenuState({
    canCloseTab: () => canCloseTab,
    subscribe: workspace.subscribe,
    daemon,
  });
  workspace.change({});
  canCloseTab = true;
  daemon.change({});
  daemon.change({});
  canCloseTab = false;
  workspace.change({});
  expect(states.map((state) => state.canCloseTab)).toEqual([false, true, false]);
  stop();
  canCloseTab = true;
  workspace.change({});
  expect(states).toHaveLength(3);
});

test("the key state of a native window wins over the document", () => {
  const dataset: Record<string, string> = {};
  const target = Object.assign(new EventTarget(), { host: {} as Window["host"] });
  vi.stubGlobal("window", target);
  vi.stubGlobal("document", { hasFocus: () => true, documentElement: { dataset } });
  trackWindowFocus();
  reflectWindowFocus();
  expect(dataset.windowFocused).toBe("true");
  target.host = { isWindowFocused: () => false };
  target.dispatchEvent(new Event("chaldea:window-focus"));
  expect(dataset.windowFocused).toBe("false");
  target.dispatchEvent(new Event("focus"));
  expect(dataset.windowFocused).toBe("false");
  target.host = { isWindowFocused: () => true };
  target.dispatchEvent(new Event("chaldea:window-focus"));
  expect(dataset.windowFocused).toBe("true");
});
