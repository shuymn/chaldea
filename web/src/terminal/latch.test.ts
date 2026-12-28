import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { beforeAll, describe, expect, test } from "vitest";

import { GhosttyVt } from "./ghostty-vt";
import { ModifierLatch, namedKey, type Modifier } from "./latch";
import { GhosttyTerminal } from "./terminal";

let terminal: GhosttyTerminal;
beforeAll(async () => {
  const wasm = readFileSync(resolve(import.meta.dirname, "ghostty-vt-1.0.1-small.wasm"));
  const { instance } = await WebAssembly.instantiate(wasm, {});
  terminal = new GhosttyTerminal(
    new GhosttyVt(instance),
    { cols: 20, rows: 5, cellWidth: 8, cellHeight: 20 },
    {
      foreground: [198, 198, 198],
      background: [27, 27, 27],
      cursor: [246, 246, 246],
      ansi: Array.from({ length: 16 }, () => [0, 0, 0] as const),
    },
  );
});

const latched = (...modifiers: Modifier[]) => {
  const latch = new ModifierLatch();
  for (const modifier of modifiers) {
    latch.toggle(modifier);
  }
  return latch;
};
const sent = (input: Parameters<GhosttyTerminal["encodeKey"]>[0] | null) =>
  input && new TextDecoder().decode(terminal.encodeKey(input));

describe("sticky modifiers", () => {
  test.each<[string, Modifier[], string]>([
    ["c", ["ctrl"], "\u0003"],
    ["C", ["ctrl"], "\u0003"],
    ["a", ["ctrl"], "\u0001"],
    ["[", ["ctrl"], "\u001B"],
    ["\\", ["ctrl"], "\u001C"],
    [" ", ["ctrl"], "\0"],
    ["b", ["alt"], "\u001Bb"],
    ["B", ["alt"], "\u001BB"],
    [".", ["alt"], "\u001B."],
    ["c", ["ctrl", "alt"], "\u001B\u0003"],
  ])("a soft keyboard types %j with %j as %j", (text, modifiers, expected) => {
    const latch = latched(...modifiers);
    expect(sent(latch.typed(text))).toBe(expected);
    expect(latch.getState()).toEqual({ ctrl: false, alt: false });
  });

  test.each<[string, Modifier, string]>([
    ["ArrowUp", "ctrl", "\u001B[1;5A"],
    ["ArrowLeft", "alt", "\u001B[1;3D"],
  ])("%s is sent with %s once", (name, modifier, expected) => {
    const latch = latched(modifier);
    expect(sent(latch.apply(namedKey(name)))).toBe(expected);
    expect(sent(latch.apply(namedKey(name)))).not.toBe(expected);
  });

  test("text is left alone unless a modifier is latched", () => {
    expect(latched().typed("c")).toBeNull();
    expect(latched("ctrl", "ctrl").typed("c")).toBeNull();
  });

  test("text no key can type releases the latch", () => {
    for (const text of ["あ", "word"]) {
      const latch = latched("ctrl");
      expect(latch.typed(text)).toBeNull();
      expect(latch.getState().ctrl).toBe(false);
    }
  });

  test("holding a modifier key itself keeps the latch", () => {
    const latch = latched("ctrl");
    latch.apply(namedKey("Shift"));
    expect(latch.getState().ctrl).toBe(true);
  });

  test("the modifiers of a hardware key are kept", () => {
    const latch = latched("alt");
    const pressed = latch.apply({ ...namedKey("c"), code: "KeyC", ctrlKey: true });
    expect(pressed).toMatchObject({ ctrlKey: true, altKey: true, code: "KeyC" });
  });
});
