import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { DaemonClient } from "../client/daemon";
import type { Session, Terminal } from "../state/protocol";
import { initialState, withValue, type State } from "../state/reducer";
import { emptyTranscript } from "../state/transcript";
import { openTabs, tabId, type Tab } from "../state/workbench";
import { MobileShell, trackBack } from "./mobile";
import { registerPane } from "./panes";
import type { Posture } from "./posture";
import { WorkbenchController } from "./workbench";
import type { WorkspaceController } from "./workspace";

const current = vi.hoisted(() => ({
  posture: "compact" as Posture,
  listeners: new Set<() => void>(),
}));
vi.mock("./posture", () => ({
  currentPosture: () => current.posture,
  isMobile: () => current.posture !== "desktop",
  onPosture: (listener: () => void) => {
    current.listeners.add(listener);
    return () => current.listeners.delete(listener);
  },
}));

registerPane("terminal", {
  title: () => "Terminal",
  close: (daemon, { terminalId }) => daemon.attempt("terminal.close", { terminalId }),
  Surface: () => null,
});

const session = (id: string, kind: Session["kind"]) =>
  ({
    id,
    kind,
    parentId: kind === "main" ? "" : "main",
    status: "idle",
    lifecycle: "active",
    createdAt: id,
  }) as Session;
const terminal = { id: "t", sessionId: "main", createdAt: "" } as Terminal;

function fakeDaemon() {
  const listeners = new Set<() => void>();
  let state: State = {
    ...initialState,
    sessions: {
      main: session("main", "main"),
      side: session("side", "side"),
      untouched: session("untouched", "side"),
      compact: session("compact", "side"),
      desktop: session("desktop", "side"),
      drafted: session("drafted", "side"),
      sub: session("sub", "subagent"),
    },
    transcripts: {
      side: { ...emptyTranscript, loaded: true },
      untouched: { ...emptyTranscript, loaded: true },
      compact: { ...emptyTranscript, loaded: true },
      desktop: { ...emptyTranscript, loaded: true },
      drafted: { ...emptyTranscript, loaded: true },
    },
    terminals: { t: terminal },
  };
  const change = (changes: Partial<State>) => {
    state = { ...state, ...changes };
    for (const listener of listeners) {
      listener();
    }
  };
  const attempts: [string, unknown][] = [];
  return {
    attempts,
    change,
    client: {
      getState: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      savePreference: (key: string, value: unknown) =>
        change({ preferences: withValue(state.preferences, key, value) }),
      ensureTranscript: () => Promise.resolve(),
      attempt: (type: string, payload: unknown) => {
        attempts.push([type, payload]);
        return Promise.resolve(true);
      },
    } as unknown as DaemonClient,
  };
}

function open(hash = "#/sessions/main") {
  const reported: boolean[] = [];
  const host: NonNullable<Window["host"]> = {
    androidShell: true,
    setCanGoBack: (canGoBack) => reported.push(canGoBack),
  };
  vi.stubGlobal("window", { host, location: { hash } });
  const daemon = fakeDaemon();
  const controller = new WorkbenchController(daemon.client, "main");
  let settingsOpen = false;
  const workspace = {
    daemon: daemon.client,
    focused: () => controller,
    settingsOpen: () => settingsOpen,
    openSettings: () => {
      settingsOpen = true;
    },
    closeSettings: () => {
      settingsOpen = false;
    },
    show: () => {
      settingsOpen = false;
    },
    subscribe: () => () => {},
  } as unknown as WorkspaceController;
  const shell = new MobileShell(workspace);
  const stop = trackBack(shell, workspace);
  return { shell, controller, daemon, host, reported, stop };
}

const stage = ({ controller }: ReturnType<typeof open>) => tabId(controller.stage());
const turnTo = (posture: Posture) => {
  current.posture = posture;
  for (const listener of current.listeners) {
    listener();
  }
};

beforeEach(() => turnTo("compact"));
afterEach(() => {
  current.listeners.clear();
  vi.unstubAllGlobals();
});

describe("going back", () => {
  test("covers, other surfaces, and the main chat are left in turn", () => {
    const app = open();
    const { shell, host, reported } = app;
    const back = () => host.receive?.back?.();
    const closed: string[] = [];
    shell.present({ kind: "terminal", terminalId: "t" });
    const uncoverSheet = shell.cover(() => closed.push("sheet"));
    const uncoverNested = shell.cover(() => closed.push("nested"));

    expect(back()).toBe(true);
    uncoverNested();
    expect(back()).toBe(true);
    uncoverSheet();
    expect(closed).toEqual(["nested", "sheet"]);
    expect(stage(app)).toBe("terminal:t");

    expect(back()).toBe(true);
    expect(stage(app)).toBe("chat:main");
    expect(shell.getState().home).toBe(false);

    expect(back()).toBe(true);
    expect(shell.getState().home).toBe(true);
    expect(back()).toBe(false);
    expect(reported).toEqual([true, false]);
  });

  test.each([
    { kind: "side-chats", openSessionId: "side" },
    { kind: "subagents", openSessionId: "sub" },
    { kind: "canvas", sessionId: "main", artifactId: "a", title: "Widget" },
    { kind: "markdown", sessionId: "main", artifactId: "b", title: "Notes" },
    { kind: "file", sessionId: "main", path: "/workspace/app.ts" },
  ] as const)("$kind returns to the main chat", (tab) => {
    const app = open();
    app.shell.present(tab);
    expect(stage(app)).toBe(tabId(tab));
    expect(app.shell.back()).toBe(true);
    expect(stage(app)).toBe("chat:main");
  });

  test("settings opened over a terminal return to the main chat", () => {
    const app = open();
    app.shell.present({ kind: "terminal", terminalId: "t" });
    app.shell.openSettings();
    expect(app.shell.back()).toBe(true);
    expect(stage(app)).toBe("chat:main");
    expect(app.shell.canGoBack()).toBe(true);
  });

  test("the unfolded main chat has nothing behind it", () => {
    turnTo("unfolded");
    const { shell, reported } = open("");
    expect(shell.back()).toBe(false);
    turnTo("compact");
    expect(shell.back()).toBe(true);
    turnTo("unfolded");
    expect(shell.getState().home).toBe(false);
    expect(reported).toEqual([false, true, false]);
  });

  test("the compact shell starts at home unless a session is addressed", () => {
    expect(open("").shell.back()).toBe(false);
    expect(open().shell.back()).toBe(true);
  });

  test("the bridge is withdrawn when tracking stops", () => {
    const { host, stop } = open();
    stop();
    expect(host.receive?.back).toBeUndefined();
  });
});

describe("the stage", () => {
  test("an untouched side chat is discarded when it is left", async () => {
    const app = open();
    app.shell.present({ kind: "side-chats", openSessionId: "untouched" });
    app.shell.present({ kind: "terminal", terminalId: "t" });
    await vi.waitFor(() =>
      expect(app.daemon.attempts).toEqual([
        ["session.lifecycle.set", { sessionId: "untouched", lifecycle: "archived" }],
      ]),
    );
    expect(stage(app)).toBe("terminal:t");
  });

  test.each([
    { here: "compact", elsewhere: "workbench:main" },
    { here: "desktop", elsewhere: "mobile:workbench:main" },
  ] as const)(
    "an untouched side chat left on $here outlives its tab while $elsewhere shows it",
    async ({ here, elsewhere }) => {
      turnTo(here);
      const { controller, daemon } = open();
      const tab: Tab = { kind: "side-chats", openSessionId: here };
      const leave = () => controller.visit(() => controller.open(controller.root));
      controller.open(tab);
      const shown = controller.read();
      const { client } = daemon;
      client.savePreference(elsewhere, shown);

      await leave();
      expect(openTabs(controller.read()).map(tabId)).toEqual(["chat:main", "terminal:t"]);
      controller.open(tab);
      await controller.close(tabId(tab));
      expect(openTabs(controller.read()).map(tabId)).toEqual(["chat:main", "terminal:t"]);
      expect(daemon.attempts).toEqual([]);
      expect(client.getState().preferences[elsewhere]).toBe(shown);

      client.savePreference(elsewhere, undefined);
      controller.open(tab);
      await leave();
      expect(daemon.attempts).toEqual([
        ["session.lifecycle.set", { sessionId: here, lifecycle: "archived" }],
      ]);
    },
  );

  test("a side chat with a draft is kept", async () => {
    const app = open();
    app.daemon.change({ drafts: { "session:drafted": ["unsent"] } });
    await app.controller.visit(() =>
      app.controller.open({ kind: "side-chats", openSessionId: "drafted" }),
    );
    await app.controller.visit(() => app.controller.open(app.controller.root));
    expect(app.daemon.attempts).toEqual([]);
  });

  test("closing the terminal on the stage returns to the main chat", async () => {
    const app = open();
    app.shell.present({ kind: "terminal", terminalId: "t" });
    await app.shell.closeTerminal("t");
    expect(stage(app)).toBe("chat:main");
    expect(app.daemon.attempts).toEqual([["terminal.close", { terminalId: "t" }]]);
  });
});
