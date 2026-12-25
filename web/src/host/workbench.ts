import { createContext, use, useMemo } from "react";

import { useDaemonState } from "../client/context";
import type { DaemonClient } from "../client/daemon";
import type { State } from "../state/reducer";
import {
  closeTab,
  openTab,
  openTabs,
  reconcile,
  tabId,
  type Destination,
  type Inventory,
  type Tab,
  type Workbench,
} from "../state/workbench";
import { paneRenderer } from "./panes";

type Sources = Pick<State, "sessions" | "terminals">;

const closingTerminals = new Set<string>();

function inventory({ sessions, terminals }: Sources, mainId: string | null): Inventory {
  const children = Object.values(sessions).filter(
    ({ parentId, lifecycle }) => mainId !== null && parentId === mainId && lifecycle !== "archived",
  );
  const family = new Set([mainId, ...children.map(({ id }) => id)]);
  return {
    mainId,
    terminalIds: Object.values(terminals)
      .filter(({ id, sessionId }) => family.has(sessionId) && !closingTerminals.has(id))
      .toSorted((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
      .map(({ id }) => id),
    sideIds: children.filter(({ kind }) => kind === "side").map(({ id }) => id),
    sessionIds: new Set(children.map(({ id }) => id)),
  };
}

function preferenceKey(mainId: string | null): string {
  return `workbench:${mainId ?? "new"}`;
}

export class WorkbenchController {
  readonly daemon: DaemonClient;
  readonly mainId: string | null;

  constructor(daemon: DaemonClient, mainId: string | null) {
    this.daemon = daemon;
    this.mainId = mainId;
  }

  read(): Workbench {
    const state = this.daemon.getState();
    const stored = state.preferences[preferenceKey(this.mainId)] as Workbench | undefined;
    return reconcile(stored, inventory(state, this.mainId));
  }

  readonly edit = (change: (workbench: Workbench) => Workbench): void => {
    const workbench = this.read();
    const changed = change(workbench);
    if (changed !== workbench) {
      this.daemon.savePreference(preferenceKey(this.mainId), changed);
    }
  };

  readonly open = (tab: Tab, destination?: Destination): void => {
    this.edit((workbench) => openTab(workbench, tab, destination));
  };

  readonly openSettings = (): void => this.open({ kind: "settings" });

  readonly close = async (id: string): Promise<void> => {
    const tab = openTabs(this.read()).find((candidate) => tabId(candidate) === id);
    if (!tab || !this.isClosable(tab)) {
      return;
    }
    const { closing, close } = paneRenderer(tab.kind);
    if (tab.kind === "terminal") {
      closingTerminals.add(tab.terminalId);
    }
    this.edit((workbench) => closeTab(workbench, id, closing === "restorable"));
    if (close && !(await close(this.daemon, tab)) && tab.kind === "terminal") {
      closingTerminals.delete(tab.terminalId);
      this.open(tab);
    }
  };

  readonly closeActiveTab = (): void => {
    const { panes, focusedPaneId } = this.read();
    const active = panes[focusedPaneId]?.activeTab;
    if (active) {
      void this.close(active);
    }
  };

  isClosable(tab: Tab): boolean {
    return (
      paneRenderer(tab.kind).closing !== "never" &&
      !(tab.kind === "chat" && tab.sessionId === this.mainId)
    );
  }

  readonly newTerminal = async (): Promise<void> => {
    const { mainId } = this;
    if (mainId === null) {
      return;
    }
    const paneId = this.read().focusedPaneId;
    await this.#openCreated(paneId, async () => {
      const terminal = await this.daemon.createTerminal(mainId);
      return { kind: "terminal", terminalId: terminal.id };
    });
  };

  readonly newSideChat = async (): Promise<void> => {
    const main = this.daemon.getState().sessions[this.mainId ?? ""];
    if (!main) {
      return;
    }
    const paneId = this.read().focusedPaneId;
    await this.#openCreated(paneId, async () => {
      const side = await this.daemon.createSession({
        kind: "side",
        parentId: main.id,
        target: main.target,
      });
      return { kind: "chat", sessionId: side.id };
    });
  };

  async #openCreated(paneId: string, create: () => Promise<Tab>): Promise<void> {
    try {
      const tab = await create();
      this.open(tab, this.read().panes[paneId] ? { paneId } : undefined);
    } catch (error) {
      this.daemon.report(error);
    }
  }
}

export function useWorkbench(controller: WorkbenchController): Workbench {
  const { mainId } = controller;
  const stored = useDaemonState((state) => state.preferences[preferenceKey(mainId)]) as
    | Workbench
    | undefined;
  const sessions = useDaemonState((state) => state.sessions);
  const terminals = useDaemonState((state) => state.terminals);
  return useMemo(
    () => reconcile(stored, inventory({ sessions, terminals }, mainId)),
    [stored, sessions, terminals, mainId],
  );
}

export const WorkbenchContext = createContext<WorkbenchController | null>(null);

export function useWorkbenchController(): WorkbenchController {
  const controller = use(WorkbenchContext);
  if (!controller) {
    throw new Error("missing WorkbenchContext");
  }
  return controller;
}
