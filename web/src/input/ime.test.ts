import { describe, expect, test, vi } from "vitest";

import { ImeGuard } from "./ime";

function key(overrides: Partial<Parameters<ImeGuard["owns"]>[0]> = {}) {
  return {
    key: "Enter",
    keyCode: 13,
    isComposing: false,
    timeStamp: 1000,
    preventDefault: vi.fn(),
    ...overrides,
  };
}

describe("ImeGuard", () => {
  test.each([{ isComposing: true }, { keyCode: 229 }])(
    "leaves %o to the input method without preventing it",
    (state) => {
      const event = key(state);
      expect(new ImeGuard().owns(event)).toBe(true);
      expect(event.preventDefault).not.toHaveBeenCalled();
    },
  );

  test.each([1000, 1029, 971])("prevents Enter at %d ms around a composition end", (timeStamp) => {
    const guard = new ImeGuard();
    guard.compositionEnded({ timeStamp: 1000 });
    const event = key({ timeStamp });
    expect(guard.owns(event)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test("releases Enter 30 ms after the composition end", () => {
    const guard = new ImeGuard();
    guard.compositionEnded({ timeStamp: 1000 });
    const event = key({ timeStamp: 1030 });
    expect(guard.owns(event)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  test("latches only Enter", () => {
    const guard = new ImeGuard();
    guard.compositionEnded({ timeStamp: 1000 });
    expect(guard.owns(key({ key: "a", keyCode: 65, timeStamp: 1001 }))).toBe(false);
  });

  test("ignores Enter without a composition", () => {
    expect(new ImeGuard().owns(key({ timeStamp: 0 }))).toBe(false);
  });
});
