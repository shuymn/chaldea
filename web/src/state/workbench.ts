import type { FileReference } from "./files";
import type { Artifact } from "./protocol";
import { insertLeaf, leafIds, removeLeaf, withRatio, type Side, type SplitNode } from "./splits";

type ArtifactSource = { sessionId: string; artifactId: string; title: string };
export type ChildKind = "subagents" | "side-chats";
export type Tab =
  | { kind: "chat"; sessionId: string | null }
  | { kind: "terminal"; terminalId: string }
  | { kind: "artifacts" }
  | { kind: ChildKind; openSessionId: string | null }
  | ({ kind: "file"; sessionId: string } & FileReference)
  | ({ kind: "canvas" } & ArtifactSource)
  | ({ kind: "markdown" } & ArtifactSource);
export type TabKind = Tab["kind"];
export type TabOf<K extends TabKind> = Extract<Tab, { kind: K }>;

export type Pane = { tabs: readonly Tab[]; activeTab: string | null };
export type Workbench = {
  panes: Readonly<Record<string, Pane>>;
  splits: SplitNode;
  focusedPaneId: string;
  maximizedPaneId: string | null;
};

export type Zone = Side | "center";
export type Placement = { id: string; zone: Zone };
export type Destination = { paneId?: string; beside?: string };
export type Inventory = {
  mainId: string | null;
  terminalIds: readonly string[];
  sessionIds: ReadonlySet<string>;
};

const tabKinds: Readonly<Record<TabKind, true>> = {
  chat: true,
  terminal: true,
  subagents: true,
  "side-chats": true,
  artifacts: true,
  canvas: true,
  markdown: true,
  file: true,
};

export function tabId(tab: Tab): string {
  switch (tab.kind) {
    case "chat":
      return tab.sessionId === null ? "chat" : `chat:${tab.sessionId}`;
    case "terminal":
      return `terminal:${tab.terminalId}`;
    case "canvas":
    case "markdown":
      return `${tab.kind}:${tab.artifactId}`;
    case "file":
      return `file:${tab.sessionId}:${tab.path}`;
    default:
      return tab.kind;
  }
}

export function artifactTab(
  sessionId: string,
  artifact: Omit<Artifact, "path" | "sessionId">,
): Tab {
  const { artifactId, title, kind } = artifact;
  return { kind: kind === "widget" ? "canvas" : "markdown", sessionId, artifactId, title };
}

export function shownSession(tab: Tab): string | null {
  return tab.kind === "chat" ? tab.sessionId : "openSessionId" in tab ? tab.openSessionId : null;
}

export function initialWorkbench(mainId: string | null): Workbench {
  const chat: Tab = { kind: "chat", sessionId: mainId };
  return {
    panes: { "1": { tabs: [chat], activeTab: tabId(chat) } },
    splits: "1",
    focusedPaneId: "1",
    maximizedPaneId: null,
  };
}

export function paneOf(workbench: Workbench, id: string): string | undefined {
  return leafIds(workbench.splits).find((paneId) =>
    workbench.panes[paneId]?.tabs.some((tab) => tabId(tab) === id),
  );
}

export function openTabs(workbench: Workbench): Tab[] {
  return leafIds(workbench.splits).flatMap((paneId) => workbench.panes[paneId]?.tabs ?? []);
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
  const current = paneOf(workbench, id);
  if (current !== undefined && (paneId === undefined || paneId === current)) {
    return activateTab(updateTab(workbench, tab), id);
  }
  if (current !== undefined && paneId !== undefined) {
    return activateTab(appendTab(detachTab(workbench, id), paneId, tab), id);
  }
  if (beside === undefined) {
    return activateTab(appendTab(workbench, paneId ?? workbench.focusedPaneId, tab), id);
  }
  const other = leafIds(workbench.splits).findLast((candidate) => candidate !== beside);
  if (other !== undefined) {
    return activateTab(appendTab(workbench, other, tab), id);
  }
  const split = insertPane(workbench, beside, "right", { tabs: [], activeTab: null });
  return activateTab(appendTab(split, split.focusedPaneId, tab), id);
}

export function openBeside(workbench: Workbench, sessionId: string, tab: Tab): Workbench {
  const beside = paneOf(workbench, tabId({ kind: "chat", sessionId })) ?? workbench.focusedPaneId;
  return openTab(focusPane(workbench, beside), tab, { beside });
}

function sameTab(a: Tab, b: Tab): boolean {
  const left: Readonly<Record<string, unknown>> = a;
  const right: Readonly<Record<string, unknown>> = b;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(
    (key) => left[key] === right[key],
  );
}

export function updateTab(workbench: Workbench, tab: Tab): Workbench {
  const id = tabId(tab);
  const paneId = paneOf(workbench, id);
  const pane = paneId === undefined ? undefined : workbench.panes[paneId];
  const existing = pane?.tabs.find((candidate) => tabId(candidate) === id);
  return paneId === undefined || !pane || !existing || sameTab(existing, tab)
    ? workbench
    : withPane(workbench, paneId, {
        ...pane,
        tabs: pane.tabs.map((candidate) => (candidate === existing ? tab : candidate)),
      });
}

function insertPane(workbench: Workbench, beside: string, side: Side, pane: Pane): Workbench {
  const { splits, id } = insertLeaf(workbench.splits, beside, side);
  return { ...withPane(workbench, id, pane), splits, focusedPaneId: id, maximizedPaneId: null };
}

export function splitPane(
  workbench: Workbench,
  paneId: string,
  side: Side,
  primaryId: string,
): Workbench {
  const pane = workbench.panes[paneId];
  if (!pane) {
    return workbench;
  }
  const moving = pane.tabs.find((tab) => tabId(tab) === pane.activeTab);
  if (!moving || pane.tabs.length < 2 || pane.activeTab === primaryId) {
    return insertPane(workbench, paneId, side, { tabs: [], activeTab: null });
  }
  return insertPane(detachTab(workbench, tabId(moving)), paneId, side, {
    tabs: [moving],
    activeTab: tabId(moving),
  });
}

function removePane(
  workbench: Workbench,
  paneId: string,
): { workbench: Workbench; heir: string } | null {
  const removed = removeLeaf(workbench.splits, paneId);
  if (removed === null) {
    return null;
  }
  const { splits, heir } = removed;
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

function collapsed(workbench: Workbench, paneId: string): Workbench {
  const emptied = workbench.panes[paneId]?.tabs.length === 0;
  return (emptied && removePane(workbench, paneId)?.workbench) || workbench;
}

export function takesTab(workbench: Workbench, tab: Tab, { id: paneId, zone }: Placement): boolean {
  const pane = workbench.panes[paneId];
  const inside = paneOf(workbench, tabId(tab)) === paneId;
  return pane !== undefined && !(inside && (zone === "center" || pane.tabs.length === 1));
}

export function placeTab(workbench: Workbench, tab: Tab, placement: Placement): Workbench {
  const { id: paneId, zone } = placement;
  const id = tabId(tab);
  if (!takesTab(workbench, tab, placement)) {
    return openTab(workbench, tab);
  }
  const source = paneOf(workbench, id);
  const detached = detachTab(workbench, id);
  const placed =
    zone === "center"
      ? activateTab(appendTab(detached, paneId, tab), id)
      : insertPane(detached, paneId, zone, { tabs: [tab], activeTab: id });
  return source === undefined ? placed : collapsed(placed, source);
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

export function closeTab(workbench: Workbench, id: string): Workbench {
  const paneId = paneOf(workbench, id);
  return paneId === undefined ? workbench : collapsed(detachTab(workbench, id), paneId);
}

export function resizeSplit(workbench: Workbench, splitId: string, ratio: number): Workbench {
  return { ...workbench, splits: withRatio(workbench.splits, splitId, ratio) };
}

export function toggleMaximized(workbench: Workbench, paneId: string): Workbench {
  return {
    ...workbench,
    focusedPaneId: paneId,
    maximizedPaneId: workbench.maximizedPaneId === null ? paneId : null,
  };
}

function survives(tab: Tab, { mainId, terminalIds, sessionIds }: Inventory): boolean {
  switch (tab.kind) {
    case "terminal":
      return terminalIds.includes(tab.terminalId);
    case "chat":
    case "file":
      return tab.sessionId === mainId || sessionIds.has(tab.sessionId ?? "");
    default:
      return Object.hasOwn(tabKinds, tab.kind);
  }
}

export function reconcile(stored: Workbench | undefined, inventory: Inventory): Workbench {
  const { panes, splits, focusedPaneId, maximizedPaneId } =
    stored ?? initialWorkbench(inventory.mainId);
  let workbench: Workbench = { panes, splits, focusedPaneId, maximizedPaneId };
  for (const tab of openTabs(workbench)) {
    if (!survives(tab, inventory)) {
      workbench = closeTab(workbench, tabId(tab));
    }
  }
  const [firstPane = workbench.focusedPaneId] = leafIds(workbench.splits);
  for (const terminalId of inventory.terminalIds) {
    if (paneOf(workbench, `terminal:${terminalId}`) === undefined) {
      workbench = appendTab(workbench, firstPane, { kind: "terminal", terminalId });
    }
  }
  return workbench;
}

export function stageTab(
  { panes, focusedPaneId }: Workbench,
  { mainId, sessionIds }: Pick<Inventory, "mainId" | "sessionIds">,
): Tab {
  const pane = panes[focusedPaneId];
  const active = pane?.tabs.find((tab) => tabId(tab) === pane.activeTab);
  const listing =
    active === undefined ||
    active.kind === "artifacts" ||
    ("openSessionId" in active && !sessionIds.has(active.openSessionId ?? ""));
  return listing ? { kind: "chat", sessionId: mainId } : active;
}
