import { describe, expect, test } from "vitest";

import { inOrder, moved } from "./queue";

describe("queue order", () => {
  test.each([
    { from: 1, to: 0, ids: ["b", "a", "c"] },
    { from: 0, to: 2, ids: ["b", "c", "a"] },
    { from: 0, to: -1, ids: ["a", "b", "c"] },
    { from: 2, to: 9, ids: ["a", "b", "c"] },
  ])("moves $from to $to", ({ from, to, ids }) => {
    expect(moved(["a", "b", "c"], from, to)).toEqual(ids);
  });

  test("falls back to the stored order once the items differ", () => {
    const items = [{ id: "a" }, { id: "b" }];
    expect(inOrder(items, ["b", "a"]).map(({ id }) => id)).toEqual(["b", "a"]);
    expect(inOrder(items, ["b", "gone"])).toBe(items);
    expect(inOrder(items, null)).toBe(items);
  });
});
