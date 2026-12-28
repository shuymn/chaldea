import { createHash } from "node:crypto";

import { describe, expect, test } from "vitest";

import { encodeQr, qrPath } from "./qr";

const url = (length: number) =>
  `https://chaldea.example.com/#token=${"0123456789abcdef".repeat(60)}`.slice(0, length);

const digest = (text: string) =>
  createHash("sha256")
    .update(
      encodeQr(text)
        .map((row) => row.map(Number).join(""))
        .join("\n"),
    )
    .digest("hex")
    .slice(0, 16);

const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"];

describe("QR codes", () => {
  test.each([
    [1, 21],
    [14, 21],
    [15, 25],
    [90, 41],
    [106, 41],
    [107, 45],
    [213, 57],
    [214, 61],
    [400, 77],
    [666, 97],
    [667, 89],
    [858, 97],
  ])("%i bytes fill a grid of %i modules", (length, size) => {
    const matrix = encodeQr(url(length));
    expect(matrix).toHaveLength(size);
    expect(matrix.every((row) => row.length === size)).toBe(true);
    const corner = (x: number, y: number) =>
      finder.map((_, row) =>
        (matrix[y + row] ?? [])
          .slice(x, x + 7)
          .map(Number)
          .join(""),
      );
    expect(corner(0, 0)).toEqual(finder);
    expect(corner(size - 7, 0)).toEqual(finder);
    expect(corner(0, size - 7)).toEqual(finder);
    expect(matrix[6]?.slice(8, size - 8).every((dark, index) => dark === (index % 2 === 0))).toBe(
      true,
    );
    expect(matrix[size - 8]?.[8]).toBe(true);
  });

  test.each([
    [url(1), "848f621f7ecfca7e"],
    [url(100), "5eeb861cee809da8"],
    [url(250), "51adce400cec4232"],
    [url(400), "f9d0003031cc37b5"],
    [url(858), "fed517d21807f797"],
    ["日本語 & 🗝", "62a8127758e94ba4"],
  ])("matches the code an independent reader decoded (%#)", (text, expected) => {
    expect(digest(text)).toBe(expected);
  });

  test("rejects a text beyond version 20", () => {
    expect(() => encodeQr(url(859))).toThrow(RangeError);
  });

  test("draws one run of dark modules per path segment", () => {
    expect(
      qrPath([
        [true, true, false],
        [false, false, false],
        [false, false, true],
      ]),
    ).toBe("M0 0h2v1h-2zM2 2h1v1h-1z");
  });
});
