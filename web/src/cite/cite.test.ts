import { describe, expect, test } from "vitest";

import { repaint } from "./highlight";
import { excerptOf, locate, stillReads, textOf, trimSpan, type Piece } from "./text";

const piece = (data: string, block: string, preformatted = false): Piece => ({
  data,
  block,
  preformatted,
});
type FakeRange = { collapsed: boolean; name: string };
const range = (name: string, collapsed = false): FakeRange => ({ name, collapsed });
const nodes = (...data: string[]) => data.map((text) => ({ data: text }));

describe("character offsets", () => {
  const plain = nodes("The ", "resize path", " settles");

  test.each([
    { span: { start: 4, end: 15 }, from: [1, 0], to: [1, 11] },
    { span: { start: 2, end: 6 }, from: [0, 2], to: [1, 2] },
    { span: { start: 15, end: 23 }, from: [2, 0], to: [2, 8] },
  ])("resolves $span onto text nodes", ({ span, from, to }) => {
    const located = locate(plain, span);
    expect([plain.indexOf(located!.start.node), located!.start.offset]).toEqual(from);
    expect([plain.indexOf(located!.end.node), located!.end.offset]).toEqual(to);
  });

  test("survives text nodes being split into tokens", () => {
    const span = { start: 4, end: 15 };
    const tokens = nodes("The ", "re", "size", " ", "path", " settles");
    const located = locate(tokens, span)!;
    expect([located.start.node.data, located.start.offset]).toEqual(["re", 0]);
    expect([located.end.node.data, located.end.offset]).toEqual(["path", 4]);
    expect(stillReads(textOf(tokens), span, "resize path")).toBe(true);
  });

  test("resolves nothing past the end of the source", () => {
    expect(locate(plain, { start: 20, end: 40 })).toBeNull();
    expect(locate([], { start: 0, end: 1 })).toBeNull();
  });

  test("trims surrounding whitespace out of a selection", () => {
    expect(trimSpan("a  word \n b", { start: 1, end: 10 })).toEqual({ start: 3, end: 7 });
    expect(trimSpan("a   b", { start: 1, end: 4 })).toBeNull();
  });

  test("recognizes text that changed under a citation", () => {
    expect(stillReads("one two", { start: 4, end: 7 }, "two")).toBe(true);
    expect(stillReads("one six", { start: 4, end: 7 }, "two")).toBe(false);
  });
});

describe("excerpts", () => {
  test("separates blocks and collapses markup whitespace", () => {
    const pieces = [
      piece("First ", "p"),
      piece("part", "p"),
      piece("\n  ", "body"),
      piece("Second\n    part", "li"),
    ];
    const excerpt = excerptOf(pieces, { start: 2, end: 100 });
    expect(excerpt).toBe("rst part\nSecond part");
    expect(stillReads(textOf(pieces), { start: 2, end: 100 }, excerpt)).toBe(true);
  });

  test("keeps the indentation of code", () => {
    const pieces = [piece("if (a) {\n", "pre", true), piece("  b();\n}", "pre", true)];
    expect(excerptOf(pieces, { start: 0, end: 100 })).toBe("if (a) {\n  b();\n}");
  });
});

const registry = () => {
  let painted: readonly FakeRange[] | null = null;
  return {
    current: () => painted?.map(({ name }) => name) ?? null,
    set: (ranges: readonly FakeRange[]) => {
      painted = ranges;
    },
    delete: () => {
      painted = null;
    },
  };
};

describe("repainting", () => {
  test("replaces earlier ranges and evicts collapsed ones", () => {
    const painter = registry();
    repaint(painter, [range("a"), range("b")]);
    repaint(painter, [range("a", true), range("c")]);
    expect(painter.current()).toEqual(["c"]);
  });

  test("leaves no highlight when every range collapsed", () => {
    const painter = registry();
    repaint(painter, [range("a")]);
    repaint(painter, [range("a", true)]);
    expect(painter.current()).toBeNull();
  });
});
