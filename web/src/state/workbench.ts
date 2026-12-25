import type { Artifact } from "./protocol";

type ArtifactSource = { sessionId: string; artifactId: string; title: string };
export type Tab =
  | { kind: "chat"; sessionId: string | null }
  | { kind: "terminal"; terminalId: string }
  | { kind: "subagents"; openSessionId: string | null }
  | { kind: "settings" }
  | ({ kind: "canvas" } & ArtifactSource)
  | ({ kind: "markdown" } & ArtifactSource);
export type TabKind = Tab["kind"];
export type TabOf<K extends TabKind> = Extract<Tab, { kind: K }>;

export type Pane = { tabs: readonly Tab[]; activeTab: string | null };
export type Axis = "row" | "column";
export type Split = {
  id: string;
  axis: Axis;
  ratio: number;
  first: SplitNode;
  second: SplitNode;
};
export type SplitNode = string | Split;
export type Workbench = {
  panes: Readonly<Record<string, Pane>>;
  splits: SplitNode;
  focusedPaneId: string;
  maximizedPaneId: string | null;
  closedTabs: readonly Tab[];
};

export type Rect = { x: number; y: number; width: number; height: number };
export type Edges = { top: boolean; left: boolean; right: boolean };
export type PanePlacement = { id: string; rect: Rect; edges: Edges };
export type SplitPlacement = { split: Split; rect: Rect };
export type Placements = { panes: PanePlacement[]; splits: SplitPlacement[] };

export type Destination = { paneId?: string; beside?: string };
export type Inventory = {
  mainId: string | null;
  terminalIds: readonly string[];
  sideIds: readonly string[];
  sessionIds: ReadonlySet<string>;
};

export const minimumPane = { row: 240, column: 120 } as const;

const closedTabLimit = 20;

export function tabId(tab: Tab): string {
  switch (tab.kind) {
    case "chat":
      return tab.sessionId === null ? "chat" : `chat:${tab.sessionId}`;
    case "terminal":
      return `terminal:${tab.terminalId}`;
    case "canvas":
    case "markdown":
      return `${tab.kind}:${tab.artifactId}`;
    default:
      return tab.kind;
  }
}

export function artifactTab(sessionId: string, artifact: Omit<Artifact, "path">): Tab {
  const { artifactId, title, kind } = artifact;
  return { kind: kind === "widget" ? "canvas" : "markdown", sessionId, artifactId, title };
}

export function initialWorkbench(mainId: string | null): Workbench {
  const chat: Tab = { kind: "chat", sessionId: mainId };
  return {
    panes: { "1": { tabs: [chat], activeTab: tabId(chat) } },
    splits: "1",
    focusedPaneId: "1",
    maximizedPaneId: null,
    closedTabs: [],
  };
}

export function paneIds(node: SplitNode): string[] {
  return typeof node === "string" ? [node] : [...paneIds(node.first), ...paneIds(node.second)];
}

export function paneOf(workbench: Workbench, id: string): string | undefined {
  return paneIds(workbench.splits).find((paneId) =>
    workbench.panes[paneId]?.tabs.some((tab) => tabId(tab) === id),
  );
}

export function openTabs(workbench: Workbench): Tab[] {
  return paneIds(workbench.splits).flatMap((paneId) => workbench.panes[paneId]?.tabs ?? []);
}

export function isVisible(workbench: Workbench, id: string): boolean {
  const paneId = paneOf(workbench, id);
  return (
    paneId !== undefined &&
    workbench.panes[paneId]?.activeTab === id &&
    (workbench.maximizedPaneId ?? paneId) === paneId
  );
}

function withPane(workbench: Workbench, paneId: string, pane: Pane): Workbench {
  return { ...workbench, panes: { ...workbench.panes, [paneId]: pane } };
}

function splitIds(node: SplitNode): string[] {
  return typeof node === "string"
    ? []
    : [node.id, ...splitIds(node.first), ...splitIds(node.second)];
}

function unusedId(workbench: Workbench): string {
  const used = [...paneIds(workbench.splits), ...splitIds(workbench.splits)].map(Number);
  return String(Math.max(0, ...used) + 1);
}

function mapNode(node: SplitNode, change: (node: SplitNode) => SplitNode): SplitNode {
  const changed = change(node);
  return changed !== node || typeof node === "string"
    ? changed
    : { ...node, first: mapNode(node.first, change), second: mapNode(node.second, change) };
}

export function focusPane(workbench: Workbench, paneId: string): Workbench {
  return workbench.focusedPaneId === paneId || !workbench.panes[paneId]
    ? workbench
    : { ...workbench, focusedPaneId: paneId };
}

export function activateTab(workbench: Workbench, id: string): Workbench {
  const paneId = paneOf(workbench, id);
  const pane = paneId === undefined ? undefined : workbench.panes[paneId];
  if (paneId === undefined || !pane) {
    return workbench;
  }
  const { focusedPaneId, maximizedPaneId } = workbench;
  if (focusedPaneId === paneId && isVisible(workbench, id)) {
    return workbench;
  }
  return {
    ...withPane(workbench, paneId, { ...pane, activeTab: id }),
    focusedPaneId: paneId,
    maximizedPaneId: maximizedPaneId === paneId ? paneId : null,
  };
}

function detachTab(workbench: Workbench, id: string): Workbench {
  const paneId = paneOf(workbench, id);
  const pane = paneId === undefined ? undefined : workbench.panes[paneId];
  if (paneId === undefined || !pane) {
    return workbench;
  }
  const index = pane.tabs.findIndex((tab) => tabId(tab) === id);
  const tabs = pane.tabs.toSpliced(index, 1);
  const neighbour = tabs[index] ?? tabs.at(-1);
  const activeTab = pane.activeTab === id ? (neighbour ? tabId(neighbour) : null) : pane.activeTab;
  return withPane(workbench, paneId, { tabs, activeTab });
}

function appendTab(workbench: Workbench, paneId: string, tab: Tab): Workbench {
  const pane = workbench.panes[paneId] ?? { tabs: [], activeTab: null };
  return withPane(workbench, paneId, {
    tabs: [...pane.tabs, tab],
    activeTab: pane.activeTab ?? tabId(tab),
  });
}

export function openTab(
  workbench: Workbench,
  tab: Tab,
  { paneId, beside }: Destination = {},
): Workbench {
  const id = tabId(tab);
  const closedTabs = workbench.closedTabs.filter((closed) => tabId(closed) !== id);
  const base = { ...workbench, closedTabs };
  const current = paneOf(base, id);
  if (current !== undefined && (paneId === undefined || paneId === current)) {
    return activateTab(updateTab(base, tab), id);
  }
  if (current !== undefined && paneId !== undefined) {
    return activateTab(appendTab(detachTab(base, id), paneId, tab), id);
  }
  if (beside === undefined) {
    return activateTab(appendTab(base, paneId ?? base.focusedPaneId, tab), id);
  }
  const other = paneIds(base.splits).findLast((candidate) => candidate !== beside);
  if (other !== undefined) {
    return activateTab(appendTab(base, other, tab), id);
  }
  const split = insertPane(base, beside, "row", { tabs: [], activeTab: null });
  return activateTab(appendTab(split, split.focusedPaneId, tab), id);
}

export function openBeside(workbench: Workbench, sessionId: string, tab: Tab): Workbench {
  const beside = paneOf(workbench, tabId({ kind: "chat", sessionId })) ?? workbench.focusedPaneId;
  return openTab(focusPane(workbench, beside), tab, { beside });
}

export function updateTab(workbench: Workbench, tab: Tab): Workbench {
  const id = tabId(tab);
  const paneId = paneOf(workbench, id);
  const pane = paneId === undefined ? undefined : workbench.panes[paneId];
  return paneId === undefined || !pane
    ? workbench
    : withPane(workbench, paneId, {
        ...pane,
        tabs: pane.tabs.map((existing) => (tabId(existing) === id ? tab : existing)),
      });
}

function insertPane(workbench: Workbench, paneId: string, axis: Axis, pane: Pane): Workbench {
  const id = unusedId(workbench);
  const split = { id: String(Number(id) + 1), axis, ratio: 0.5, first: paneId, second: id };
  return {
    ...withPane(workbench, id, pane),
    splits: mapNode(workbench.splits, (node) => (node === paneId ? split : node)),
    focusedPaneId: id,
    maximizedPaneId: null,
  };
}

export function splitPane(
  workbench: Workbench,
  paneId: string,
  axis: Axis,
  primaryId: string,
): Workbench {
  const pane = workbench.panes[paneId];
  if (!pane) {
    return workbench;
  }
  const moving = pane.tabs.find((tab) => tabId(tab) === pane.activeTab);
  if (!moving || pane.tabs.length < 2 || pane.activeTab === primaryId) {
    return insertPane(workbench, paneId, axis, { tabs: [], activeTab: null });
  }
  return insertPane(detachTab(workbench, tabId(moving)), paneId, axis, {
    tabs: [moving],
    activeTab: tabId(moving),
  });
}

function removePane(
  workbench: Workbench,
  paneId: string,
): { workbench: Workbench; heir: string } | null {
  let heir: string | undefined;
  const splits = mapNode(workbench.splits, (node) => {
    if (typeof node === "string" || (node.first !== paneId && node.second !== paneId)) {
      return node;
    }
    const sibling = node.first === paneId ? node.second : node.first;
    heir = paneIds(sibling)[0];
    return sibling;
  });
  if (heir === undefined) {
    return null;
  }
  const { [paneId]: _removed, ...panes } = workbench.panes;
  const { focusedPaneId, maximizedPaneId } = workbench;
  return {
    heir,
    workbench: {
      ...workbench,
      panes,
      splits,
      focusedPaneId: focusedPaneId === paneId ? heir : focusedPaneId,
      maximizedPaneId: maximizedPaneId === paneId ? null : maximizedPaneId,
    },
  };
}

export function closePane(workbench: Workbench, paneId: string): Workbench {
  const removed = removePane(workbench, paneId);
  return removed === null
    ? workbench
    : (workbench.panes[paneId]?.tabs ?? []).reduce(
        (merged, tab) => appendTab(merged, removed.heir, tab),
        removed.workbench,
      );
}

export function closeTab(workbench: Workbench, id: string, restorable: boolean): Workbench {
  const paneId = paneOf(workbench, id);
  const tab = openTabs(workbench).find((candidate) => tabId(candidate) === id);
  if (paneId === undefined || !tab) {
    return workbench;
  }
  const detached = detachTab(workbench, id);
  const emptied = detached.panes[paneId]?.tabs.length === 0;
  const remaining = (emptied && removePane(detached, paneId)?.workbench) || detached;
  return restorable
    ? { ...remaining, closedTabs: [tab, ...remaining.closedTabs].slice(0, closedTabLimit) }
    : remaining;
}

export function resizeSplit(workbench: Workbench, splitId: string, ratio: number): Workbench {
  return {
    ...workbench,
    splits: mapNode(workbench.splits, (node) =>
      typeof node !== "string" && node.id === splitId ? { ...node, ratio } : node,
    ),
  };
}

export function toggleMaximized(workbench: Workbench, paneId: string): Workbench {
  return {
    ...workbench,
    focusedPaneId: paneId,
    maximizedPaneId: workbench.maximizedPaneId === null ? paneId : null,
  };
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

function minimumExtent(node: SplitNode, axis: Axis): number {
  if (typeof node === "string") {
    return minimumPane[axis];
  }
  const first = minimumExtent(node.first, axis);
  const second = minimumExtent(node.second, axis);
  return node.axis === axis ? first + second : Math.max(first, second);
}

export function clampRatio({ axis, first, second }: Split, extent: number, ratio: number): number {
  const lowest = minimumExtent(first, axis) / extent;
  const highest = 1 - minimumExtent(second, axis) / extent;
  return lowest > highest ? 0.5 : Math.min(Math.max(ratio, lowest), highest);
}

function survives(tab: Tab, { mainId, terminalIds, sessionIds }: Inventory): boolean {
  switch (tab.kind) {
    case "terminal":
      return terminalIds.includes(tab.terminalId);
    case "chat":
      return tab.sessionId === mainId || sessionIds.has(tab.sessionId ?? "");
    default:
      return true;
  }
}

export function reconcile(stored: Workbench | undefined, inventory: Inventory): Workbench {
  let workbench = stored ?? initialWorkbench(inventory.mainId);
  for (const tab of openTabs(workbench)) {
    if (!survives(tab, inventory)) {
      workbench = closeTab(workbench, tabId(tab), false);
    }
  }
  const [firstPane = workbench.focusedPaneId] = paneIds(workbench.splits);
  for (const terminalId of inventory.terminalIds) {
    if (paneOf(workbench, `terminal:${terminalId}`) === undefined) {
      workbench = appendTab(workbench, firstPane, { kind: "terminal", terminalId });
    }
  }
  const sides = inventory.sideIds.map((sessionId): Tab => ({ kind: "chat", sessionId }));
  const known = new Set([...openTabs(workbench), ...workbench.closedTabs].map(tabId));
  return {
    ...workbench,
    closedTabs: [
      ...workbench.closedTabs.filter((tab) => survives(tab, inventory)),
      ...sides.filter((tab) => !known.has(tabId(tab))),
    ],
  };
}
