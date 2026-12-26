import { createContext, use, useMemo } from "react";

import { useDaemonState } from "../client/context";
import type { DaemonClient } from "../client/daemon";
import { readMessage, sessionDraftKey } from "../state/message";
import type { State } from "../state/reducer";
import { descendantsOf, isUntouched } from "../state/sessions";
import {
  closeTab,
  isRestorable,
  openTab,
  openTabs,
  placeTab,
  reconcile,
  tabId,
  type Destination,
  type Inventory,
  type Placement,
  type Tab,
  type Workbench,
} from "../state/workbench";
import { paneRenderer } from "./panes";

type Sources = Pick<State, "sessions" | "terminals">;

const closingTerminals = new Set<string>();
const discardedSessions = new Set<string>();

function inventory({ sessions, terminals }: Sources, mainId: string | null): Inventory {
  const descendants = descendantsOf(sessions, mainId).filter(
    ({ id, lifecycle }) => lifecycle !== "archived" && !discardedSessions.has(id),
  );
  const family = new Set([mainId, ...descendants.map(({ id }) => id)]);
  return {
    mainId,
    terminalIds: Object.values(terminals)
      .filter(({ id, sessionId }) => family.has(sessionId) && !closingTerminals.has(id))
      .toSorted((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
      .map(({ id }) => id),
    sideIds: new Set(
      descendants
        .filter(({ kind, lifecycle }) => kind === "side" && lifecycle === "active")
        .map(({ id }) => id),
    ),
    sessionIds: new Set(descendants.map(({ id }) => id)),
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

  readonly close = async (id: string): Promise<void> => {
    const tab = openTabs(this.read()).find((candidate) => tabId(candidate) === id);
    if (!tab || !this.isClosable(tab)) {
      return;
    }
    if (tab.kind === "chat" && tab.sessionId !== null && (await this.#isUntouched(tab.sessionId))) {
      await this.#discard(tab, tab.sessionId);
      return;
    }
    const { close } = paneRenderer(tab.kind);
    const restorable = isRestorable(tab, inventory(this.daemon.getState(), this.mainId));
    if (tab.kind === "terminal") {
      closingTerminals.add(tab.terminalId);
    }
    this.edit((workbench) => closeTab(workbench, id, restorable));
    if (close && !(await close(this.daemon, tab)) && tab.kind === "terminal") {
      closingTerminals.delete(tab.terminalId);
      this.open(tab);
    }
  };

  async #isUntouched(sessionId: string): Promise<boolean> {
    if (this.daemon.getState().sessions[sessionId]?.kind !== "side") {
      return false;
    }
    await this.daemon.ensureTranscript(sessionId);
    const { sessions, transcripts, queues, drafts } = this.daemon.getState();
    return isUntouched(sessions[sessionId], {
      transcript: transcripts[sessionId],
      queue: queues[sessionId],
      draft: readMessage(drafts[sessionDraftKey(sessionId)]),
    });
  }

  async #discard(tab: Tab, sessionId: string): Promise<void> {
    discardedSessions.add(sessionId);
    this.edit((workbench) => closeTab(workbench, tabId(tab), false));
    const archived = { sessionId, lifecycle: "archived" };
    if (!(await this.daemon.attempt("session.lifecycle.set", archived))) {
      discardedSessions.delete(sessionId);
      this.open(tab);
    }
  }

  readonly closeActiveTab = (): void => {
    const { panes, focusedPaneId } = this.read();
    const active = panes[focusedPaneId]?.activeTab;
    if (active) {
      void this.close(active);
    }
  };

  isRoot(tab: Tab): boolean {
    return tab.kind === "chat" && tab.sessionId === this.mainId;
  }

  showsRoot(): boolean {
    const { panes, focusedPaneId } = this.read();
    return panes[focusedPaneId]?.activeTab === tabId({ kind: "chat", sessionId: this.mainId });
  }

  isClosable(tab: Tab): boolean {
    return !this.isRoot(tab);
  }

  readonly place = (tab: Tab, placement: Placement): void => {
    this.edit((workbench) => placeTab(workbench, tab, placement));
  };

  readonly newTerminal = async (placement = this.#focusedPane()): Promise<void> => {
    const { mainId } = this;
    if (mainId === null) {
      return;
    }
    await this.#openCreated(placement, async () => {
      const terminal = await this.daemon.createTerminal(mainId);
      return { kind: "terminal", terminalId: terminal.id };
    });
  };

  readonly newSideChat = async (placement = this.#focusedPane()): Promise<void> => {
    const main = this.daemon.getState().sessions[this.mainId ?? ""];
    if (!main) {
      return;
    }
    await this.#openCreated(placement, async () => {
      const side = await this.daemon.createSession({
        kind: "side",
        parentId: main.id,
        target: main.target,
      });
      return { kind: "chat", sessionId: side.id };
    });
  };

  #focusedPane(): Placement {
    return { id: this.read().focusedPaneId, zone: "center" };
  }

  async #openCreated(placement: Placement, create: () => Promise<Tab>): Promise<void> {
    try {
      this.place(await create(), placement);
    } catch (error) {
      this.daemon.report(error);
    }
  }
}

export type OpenWorkbench = { controller: WorkbenchController; workbench: Workbench };

export function useWorkbenches(controllers: readonly WorkbenchController[]): OpenWorkbench[] {
  const preferences = useDaemonState((state) => state.preferences);
  const sessions = useDaemonState((state) => state.sessions);
  const terminals = useDaemonState((state) => state.terminals);
  return useMemo(
    () =>
      controllers.map((controller) => {
        const { mainId } = controller;
        const stored = preferences[preferenceKey(mainId)] as Workbench | undefined;
        return {
          controller,
          workbench: reconcile(stored, inventory({ sessions, terminals }, mainId)),
        };
      }),
    [controllers, preferences, sessions, terminals],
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
