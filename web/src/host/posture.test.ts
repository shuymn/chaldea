import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { Posture } from "./posture";

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

async function postureAt(width: number, host?: Window["host"]): Promise<Posture> {
  vi.stubGlobal("window", {
    host,
    matchMedia: (query: string) => ({
      matches: width >= Number(/min-width: (\d+)px/.exec(query)?.[1] ?? Number.POSITIVE_INFINITY),
    }),
  });
  const { currentPosture } = await import("./posture");
  return currentPosture();
}

test.each<[number, Posture]>([
  [416, "compact"],
  [767, "compact"],
  [768, "unfolded"],
  [1199, "unfolded"],
  [1200, "desktop"],
])("a browser %ipx wide is %s", async (width, posture) => {
  expect(await postureAt(width)).toBe(posture);
});

test("the Android shell never becomes the desktop", async () => {
  expect(await postureAt(1920, { androidShell: true })).toBe("unfolded");
  expect(await postureAt(1200, { androidShell: true })).toBe("unfolded");
  expect(await postureAt(416, { androidShell: true })).toBe("compact");
});

test("the macOS shell always is the desktop", async () => {
  expect(await postureAt(640, { nativeShell: true })).toBe("desktop");
});
