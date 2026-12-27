import { expect, test } from "vitest";

import { holdsMod } from "./platform";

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
