import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";

import { activeClockCount, clockTicker, useNow } from "./clock";
import { DaemonClient, noticeDuration } from "./daemon";

afterEach(() => {
  vi.useRealTimers();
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

  receive(frame: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
}

describe("DaemonClient drafts", () => {
  test("sends a returned queue back together with unsaved typing", async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), { location: { href: "http://127.0.0.1/" } }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)).payload);
        return new Response("{}", { status: 202 });
      }),
    );
    try {
      const client = new DaemonClient();
      client.start();
      const socket = FakeSocket.opened.at(-1)!;
      socket.receive({
        type: "bootstrap",
        seq: 1,
        sessions: [],
        drafts: {},
        preferences: {},
        terminals: [],
      });
      client.saveDraft("session:s1", ["typing"]);
      socket.receive({
        type: "events",
        events: [
          {
            seq: 2,
            sessionId: "",
            turnId: "",
            kind: "draft/updated",
            payload: { key: "session:s1", payload: ["queued"], restored: true },
          },
        ],
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(client.getState().drafts["session:s1"]).toEqual(["queued\ntyping"]);
      expect(sent).toEqual([{ key: "session:s1", payload: ["queued\ntyping"] }]);
    } finally {
      vi.unstubAllGlobals();
    }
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
