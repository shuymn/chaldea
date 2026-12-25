import type { Grid } from "./ghostty-vt";

export type CellSize = { width: number; height: number };

const smallestSurface = 20;

export function fitGrid(width: number, height: number, cell: CellSize): Grid | null {
  if (width < smallestSurface || height < smallestSurface || cell.width <= 0 || cell.height <= 0) {
    return null;
  }
  const cols = Math.floor(width / cell.width);
  const rows = Math.floor(height / cell.height);
  return cols > 0 && rows > 0
    ? { cols, rows, cellWidth: cell.width, cellHeight: cell.height }
    : null;
}
