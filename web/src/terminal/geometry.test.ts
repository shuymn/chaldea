import { describe, expect, test } from "vitest";

import { fitGrid } from "./geometry";
import { joinRows } from "./selection";

const cell = { width: 7.8, height: 20 };

describe("fitting", () => {
  test("fills the container with whole cells", () => {
    expect(fitGrid(800, 415, cell)).toEqual({
      cols: 102,
      rows: 20,
      cellWidth: 7.8,
      cellHeight: 20,
    });
  });

  test.each([
    [0, 0, cell],
    [19, 400, cell],
    [400, 19, cell],
    [400, 400, { width: 0, height: 0 }],
    [30, 30, { width: 40, height: 20 }],
  ])("refuses %d×%d with cells of %o", (width, height, size) => {
    expect(fitGrid(width, height, size)).toBeNull();
  });
});

describe("copying", () => {
  test("joins soft wraps and keeps hard newlines", () => {
    const rows = [
      { text: "/very/long/pa", wrapped: true },
      { text: "th/file.ts   ", wrapped: false },
      { text: "", wrapped: false },
      { text: "next", wrapped: false },
    ];
    expect(joinRows(rows)).toBe("/very/long/path/file.ts\n\nnext");
  });

  test("keeps spaces at a soft wrap", () => {
    expect(
      joinRows([
        { text: "word ", wrapped: true },
        { text: "after", wrapped: false },
      ]),
    ).toBe("word after");
  });
});
