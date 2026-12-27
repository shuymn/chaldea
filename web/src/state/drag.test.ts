import { describe, expect, test } from "vitest";

import { dropAt, hasMoved, previewOf, zoneAt } from "./drag";
import { minimumExtent, type Axis } from "./splits";

const rect = { x: 100, y: 50, width: 800, height: 400 };

describe("drop zones", () => {
  test.each([
    { x: 120, y: 250, zone: "left" },
    { x: 880, y: 250, zone: "right" },
    { x: 500, y: 60, zone: "top" },
    { x: 500, y: 440, zone: "bottom" },
    { x: 500, y: 250, zone: "center" },
    { x: 299, y: 250, zone: "left" },
    { x: 301, y: 250, zone: "center" },
    { x: 110, y: 140, zone: "left" },
  ] as const)("($x, $y) is $zone", ({ x, y, zone }) => {
    expect(zoneAt(rect, { x, y })).toBe(zone);
  });

  test("a target without room for two panes takes only its centre", () => {
    const narrow = { ...rect, width: 479 };
    expect(zoneAt(narrow, { x: 101, y: 250 })).toBe("center");
    expect(zoneAt(narrow, { x: 340, y: 51 })).toBe("top");
    expect(zoneAt({ ...rect, height: 239 }, { x: 500, y: 51 })).toBe("center");
  });

  test("a target keeps room for the panes it already holds", () => {
    const splits = { id: "3", axis: "row", ratio: 0.5, first: "1", second: "2" } as const;
    const extent = (axis: Axis) => minimumExtent(splits, axis);
    const zone = (width: number, x: number, y: number) =>
      dropAt([{ id: "1", rect: { ...rect, width }, extent }], { x, y })?.zone;
    expect(zone(959, 110, 250)).toBe("center");
    expect(zone(960, 110, 250)).toBe("left");
    expect(zone(959, 500, 51)).toBe("top");
  });

  test("the band of a pane stands for its centre", () => {
    const candidates = [
      { id: "1", rect, centerAbove: 36 },
      { id: "2", rect: { ...rect, x: 900 } },
    ];
    expect(dropAt(candidates, { x: 110, y: 80 })).toMatchObject({ id: "1", zone: "center" });
    expect(dropAt(candidates, { x: 110, y: 250 })).toMatchObject({ id: "1", zone: "left" });
    expect(dropAt(candidates, { x: 900, y: 250 })).toMatchObject({ id: "2", zone: "left" });
    expect(dropAt(candidates, { x: 20, y: 250 })).toBeNull();
  });

  test("the preview covers the half that opens", () => {
    expect(previewOf(rect, "right")).toEqual({ x: 500, y: 50, width: 400, height: 400 });
    expect(previewOf(rect, "bottom")).toEqual({ x: 100, y: 250, width: 800, height: 200 });
    expect(previewOf(rect, "center")).toEqual(rect);
  });
});

test("a press becomes a drag only beyond the threshold", () => {
  expect(hasMoved({ x: 0, y: 0 }, { x: 6, y: 0 })).toBe(false);
  expect(hasMoved({ x: 0, y: 0 }, { x: 5, y: 5 })).toBe(true);
});
