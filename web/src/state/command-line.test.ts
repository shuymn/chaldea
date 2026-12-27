import { expect, test } from "vitest";

import { formatCommandLine, parseCommandLine } from "./command-line";

test.each([
  ["ghq list --full-path", ["ghq", "list", "--full-path"]],
  ["  example  list {branch} ", ["example", "list", "{branch}"]],
  [`find "/tmp/my code" -name '*.git'`, ["find", "/tmp/my code", "-name", "*.git"]],
  [String.raw`a\ b "say \"hi\"" --x="1 2"`, ["a b", 'say "hi"', "--x=1 2"]],
  ["", []],
])("parses %s", (text, tokens) => {
  expect(parseCommandLine(text)).toEqual(tokens);
});

test("round-trips tokens that need quoting", () => {
  const tokens = ["plain", "two words", "", `quo"te`, String.raw`back\slash`];
  expect(parseCommandLine(formatCommandLine(tokens))).toEqual(tokens);
});
