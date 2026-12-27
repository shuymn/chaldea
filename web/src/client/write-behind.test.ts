import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { WriteBehind } from "./write-behind";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("settles a pending draft at once and leaves nothing to overwrite the server", async () => {
  const sent: unknown[] = [];
  const drafts = new WriteBehind(async (_key, value) => void sent.push(value), 300);
  drafts.set("session:a", null);
  await drafts.settle("session:a");
  expect(drafts.has("session:a")).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(sent).toEqual([null]);
});

test("settles only after the latest of overlapping writes is stored", async () => {
  const waiting: (() => void)[] = [];
  const sent: unknown[] = [];
  const drafts = new WriteBehind((_key, value) => {
    sent.push(value);
    return new Promise((resolve) => {
      waiting.push(resolve);
    });
  }, 300);
  drafts.set("key", "first");
  const settled = drafts.settle("key");
  drafts.set("key", "second");
  expect(drafts.settle("key")).toBe(settled);
  waiting.shift()?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(drafts.has("key")).toBe(true);
  waiting.shift()?.();
  await settled;
  expect(sent).toEqual(["first", "second"]);
  expect(drafts.has("key")).toBe(false);
});

test("keeps a failed write for the next retry", async () => {
  let online = false;
  const send = vi.fn(async () => {
    if (!online) {
      throw new Error("offline");
    }
  });
  const drafts = new WriteBehind(send, 300);
  drafts.set("key", "text");
  await drafts.settle("key");
  expect(drafts.has("key")).toBe(true);
  online = true;
  drafts.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(drafts.has("key")).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
});
