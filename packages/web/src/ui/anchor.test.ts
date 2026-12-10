// @vitest-environment jsdom
// The reading position across paging (amendment to D3): the first item still shown is put
// back at its offset, a fold matched by either end and an open fold by its entries; with
// none shown, the scroll stays. The geometry is stubbed: each element's top is its `data-y`
// minus the container's scrollTop.

import { describe, expect, test } from "vitest";

import { type Anchor, marks, restore } from "./anchor";

/** A scroll area of height 100 at y = 0 holding items `[lo, hi, y, height]`. */
function area(items: [number, number, number, number][], scrollTop = 0): HTMLElement {
  const el = document.createElement("div");
  el.scrollTop = scrollTop;
  let top = scrollTop;
  Object.defineProperty(el, "scrollTop", {
    get: () => top,
    set: (v: number) => {
      top = v;
    },
  });
  el.getBoundingClientRect = () => ({ top: 0, bottom: 100, left: 0, right: 100, width: 100, height: 100, x: 0, y: 0, toJSON: () => ({}) });
  for (const [lo, hi, y, h] of items) {
    const li = document.createElement("li");
    li.dataset.lo = String(lo);
    li.dataset.hi = String(hi);
    li.getBoundingClientRect = () => {
      const t = y - top;
      return { top: t, bottom: t + h, left: 0, right: 100, width: 100, height: h, x: 0, y: t, toJSON: () => ({}) };
    };
    el.append(li);
  }
  return el;
}

describe("anchor", () => {
  test("marks only the items on screen, with their offsets", () => {
    const el = area(
      [
        [1, 1, 0, 40],
        [2, 4, 40, 40],
        [5, 5, 80, 40],
        [6, 6, 140, 40],
      ],
      30,
    );
    expect(marks(el)).toEqual([
      { lo: 1, hi: 1, entry: false, top: -30 },
      { lo: 2, hi: 4, entry: false, top: 10 },
      { lo: 5, hi: 5, entry: false, top: 50 },
    ]);
  });

  test("an open fold with entries on screen is marked by its entries", () => {
    const el = area(
      [
        [1, 1, 0, 40],
        [2, 4, 40, 200],
      ],
      30,
    );
    const fold = el.children[1] as HTMLElement;
    for (const [seq, y] of [
      [2, 60],
      [3, 100],
      [4, 140],
    ] as const) {
      const li = document.createElement("li");
      li.dataset.lo = li.dataset.hi = String(seq);
      li.dataset.entry = "";
      li.getBoundingClientRect = () => {
        const t = y - el.scrollTop;
        return { top: t, bottom: t + 40, left: 0, right: 100, width: 100, height: 40, x: 0, y: t, toJSON: () => ({}) };
      };
      fold.append(li);
    }
    expect(marks(el)).toEqual([
      { lo: 1, hi: 1, entry: false, top: -30 },
      { lo: 2, hi: 2, entry: true, top: 30 },
      { lo: 3, hi: 3, entry: true, top: 70 },
    ]);
  });

  test("Load older: a fold that merged across the page boundary keeps its place", () => {
    const a: Anchor = { window: 1, marks: [{ lo: 4, hi: 5, entry: false, top: 0 }] };
    // An older page added 300 px above, and its last tool entries joined the fold 4-5 as 2-5.
    const el = area([
      [1, 1, 0, 300],
      [2, 5, 300, 40],
    ]);
    restore(el, a);
    expect(el.scrollTop).toBe(300);
  });

  test("Load newer that trims the top: the first mark still shown is used", () => {
    const a: Anchor = {
      window: 1,
      marks: [
        { lo: 1, hi: 1, entry: false, top: -10 },
        { lo: 3, hi: 3, entry: false, top: 30 },
      ],
    };
    const el = area(
      [
        [3, 3, 50, 40],
        [4, 4, 90, 40],
      ],
      0,
    );
    restore(el, a);
    expect(el.scrollTop).toBe(20);
  });

  test("with no marked item left, the scroll stays", () => {
    const el = area([[9, 9, 0, 40]], 5);
    restore(el, { window: 1, marks: [{ lo: 1, hi: 2, entry: false, top: 0 }] });
    expect(el.scrollTop).toBe(5);
  });
});
