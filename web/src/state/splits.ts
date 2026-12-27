export type Axis = "row" | "column";
export type Side = "left" | "right" | "top" | "bottom";
export type Split = {
  id: string;
  axis: Axis;
  ratio: number;
  first: SplitNode;
  second: SplitNode;
};
export type SplitNode = string | Split;

export type Rect = { x: number; y: number; width: number; height: number };
export type Edges = { top: boolean; left: boolean; right: boolean };
export type PanePlacement = { id: string; rect: Rect; edges: Edges };
export type SplitPlacement = { split: Split; rect: Rect };
export type Placements = { panes: PanePlacement[]; splits: SplitPlacement[] };

export const minimumPane = { row: 240, column: 120 } as const;

export function leafIds(node: SplitNode): string[] {
  return typeof node === "string" ? [node] : [...leafIds(node.first), ...leafIds(node.second)];
}

function splitIds(node: SplitNode): string[] {
  return typeof node === "string"
    ? []
    : [node.id, ...splitIds(node.first), ...splitIds(node.second)];
}

function mapNode(node: SplitNode, change: (node: SplitNode) => SplitNode): SplitNode {
  const changed = change(node);
  return changed !== node || typeof node === "string"
    ? changed
    : { ...node, first: mapNode(node.first, change), second: mapNode(node.second, change) };
}

export function axisOf(side: Side): Axis {
  return side === "left" || side === "right" ? "row" : "column";
}

export function insertLeaf(
  node: SplitNode,
  beside: string,
  side: Side,
): { splits: SplitNode; id: string } {
  const used = [...leafIds(node), ...splitIds(node)].map(Number);
  const next = Math.max(0, ...used) + 1;
  const id = String(next);
  const leading = side === "left" || side === "top";
  const split: Split = {
    id: String(next + 1),
    axis: axisOf(side),
    ratio: 0.5,
    first: leading ? id : beside,
    second: leading ? beside : id,
  };
  return { id, splits: mapNode(node, (leaf) => (leaf === beside ? split : leaf)) };
}

export function removeLeaf(
  node: SplitNode,
  id: string,
): { splits: SplitNode; heir: string } | null {
  let heir: string | undefined;
  const splits = mapNode(node, (current) => {
    if (typeof current === "string" || (current.first !== id && current.second !== id)) {
      return current;
    }
    const sibling = current.first === id ? current.second : current.first;
    heir = leafIds(sibling)[0];
    return sibling;
  });
  return heir === undefined ? null : { splits, heir };
}

export function withRatio(node: SplitNode, splitId: string, ratio: number): SplitNode {
  return mapNode(node, (current) =>
    typeof current !== "string" && current.id === splitId ? { ...current, ratio } : current,
  );
}

export function placements(node: SplitNode): Placements {
  const placed: Placements = { panes: [], splits: [] };
  const visit = (current: SplitNode, rect: Rect, edges: Edges) => {
    if (typeof current === "string") {
      placed.panes.push({ id: current, rect, edges });
      return;
    }
    placed.splits.push({ split: current, rect });
    const { axis, ratio, first, second } = current;
    if (axis === "row") {
      const width = rect.width * ratio;
      visit(first, { ...rect, width }, { ...edges, right: false });
      visit(
        second,
        { ...rect, x: rect.x + width, width: rect.width - width },
        { ...edges, left: false },
      );
    } else {
      const height = rect.height * ratio;
      visit(first, { ...rect, height }, edges);
      visit(
        second,
        { ...rect, y: rect.y + height, height: rect.height - height },
        { ...edges, top: false },
      );
    }
  };
  visit(node, { x: 0, y: 0, width: 1, height: 1 }, { top: true, left: true, right: true });
  return placed;
}

export type LeafExtent = (id: string, axis: Axis) => number;

const paneExtent: LeafExtent = (_id, axis) => minimumPane[axis];

export function minimumExtent(node: SplitNode, axis: Axis, leaf = paneExtent): number {
  if (typeof node === "string") {
    return leaf(node, axis);
  }
  const first = minimumExtent(node.first, axis, leaf);
  const second = minimumExtent(node.second, axis, leaf);
  return node.axis === axis ? first + second : Math.max(first, second);
}

export function clampRatio(
  { axis, first, second }: Split,
  extent: number,
  ratio: number,
  leaf = paneExtent,
): number {
  const lowest = minimumExtent(first, axis, leaf) / extent;
  const highest = 1 - minimumExtent(second, axis, leaf) / extent;
  return lowest > highest ? 0.5 : Math.min(Math.max(ratio, lowest), highest);
}
