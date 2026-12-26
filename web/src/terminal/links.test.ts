import { expect, test } from "vitest";

import { linkPlainUrls, safeLink, type LinkableCell } from "./links";

const cellsOf = (text: string): LinkableCell[] =>
  [...text].map((character) => ({ text: character, href: null }));

function linked(...rows: [text: string, wrapped?: boolean][]) {
  const read = rows.map(([text, wrapped = false]) => ({ wrapped, cells: cellsOf(text) }));
  linkPlainUrls(read);
  return read.map(({ cells }) =>
    [...Map.groupBy(cells, ({ href }) => href)]
      .filter(([href]) => href !== null)
      .map(([href, marked]) => [marked.map(({ text }) => text).join(""), href]),
  );
}

test.each([
  ["see https://example.com/a?b=c#d now", "https://example.com/a?b=c#d"],
  ["Open https://example.com.", "https://example.com"],
  ["(https://example.com/a)", "https://example.com/a"],
  ["https://example.com/wiki/Go_(game)).", "https://example.com/wiki/Go_(game)"],
  ["[docs](http://localhost:8080/x), then", "http://localhost:8080/x"],
  ["日本語https://example.com/a。次", "https://example.com/a"],
  ["│https://example.com/a│", "https://example.com/a"],
  ['<a href="https://example.com">', "https://example.com"],
])("finds the address in %s", (text, href) => {
  expect(linked([text])).toEqual([[[href, href]]]);
});

test("ignores text that is no address", () => {
  expect(linked(["https:// http ftp://example.com example.com"])).toEqual([[]]);
});

test("joins an address across a wrapped row", () => {
  const href = "https://example.com/abcdef";
  expect(linked(["at https://exam", true], ["ple.com/abcdef end"])).toEqual([
    [["https://exam", href]],
    [["ple.com/abcdef", href]],
  ]);
  expect(linked(["https://example.com/a"], ["b"])).toEqual([
    [["https://example.com/a", "https://example.com/a"]],
    [],
  ]);
  expect(linked(["https://example.com/cut", true])).toEqual([[]]);
});

test("allows only addresses that are safe to open", () => {
  for (const uri of ["https://example.com", "http://localhost:1", "mailto:a@example.com"]) {
    expect(safeLink(uri)).toBe(uri);
  }
  for (const uri of ["javascript:alert(1)", "file:///etc/hosts", "data:text/html,x", "nothing"]) {
    expect(safeLink(uri)).toBeNull();
  }
});
