import { expect, test } from "vitest";

import { findCommandOf, holdsMod, isPlainPaste } from "./platform";

const none = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

test("the main modifier follows the platform and stands alone", () => {
  expect(holdsMod({ ...none, metaKey: true }, true)).toBe(true);
  expect(holdsMod({ ...none, ctrlKey: true }, true)).toBe(false);
  expect(holdsMod({ ...none, ctrlKey: true }, false)).toBe(true);
  expect(holdsMod({ ...none, metaKey: true }, false)).toBe(false);
  for (const extra of ["shiftKey", "altKey", "ctrlKey"] as const) {
    expect(holdsMod({ ...none, metaKey: true, [extra]: true }, true)).toBe(false);
  }
});

test("plain paste is recognized by its letter or its place", () => {
  const press = { ...none, shiftKey: true, key: "V", code: "KeyV" };
  expect(isPlainPaste({ ...press, metaKey: true }, true)).toBe(true);
  expect(isPlainPaste({ ...press, metaKey: true, key: "◊" }, true)).toBe(true);
  expect(isPlainPaste({ ...press, metaKey: true, code: "Period" }, true)).toBe(true);
  expect(isPlainPaste({ ...press, ctrlKey: true }, true)).toBe(false);
  expect(isPlainPaste({ ...press, ctrlKey: true }, false)).toBe(true);
  expect(isPlainPaste({ ...press, metaKey: true, shiftKey: false }, true)).toBe(false);
  expect(isPlainPaste({ ...press, metaKey: true, key: "b", code: "KeyB" }, true)).toBe(false);
});

const command = (key: string, held: Partial<typeof none>, { mac = true, terminal = false } = {}) =>
  findCommandOf({ ...none, target: null, key, ...held }, mac, terminal);

test("find shortcuts follow the platform and leave a terminal its control keys", () => {
  const shifted = { shiftKey: true };
  for (const terminal of [true, false]) {
    expect(command("f", { metaKey: true }, { terminal })).toBe("find");
    expect(command("g", { metaKey: true }, { terminal })).toBe("find-next");
    expect(command("G", { metaKey: true, ...shifted }, { terminal })).toBe("find-previous");
    expect(command("e", { metaKey: true }, { terminal })).toBe("use-selection-for-find");
    expect(command("f", { ctrlKey: true }, { terminal })).toBeUndefined();
    expect(command("f", { metaKey: true, altKey: true }, { terminal })).toBeUndefined();
  }
  const linux = { mac: false };
  expect(command("f", { ctrlKey: true }, linux)).toBe("find");
  expect(command("g", { ctrlKey: true }, linux)).toBe("find-next");
  expect(command("G", { ctrlKey: true, ...shifted }, linux)).toBe("find-previous");
  expect(command("e", { ctrlKey: true }, linux)).toBeUndefined();
  const shell = { mac: false, terminal: true };
  expect(command("f", { ctrlKey: true }, shell)).toBeUndefined();
  expect(command("g", { ctrlKey: true }, shell)).toBeUndefined();
  expect(command("F", { ctrlKey: true, ...shifted }, shell)).toBe("find");
  expect(command("G", { ctrlKey: true, ...shifted }, shell)).toBeUndefined();
  expect(command("f", {}, linux)).toBeUndefined();
});
