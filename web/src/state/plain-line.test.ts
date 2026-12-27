import { expect, test } from "vitest";

import { plainLine } from "./plain-line";

test.each([
  ["**Choosing benchmark recurrence**", "Choosing benchmark recurrence"],
  ["**Choosing benchmark", "Choosing benchmark"],
  ["## Plan the *next* step", "Plan the next step"],
  ["> - **a** and __b__ and ~~c~~", "a and b and c"],
  ["1. First [the docs](https://example.com/a_b) then", "First the docs then"],
  ["Run `a ** b` and ``c`d``", "Run a ** b and c`d"],
  ["***both***", "both"],
  ["2 * 3 * 4 ** 5", "2 * 3 * 4 ** 5"],
  ["keep snake_case and my__name__here", "keep snake_case and my__name__here"],
  ["an array[0](x and `open", "an array[0](x and `open"],
  ["#hashtag -5 *args", "#hashtag -5 *args"],
  ["**見出し**の続き", "見出しの続き"],
  ["", ""],
])("%s reads %s", (markdown, plain) => {
  expect(plainLine(markdown)).toBe(plain);
});

test("stays fast on repeated markers", () => {
  const started = performance.now();
  for (const marker of ["[", "`a``", "](", "**a", "* ", "> "]) {
    plainLine(marker.repeat(50_000));
  }
  expect(performance.now() - started).toBeLessThan(1000);
});
