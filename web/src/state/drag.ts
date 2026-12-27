import { axisOf, minimumPane, type Axis, type Rect } from "./splits";
import type { Placement, Zone } from "./workbench";

type Extent = (axis: Axis) => number;
export type DropCandidate = { id: string; rect: Rect; centerAbove?: number; extent?: Extent };

const edgeBand = 0.25;
const paneExtent: Extent = (axis) => minimumPane[axis];
export const dragThreshold = 6;

export function hasMoved(from: { x: number; y: number }, to: { x: number; y: number }): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) > dragThreshold;
}

export function contains({ x, y, width, height }: Rect, point: { x: number; y: number }): boolean {
  return point.x >= x && point.x < x + width && point.y >= y && point.y < y + height;
}

export function zoneAt(
  rect: Rect,
  point: { x: number; y: number },
  extent: Extent = paneExtent,
): Zone {
  const across = (point.x - rect.x) / rect.width;
  const down = (point.y - rect.y) / rect.height;
  const distances = [
    ["left", across],
    ["right", 1 - across],
    ["top", down],
    ["bottom", 1 - down],
  ] as const;
  const [zone, distance] = distances.reduce((nearest, next) =>
    next[1] < nearest[1] ? next : nearest,
  );
  const axis = axisOf(zone);
  const room = axis === "row" ? rect.width : rect.height;
  return distance < edgeBand && room >= 2 * extent(axis) ? zone : "center";
}

export function dropAt(
  candidates: readonly DropCandidate[],
  point: { x: number; y: number },
): (Placement & { rect: Rect }) | null {
  const hit = candidates.find(({ rect }) => contains(rect, point));
  if (!hit) {
    return null;
  }
  const { id, rect, centerAbove = 0, extent } = hit;
  const zone = point.y < rect.y + centerAbove ? "center" : zoneAt(rect, point, extent);
  return { id, rect, zone };
}

export function previewOf({ x, y, width, height }: Rect, zone: Zone): Rect {
  switch (zone) {
    case "left":
      return { x, y, width: width / 2, height };
    case "right":
      return { x: x + width / 2, y, width: width / 2, height };
    case "top":
      return { x, y, width, height: height / 2 };
    case "bottom":
      return { x, y: y + height / 2, width, height: height / 2 };
    case "center":
      return { x, y, width, height };
  }
}
