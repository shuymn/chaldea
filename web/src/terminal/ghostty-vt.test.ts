import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { beforeAll, describe, expect, test } from "vitest";

import { Abi, extractBits } from "./abi";
import type { Frame } from "./frame";
import { GhosttyVt } from "./ghostty-vt";
import { GhosttyTerminal, scrollbackLines, type KeyInput, type TerminalColors } from "./terminal";

const wasm = readFileSync(resolve(import.meta.dirname, "ghostty-vt-1.0.1-small.wasm"));
const colors: TerminalColors = {
  foreground: [198, 198, 198],
  background: [27, 27, 27],
  cursor: [246, 246, 246],
  ansi: Array.from({ length: 16 }, (_, index) => [index, index, index] as const),
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let vt: GhosttyVt;
beforeAll(async () => {
  const { instance } = await WebAssembly.instantiate(wasm, {});
  vt = new GhosttyVt(instance);
});

function open(cols = 20, rows = 5): GhosttyTerminal {
  return new GhosttyTerminal(vt, { cols, rows, cellWidth: 8, cellHeight: 20 }, colors);
}

const write = (terminal: GhosttyTerminal, text: string) => terminal.write(encoder.encode(text));
const lines = ({ rows }: Frame) => rows.map(({ runs }) => runs.map(({ text }) => text).join(""));

const hyperlink = (uri: string, text: string) => `\x1b]8;;${uri}\x1b\\${text}\x1b]8;;\x1b\\`;

const replies = (terminal: GhosttyTerminal, text: string) =>
  write(terminal, text)
    .replies.map((reply) => decoder.decode(reply))
    .join("");

const encoded = (terminal: GhosttyTerminal, input: KeyInput) =>
  decoder.decode(terminal.encodeKey(input));

function key(name: string, overrides: Partial<KeyInput> = {}): KeyInput {
  const letter = /^[a-z]$/i.test(name) ? `Key${name.toUpperCase()}` : "";
  return {
    key: name,
    code: letter,
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    repeat: false,
    ...overrides,
  };
}

describe("manifest", () => {
  test("is the published release", () => {
    expect(createHash("sha256").update(wasm).digest("hex")).toBe(
      "e226900d2126faab515668e5400b69fc78ba3d99aaf9525b325f79707b29bf01",
    );
  });

  test("needs no imports and describes itself", () => {
    expect(WebAssembly.Module.imports(new WebAssembly.Module(wasm))).toEqual([]);
    expect(vt.version).toBe("1.0.1");
  });

  test("resolves offsets, sizes, and values from the described types", () => {
    const abi = new Abi({
      library_version: "test",
      types: {
        Example: { size: 24, fields: { flag: { offset: 17, size: 1 } } },
        Choice: {
          size: 4,
          values: { SECOND: 41 },
          keys: { SECOND: { type: "array", elem: "u16", count: 3 } },
        },
      },
    });
    expect(abi.field("Example", "flag")).toEqual({ offset: 17, size: 1 });
    expect(abi.sizeOf("Example")).toBe(24);
    expect(abi.value("Choice", "SECOND")).toBe(41);
    expect(abi.keySize("Choice", "SECOND")).toBe(6);
    expect(() => abi.value("Choice", "THIRD")).toThrow("Choice.THIRD");
  });

  test.each([
    [{ lsb: 0, width: 4 }, 0xf],
    [{ lsb: 28, width: 8 }, 0x1a],
    [{ lsb: 32, width: 4 }, 0x1],
    [{ lsb: 0, width: 32 }, 0xa000000f],
  ])("extracts packed bits %o", (range, expected) => {
    expect(extractBits(0xa000000f, 0x00000001, range)).toBe(expected);
  });
});

describe("rendering", () => {
  test("renders only the viewport and keeps the full scrollback budget", () => {
    const terminal = open(80, 24);
    write(terminal, Array.from({ length: 30_000 }, (_, index) => `line ${index}\r\n`).join(""));
    expect(terminal.scrollbackRows).toBeGreaterThan(scrollbackLines * 0.9);
    expect(terminal.frame().rows).toHaveLength(24);
    terminal.scrollBy(-1000);
    const scrolled = terminal.frame();
    expect(scrolled.rows).toHaveLength(24);
    expect(lines(scrolled)[0]).toBe("line 28977");
    expect(scrolled.cursor).toBeNull();
    terminal.scrollToEnd();
    expect(lines(terminal.frame())[22]).toBe("line 29999");
    terminal.dispose();
  });

  test("marks soft wraps apart from hard newlines", () => {
    const terminal = open(10, 4);
    write(terminal, "abcdefghijkl\r\nshort\r\n");
    const { rows } = terminal.frame();
    expect(rows.map(({ wrapped }) => wrapped)).toEqual([true, false, false, false]);
    expect(lines({ rows } as Frame)).toEqual(["abcdefghij", "kl", "short", ""]);
    terminal.dispose();
  });

  test("resolves palette, indexed, and direct colors", () => {
    const terminal = open(40, 2);
    write(
      terminal,
      "\x1b[31mred\x1b[0m \x1b[38;5;196mindexed\x1b[0m \x1b[1;3;4;38;2;1;2;3;48;2;4;5;6mdirect\x1b[0m",
    );
    const runs = terminal.frame().rows[0]?.runs.filter(({ style }) => style !== null) ?? [];
    expect(runs.map(({ text }) => text)).toEqual(["red", "indexed", "direct"]);
    expect(runs[0]?.style?.foreground).toBe("rgb(1 1 1)");
    expect(runs[1]?.style?.foreground).toBe("rgb(255 0 0)");
    expect(runs[2]?.style).toMatchObject({
      foreground: "rgb(1 2 3)",
      background: "rgb(4 5 6)",
      bold: true,
      italic: true,
      underline: "single",
    });
    terminal.dispose();
  });

  test("swaps colors for inverse text and paints erased backgrounds", () => {
    const terminal = open(6, 2);
    write(terminal, "\x1b[7mhi\x1b[0m\r\n\x1b[48;2;9;8;7m\x1b[K");
    const { rows } = terminal.frame();
    expect(rows[0]?.runs[0]?.style).toMatchObject({
      foreground: "rgb(27 27 27)",
      background: "rgb(198 198 198)",
    });
    expect(rows[1]?.runs[0]).toMatchObject({
      text: "      ",
      style: { background: "rgb(9 8 7)" },
    });
    terminal.dispose();
  });

  test("clusters graphemes into cells of a fixed width", () => {
    const terminal = open(20, 2);
    write(terminal, "👩‍💻漢a👍🏽|");
    const [row] = terminal.frame().rows;
    expect(row?.runs.map(({ text, cells }) => [text, cells])).toEqual([
      ["👩‍💻", 2],
      ["漢", 2],
      ["a", 1],
      ["👍🏽", 2],
      ["|", 1],
    ]);
    expect(terminal.frame().cursor).toMatchObject({ x: 8, y: 0 });
    terminal.dispose();
  });

  test("gives every glyph outside of ASCII its own cells", () => {
    const terminal = open(20, 2);
    write(terminal, "╭──╮ab\uf015é|");
    const [row] = terminal.frame().rows;
    expect(row?.runs.map(({ text, cells, fixed }) => [text, cells, fixed])).toEqual([
      ["╭", 1, true],
      ["─", 1, true],
      ["─", 1, true],
      ["╮", 1, true],
      ["ab", 2, false],
      ["\uf015", 1, true],
      ["é", 1, true],
      ["|", 1, false],
    ]);
    terminal.dispose();
  });

  test("links hyperlinks and plain addresses", () => {
    const terminal = open(24, 4);
    const long = `https://example.com/${"x".repeat(200)}`;
    write(
      terminal,
      `a ${hyperlink("https://example.com/a", "one")}${hyperlink(long, "two")}\r\n` +
        `${hyperlink("javascript:alert(1)", "bad")} ${hyperlink("mailto:a@example.com", "me")}\r\n` +
        "https://example.com/plain, wraps",
    );
    const links = terminal
      .frame()
      .rows.map(({ runs }) => runs.filter(({ href }) => href !== null))
      .map((runs) => runs.map(({ text, href }) => [text, href]));
    expect(links).toEqual([
      [
        ["one", "https://example.com/a"],
        ["two", long],
      ],
      [["me", "mailto:a@example.com"]],
      [["https://example.com/plai", "https://example.com/plain"]],
      [["n", "https://example.com/plain"]],
    ]);
    terminal.dispose();
  });

  test("keeps unchanged rows identical between frames", () => {
    const terminal = open();
    write(terminal, "first\r\nsecond");
    const before = terminal.frame().rows;
    write(terminal, "!");
    const after = terminal.frame().rows;
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
    expect(after[1]?.id).toBe(before[1]?.id);
    terminal.dispose();
  });

  test("keeps scrolled rows recognizable", () => {
    const terminal = open(10, 2);
    write(terminal, "one\r\ntwo");
    const before = terminal.frame().rows;
    write(terminal, "\r\nthree");
    expect(terminal.frame().rows[0]).toBe(before[1]);
    terminal.dispose();
  });

  test("reports the cursor shape and the covered text", () => {
    const terminal = open();
    write(terminal, "漢b\x1b[1G\x1b[6 q");
    expect(terminal.frame().cursor).toEqual({ x: 0, y: 0, cells: 2, text: "漢", shape: "bar" });
    write(terminal, "\x1b[?25l");
    expect(terminal.frame().cursor).toBeNull();
    terminal.dispose();
  });
});

describe("effects", () => {
  test("returns query replies after the write", () => {
    const terminal = open();
    expect(replies(terminal, "\x1b[c")).toBe("\x1b[?62;22c");
    expect(replies(terminal, "ab\x1b[6n")).toBe("\x1b[1;3R");
    expect(replies(terminal, "\x1b[?2027$p")).toBe("\x1b[?2027;1$y");
    expect(replies(terminal, "\x1b[18t")).toBe("\x1b[8;5;20t");
    expect(replies(terminal, "plain")).toBe("");
    terminal.dispose();
  });

  test("separates the replies of concurrent terminals", () => {
    const [first, second] = [open(), open()];
    write(first, "abc");
    expect(replies(second, "\x1b[6n")).toBe("\x1b[1;1R");
    expect(replies(first, "\x1b[6n")).toBe("\x1b[1;4R");
    first.dispose();
    second.dispose();
  });

  test("returns a changed title once", () => {
    const terminal = open();
    expect(write(terminal, "\x1b]2;構築中\x07").title).toBe("構築中");
    expect(write(terminal, "plain").title).toBeNull();
    terminal.dispose();
  });

  test("survives memory growth while other terminals stay readable", () => {
    const small = open();
    write(small, "kept");
    const large = open(400, 100);
    write(large, "x".repeat(4_000_000));
    expect(lines(small.frame())[0]).toBe("kept");
    large.dispose();
    small.dispose();
  });
});

describe("input", () => {
  test.each([
    [key("c", { ctrlKey: true }), "\x03"],
    [key("d", { ctrlKey: true }), "\x04"],
    [key("a", { ctrlKey: true }), "\x01"],
    [key("r", { ctrlKey: true }), "\x12"],
    [key("[", { ctrlKey: true, code: "BracketLeft" }), "\x1b"],
    [key("i", { ctrlKey: true }), "\t"],
    [key("Escape", { code: "Escape" }), "\x1b"],
    [key("Tab", { code: "Tab" }), "\t"],
    [key("Tab", { code: "Tab", shiftKey: true }), "\x1b[Z"],
    [key("Enter", { code: "Enter" }), "\r"],
    [key("Backspace", { code: "Backspace" }), "\x7f"],
    [key("Backspace", { code: "Backspace", altKey: true }), "\x1b\x7f"],
    [key("ArrowUp", { code: "ArrowUp" }), "\x1b[A"],
    [key("ArrowLeft", { code: "ArrowLeft", altKey: true }), "\x1b[1;3D"],
    [key("PageUp", { code: "PageUp" }), "\x1b[5~"],
    [key("F5", { code: "F5" }), "\x1b[15~"],
    [key("a"), "a"],
    [key("A", { shiftKey: true }), "A"],
    [key("b", { altKey: true }), "\x1bb"],
    [key("å", { altKey: true, code: "KeyA" }), "å"],
    [key("Shift", { code: "ShiftLeft", shiftKey: true }), ""],
  ])("encodes %o as %j", (input, expected) => {
    const terminal = open();
    expect(encoded(terminal, input)).toBe(expected);
    terminal.dispose();
  });

  test("follows the modes of the running program", () => {
    const terminal = open();
    write(terminal, "\x1b[?1h");
    expect(encoded(terminal, key("ArrowUp", { code: "ArrowUp" }))).toBe("\x1bOA");
    write(terminal, "\x1b[>1u");
    expect(encoded(terminal, key("Escape", { code: "Escape" }))).toBe("\x1b[27u");
    terminal.dispose();
  });

  test("brackets pastes only when requested", () => {
    const terminal = open();
    expect(decoder.decode(terminal.encodePaste("a\nb"))).toBe("a\rb");
    write(terminal, "\x1b[?2004h");
    expect(decoder.decode(terminal.encodePaste("a\nb"))).toBe("\x1b[200~a\nb\x1b[201~");
    const long = "長い".repeat(500);
    expect(decoder.decode(terminal.encodePaste(long))).toBe(`\x1b[200~${long}\x1b[201~`);
    terminal.dispose();
  });
});

const marked = (terminal: GhosttyTerminal) => {
  const rows = lines(terminal.frame());
  return (terminal.found()?.spans ?? []).map(({ x, y, cells, current }) => [
    rows[y]?.slice(x, x + cells),
    current,
  ]);
};
const position = (terminal: GhosttyTerminal) => {
  const { index, count } = terminal.found() ?? { index: 0, count: 0 };
  return `${index}/${count}`;
};
const many = Array.from(
  { length: 9000 },
  (_, index) => `line ${index} ${index % 1000 === 0 ? "Needle" : "hay"}\r\n`,
).join("");

const memorySize = () => vt.exports.memory.buffer.byteLength;
const searchEverything = () => {
  const terminal = open(80, 24);
  write(terminal, many);
  for (const text of ["needle", "line", "hay", ""]) {
    terminal.find(text);
    terminal.found();
  }
  expect(terminal.found()).toBeNull();
  terminal.find("line");
  terminal.found();
  terminal.dispose();
};

describe("searching", () => {
  test("finds text in the whole scrollback and scrolls to it", () => {
    const terminal = open(40, 5);
    write(terminal, many);
    expect(terminal.found()).toBeNull();
    terminal.find("needle");
    expect(position(terminal)).toBe("9/9");
    expect(lines(terminal.frame()).join("\n")).toContain("line 8000 Needle");
    expect(marked(terminal)).toEqual([["Needle", true]]);

    terminal.stepFind(-1);
    expect(position(terminal)).toBe("8/9");
    expect(lines(terminal.frame()).join("\n")).toContain("line 7000 Needle");
    expect(marked(terminal)).toEqual([["Needle", true]]);
    terminal.stepFind(1);
    terminal.stepFind(1);
    expect(position(terminal)).toBe("1/9");
    expect(lines(terminal.frame()).join("\n")).toContain("line 0 Needle");
    expect(marked(terminal)).toEqual([["Needle", true]]);
    terminal.scrollBy(1000);
    expect(marked(terminal)).toEqual([["Needle", false]]);
    terminal.scrollBy(500);
    expect(marked(terminal)).toEqual([]);
    terminal.dispose();
  });

  test("marks every match in view and the selected one", () => {
    const terminal = open(20, 5);
    write(terminal, "foo bar foo\r\n日本 foo\r\naaaaaaaaaaaaaaaaaafoo");
    terminal.find("foo");
    expect(position(terminal)).toBe("4/4");
    expect(terminal.found()?.spans).toEqual([
      { x: 0, y: 0, cells: 3, current: false },
      { x: 8, y: 0, cells: 3, current: false },
      { x: 5, y: 1, cells: 3, current: false },
      { x: 18, y: 2, cells: 2, current: true },
      { x: 0, y: 3, cells: 1, current: true },
    ]);
    terminal.dispose();
  });

  test("follows output, a new size and a reset", () => {
    const terminal = open(20, 5);
    write(terminal, "one needle\r\n");
    terminal.find("needle");
    write(terminal, "two needle needle\r\n");
    expect(position(terminal)).toBe("1/3");
    terminal.resize({ cols: 30, rows: 6, cellWidth: 8, cellHeight: 20 });
    expect(terminal.found()?.count).toBe(3);
    terminal.stepFind(1);
    expect(terminal.found()?.index).toBeGreaterThan(0);
    terminal.reset();
    expect(position(terminal)).toBe("0/0");
    terminal.find("absent");
    expect(position(terminal)).toBe("0/0");
    terminal.dispose();
  });

  test("frees a search with the bar and with the terminal", () => {
    searchEverything();
    searchEverything();
    const settled = memorySize();
    for (let round = 0; round < 12; round++) {
      searchEverything();
    }
    expect(memorySize()).toBe(settled);
  });
});
