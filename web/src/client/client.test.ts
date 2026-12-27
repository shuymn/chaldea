import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";

import { activeClockCount, clockTicker, useNow } from "./clock";
import { DaemonClient, noticeDuration } from "./daemon";

afterEach(() => {
  vi.useRealTimers();
});

test("slow hosts leave room for other requests", async () => {
  const answers: (() => void)[] = [];
  const posts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init: RequestInit) => {
      const { type, payload } = JSON.parse(String(init.body));
      posts.push(`${type} ${payload.host ?? ""}`);
      return new Promise((resolve) => {
        answers.push(() => resolve(new Response(JSON.stringify({ data: { id: posts.length } }))));
      });
    }),
  );
  try {
    const client = new DaemonClient();
    const probes = ["a", "b", "c", "d"].map((host) => client.query("target.probe", { host }));
    const search = client.query("search.query", { query: "x" });
    expect(posts).toEqual(["target.probe a", "target.probe b", "target.probe c", "search.query "]);
    answers[3]?.();
    await expect(search).resolves.toEqual({ id: 4 });
    answers[0]?.();
    await probes[0];
    await vi.waitFor(() => expect(posts.at(-1)).toBe("target.probe d"));
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("DaemonClient notices", () => {
  test("auto-dismisses notices after the duration and resets when re-reported", () => {
    vi.useFakeTimers();
    const client = new DaemonClient();

    client.report(new Error("First failure"));
    expect(client.getState().notice).toBe("First failure");

    vi.advanceTimersByTime(noticeDuration - 1000);
    expect(client.getState().notice).toBe("First failure");

    client.report(new Error("First failure"));
    vi.advanceTimersByTime(noticeDuration - 1000);
    expect(client.getState().notice).toBe("First failure");

    vi.advanceTimersByTime(1000);
    expect(client.getState().notice).toBeNull();
  });

  test("shares one in-flight request across concurrent identical queries", async () => {
    const posts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        posts.push(String(init?.body));
        return new Response("{}", { status: 500 });
      }),
    );
    try {
      const client = new DaemonClient();
      const first = client.query("discovery.repos", { host: "" });
      const second = client.query("discovery.repos", { host: "" });
      expect(second).toBe(first);
      await expect(first).rejects.toThrow("Request failed (500)");
      expect(posts).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

class FakeSocket extends EventTarget {
  static opened: FakeSocket[] = [];

  constructor() {
    super();
    FakeSocket.opened.push(this);
  }

  close(): void {
    this.dispatchEvent(new Event("close"));
  }

  receive(frame: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
}

const queueReturned = {
  type: "events",
  events: [
    {
      seq: 2,
      sessionId: "s1",
      turnId: "",
      kind: "session/queue.updated",
      payload: { items: [], returned: [{ parts: [{ text: "queued" }] }] },
    },
  ],
};

const bootstrap = (drafts: Record<string, unknown>) => ({
  type: "bootstrap",
  seq: 1,
  sessions: [],
  drafts,
  preferences: {},
  terminals: [],
  queues: {},
  artifacts: [],
});

function connect(drafts: Record<string, unknown>, onSave: (socket: FakeSocket) => void) {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { location: { href: "http://127.0.0.1/" } }),
  );
  const client = new DaemonClient();
  client.start();
  const socket = FakeSocket.opened.at(-1)!;
  const sent: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)).payload.payload);
      onSave(socket);
      return new Response("{}", { status: 202 });
    }),
  );
  socket.receive(bootstrap(drafts));
  return { client, socket, sent };
}

describe("DaemonClient connection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("a resync replaces the socket at once and ignores the replaced one", () => {
    const { client, socket } = connect({}, () => {});
    const opened = () => FakeSocket.opened.slice(FakeSocket.opened.indexOf(socket) + 1);
    const daemonDisconnected = vi.fn();
    Object.assign(window, { host: { daemonDisconnected } });

    client.resync();
    expect(opened()).toHaveLength(1);
    socket.receive(queueReturned);
    vi.advanceTimersByTime(1000);
    expect(client.getState()).toMatchObject({ connection: "open", lastSeq: 1 });

    expect(daemonDisconnected).not.toHaveBeenCalled();
    opened()[0]?.close();
    expect(daemonDisconnected).toHaveBeenCalledTimes(1);
    expect(client.getState().connection).toBe("lost");
    client.resync();
    expect(opened()).toHaveLength(2);
    vi.advanceTimersByTime(60_000);
    expect(opened()).toHaveLength(2);
  });
});

test("the host learns when the daemon starts to answer", () => {
  const { client, socket } = connect({}, () => {});
  const daemonConnected = vi.fn();
  Object.assign(window, { host: { daemonConnected } });
  socket.close();
  client.resync();
  expect(daemonConnected).not.toHaveBeenCalled();
  FakeSocket.opened.at(-1)?.receive(bootstrap({}));
  expect(daemonConnected).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});

describe("DaemonClient drafts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("sends a queue that returned during a save back with the draft", async () => {
    const { client, sent } = connect({}, (socket) => socket.receive(queueReturned));
    client.saveDraft("session:s1", ["typing"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.getState().drafts["session:s1"]).toEqual(["queued\n\ntyping"]);
    expect(sent).toEqual([["typing"], ["queued\n\ntyping"]]);
  });

  test("leaves a stored draft to the server", async () => {
    const { client, socket, sent } = connect({ "session:s1": ["typing"] }, () => {});
    socket.receive(queueReturned);
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.getState().drafts["session:s1"]).toEqual(["queued\n\ntyping"]);
    expect(sent).toEqual([]);
  });
});

function SampleClock() {
  const a = useNow(30_000);
  const b = useNow(30_000);
  return createElement("span", null, String(a === b));
}

describe("shared clock", () => {
  test("leaves no active interval timers during unsubscribed snapshots", () => {
    expect(renderToString(createElement(SampleClock))).toContain("true");
    expect(activeClockCount()).toBe(0);
  });

  test("multiplexes many subscribers onto a single interval and stops when empty", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const ticker = clockTicker(1000);
    let notifications = 0;
    const unsubscribers = Array.from({ length: 50 }, () =>
      ticker.subscribe(() => {
        notifications++;
      }),
    );

    expect(activeClockCount()).toBe(1);
    const before = ticker.getSnapshot();
    vi.advanceTimersByTime(1000);
    expect(notifications).toBe(50);
    expect(ticker.getSnapshot()).toBe(before + 1000);

    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
    expect(activeClockCount()).toBe(0);
  });
});
