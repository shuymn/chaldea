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
