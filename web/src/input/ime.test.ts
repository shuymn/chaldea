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

  test("tracks active compositions until compositionEnded or blurred", () => {
    const guard = new ImeGuard();
    expect(guard.composing).toBe(false);

    guard.compositionStarted();
    expect(guard.composing).toBe(true);
    const during = key({ key: "Enter", isComposing: false, timeStamp: 1000 });
    expect(guard.owns(during)).toBe(true);
    expect(during.preventDefault).not.toHaveBeenCalled();

    guard.blurred();
    expect(guard.composing).toBe(false);
    expect(guard.owns(key({ timeStamp: 1005 }))).toBe(false);
  });

  test.each([1000, 1080, 970, 850, 500])(
    "prevents the confirming Enter at %d ms around a 1000 ms composition end",
    (timeStamp) => {
      const guard = new ImeGuard();
      guard.compositionStarted();
      guard.compositionEnded({ timeStamp: 1000 });
      const event = key({ timeStamp });
      expect(guard.owns(event)).toBe(true);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    },
  );

  test("prevents a latched post-composition Enter even when keyCode is 229", () => {
    const guard = new ImeGuard();
    guard.compositionEnded({ timeStamp: 1000 });
    const event = key({ keyCode: 229, timeStamp: 1005 });
    expect(guard.owns(event)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test("consumes the post-composition latch on the first keydown", () => {
    const guard = new ImeGuard();
    guard.compositionEnded({ timeStamp: 1000 });

    const confirm = key({ timeStamp: 940 });
    expect(guard.owns(confirm)).toBe(true);
    expect(confirm.preventDefault).toHaveBeenCalledOnce();

    const submit = key({ timeStamp: 1010 });
    expect(guard.owns(submit)).toBe(false);
    expect(submit.preventDefault).not.toHaveBeenCalled();
  });

  test("clears the latch when another key is pressed or when blurred", () => {
    const typed = new ImeGuard();
    typed.compositionEnded({ timeStamp: 1000 });
    expect(typed.owns(key({ key: "a", keyCode: 65, timeStamp: 1005 }))).toBe(false);
    expect(typed.owns(key({ timeStamp: 1010 }))).toBe(false);

    const blurred = new ImeGuard();
    blurred.compositionEnded({ timeStamp: 1000 });
    blurred.blurred();
    expect(blurred.owns(key({ timeStamp: 1005 }))).toBe(false);
  });

  test.each([499, 1081])(
    "releases Enter outside the causal latch window (%d ms vs 1000 ms)",
    (timeStamp) => {
      const guard = new ImeGuard();
      guard.compositionEnded({ timeStamp: 1000 });
      const event = key({ timeStamp });
      expect(guard.owns(event)).toBe(false);
      expect(event.preventDefault).not.toHaveBeenCalled();
    },
  );

  test("latches the Escape that cancelled a composition once", () => {
    const guard = new ImeGuard();
    guard.compositionEnded({ timeStamp: 1000 });
    const cancelled = key({ key: "Escape", keyCode: 27, timeStamp: 950 });
    expect(guard.owns(cancelled)).toBe(true);
    expect(cancelled.preventDefault).toHaveBeenCalledOnce();

    const dismiss = key({ key: "Escape", keyCode: 27, timeStamp: 1010 });
    expect(guard.owns(dismiss)).toBe(false);
    expect(dismiss.preventDefault).not.toHaveBeenCalled();
  });

  test("ignores Enter without a composition", () => {
    expect(new ImeGuard().owns(key({ timeStamp: 0 }))).toBe(false);
  });
});
