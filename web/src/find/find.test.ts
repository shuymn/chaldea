import { expect, test } from "vitest";

import type { Painter } from "../cite/highlight";
import { FindHighlights } from "./highlights";
import { findSpans, joinPassages, stepIndex } from "./matches";

const found = (text: string, query: string) =>
  findSpans(text, query).map(({ start, end }) => text.slice(start, end));

const match = (id: string) => ({ id, collapsed: false });

test("text is found without regard to case or patterns", () => {
  expect(found("Resize the resize RESIZER", "resize")).toEqual(["Resize", "resize", "RESIZE"]);
  expect(found("a.b axb (a.b)", "a.b")).toEqual(["a.b", "a.b"]);
  expect(found("f(x)[0]{1}|^$", "[0]{1}|^$")).toEqual(["[0]{1}|^$"]);
  expect(found("最後のサイズだけを送信", "サイズ")).toEqual(["サイズ"]);
  expect(found("İstanbul istanbul", "istanbul")).toEqual(["istanbul"]);
  expect(found("two\n  words", "two words")).toEqual(["two\n  words"]);
  expect(found("text", "  ")).toEqual([]);
});

test("a match crosses inline text but no block", () => {
  const first = {};
  const { text, starts } = joinPassages([
    { text: "resize ", block: first },
    { text: "path", block: first },
    { text: "finder", block: {} },
  ]);
  expect(starts).toEqual([0, 7, 12]);
  expect(found(text, "resize path")).toEqual(["resize path"]);
  expect(found(text, "pathfinder")).toEqual([]);
  expect(found(text, "path finder")).toEqual([]);
});

test("steps wrap around at both ends", () => {
  expect([0, 1, 3].map((index) => stepIndex(index, 3, 1))).toEqual([1, 2, 1]);
  expect([0, 1, 3].map((index) => stepIndex(index, 3, -1))).toEqual([3, 3, 2]);
  expect(stepIndex(0, 0, 1)).toBe(0);
});

test("two panes that search at once keep each other's highlights", () => {
  type Match = { id: string; collapsed: boolean };
  const painted = { all: [] as string[], current: [] as string[] };
  const painter = (name: keyof typeof painted): Painter<Match> => ({
    set: (ranges) => {
      painted[name] = ranges.map(({ id }) => id);
    },
    delete: () => {
      painted[name] = [];
    },
  });
  const highlights = new FindHighlights<Match>(painter("all"), painter("current"));
  const [left, right] = [{}, {}];
  const [a, b, c] = [match("a"), match("b"), match("c")];

  highlights.show(left, [a, b], a);
  highlights.show(right, [c], c);
  expect(painted).toEqual({ all: ["a", "b", "c"], current: ["a", "c"] });
  highlights.show(left, [a, b], b);
  expect(painted.current).toEqual(["b", "c"]);
  highlights.clear(right);
  expect(painted).toEqual({ all: ["a", "b"], current: ["b"] });
  highlights.clear(left);
  expect(painted).toEqual({ all: [], current: [] });
});
