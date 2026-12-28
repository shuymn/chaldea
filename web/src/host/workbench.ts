import { createContext, use, useMemo } from "react";

import { useDaemonState } from "../client/context";
import type { DaemonClient } from "../client/daemon";
import { readMessage, sessionDraftKey } from "../state/message";
import type { State } from "../state/reducer";
import { descendantsOf, isUntouched } from "../state/sessions";
import {
  closePane,
  closeTab,
  openBeside,
  openTab,
  openTabs,
  placeTab,
  reconcile,
  shownSession,
  stageTab,
  tabId,
  updateTab,
  type ChildKind,
  type Destination,
  type Inventory,
  type Placement,
  type Tab,
  type Workbench,
} from "../state/workbench";
import { paneRenderer } from "./panes";
import { isMobile, useMobile } from "./posture";
import { surfaceKey } from "./surface";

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
    sessionIds: new Set(descendants.map(({ id }) => id)),
  };
}

function preferenceKey(mainId: string | null, mobile = isMobile()): string {
  return surfaceKey(`workbench:${mainId ?? "new"}`, mobile);
}

export class WorkbenchController {
  readonly daemon: DaemonClient;
  readonly mainId: string | null;

  constructor(daemon: DaemonClient, mainId: string | null) {
    this.daemon = daemon;
    this.mainId = mainId;
  }

  get root(): Tab {
    return { kind: "chat", sessionId: this.mainId };
  }

  stage(): Tab {
    return stageTab(this.read(), inventory(this.daemon.getState(), this.mainId));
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

  readonly openChat = (sessionId: string): void => {
    const side = this.daemon.getState().sessions[sessionId]?.kind === "side";
    this.open(
      side ? { kind: "side-chats", openSessionId: sessionId } : { kind: "chat", sessionId },
    );
  };

  readonly close = async (id: string): Promise<void> => {
    const tabs = openTabs(this.read());
    const tab = tabs.find((candidate) => tabId(candidate) === id);
    if (!tab || !this.isClosable(tab)) {
      return;
    }
    const shown = shownSession(tab);
    const shownOnce = tabs.filter((other) => shownSession(other) === shown).length === 1;
    if (shown !== null && shownOnce && (await this.#isUntouched(shown))) {
      this.edit((workbench) => closeTab(workbench, id));
      if (!(await this.#discard(shown))) {
        this.open(tab);
      }
      return;
    }
    const { close } = paneRenderer(tab.kind);
    if (tab.kind === "terminal") {
      closingTerminals.add(tab.terminalId);
    }
    this.edit((workbench) => closeTab(workbench, id));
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

  #isOpenElsewhere(sessionId: string): boolean {
    const { preferences } = this.daemon.getState();
    const stored = preferences[preferenceKey(this.mainId, !isMobile())] as Workbench | undefined;
    return stored !== undefined && openTabs(stored).some((tab) => shownSession(tab) === sessionId);
  }

  async #discard(sessionId: string): Promise<boolean> {
    if (this.#isOpenElsewhere(sessionId)) {
      return true;
    }
    discardedSessions.add(sessionId);
    const archived = { sessionId, lifecycle: "archived" };
    const discarded = await this.daemon.attempt("session.lifecycle.set", archived);
    if (!discarded) {
      discardedSessions.delete(sessionId);
    }
    return discarded;
  }

  readonly closeActiveTab = (): void => {
    const { panes, focusedPaneId } = this.read();
    const active = panes[focusedPaneId]?.activeTab;
    if (active) {
      void this.close(active);
    } else {
      this.edit((workbench) => closePane(workbench, focusedPaneId));
    }
  };

  canCloseActiveTab(): boolean {
    const { panes, focusedPaneId, splits } = this.read();
    const pane = panes[focusedPaneId];
    const active = pane?.tabs.find((tab) => tabId(tab) === pane.activeTab);
    return active ? this.isClosable(active) : typeof splits !== "string";
  }

  isRoot(tab: Tab): boolean {
    return tab.kind === "chat" && tab.sessionId === this.mainId;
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
      });
      return { kind: "side-chats", openSessionId: side.id };
    });
  };

  readonly showChild = async (kind: ChildKind, sessionId: string | null): Promise<void> => {
    await this.#leaving(() =>
      this.edit((workbench) => updateTab(workbench, { kind, openSessionId: sessionId })),
    );
  };

  async visit(move: () => unknown): Promise<void> {
    const left = shownSession(this.stage());
    const isShown = () => shownSession(this.stage()) === left;
    await move();
    if (left !== null && !isShown() && (await this.#isUntouched(left)) && !isShown()) {
      this.edit((workbench) =>
        openTabs(workbench)
          .filter((tab) => shownSession(tab) === left)
          .reduce((kept, tab) => closeTab(kept, tabId(tab)), workbench),
      );
      await this.#discard(left);
    }
  }

  async #leaving(move: () => void): Promise<void> {
    const shown = () => new Set(openTabs(this.read()).map(shownSession));
    const left = shown();
    move();
    const remaining = shown();
    for (const sessionId of left) {
      if (sessionId !== null && !remaining.has(sessionId) && (await this.#isUntouched(sessionId))) {
        await this.#discard(sessionId);
      }
    }
  }

  #focusedPane(): Placement {
    return { id: this.read().focusedPaneId, zone: "center" };
  }

  async #openCreated(placement: Placement, create: () => Promise<Tab>): Promise<void> {
    try {
      const tab = await create();
      await this.#leaving(() => this.place(tab, placement));
    } catch (error) {
      this.daemon.report(error);
    }
  }
}

export function showBeside(workbench: Workbench, sessionId: string, tab: Tab): Workbench {
  return isMobile() ? openTab(workbench, tab) : openBeside(workbench, sessionId, tab);
}

export type OpenWorkbench = {
  controller: WorkbenchController;
  workbench: Workbench;
  stage: Tab;
};

export function useWorkbenches(controllers: readonly WorkbenchController[]): OpenWorkbench[] {
  const preferences = useDaemonState((state) => state.preferences);
  const sessions = useDaemonState((state) => state.sessions);
  const terminals = useDaemonState((state) => state.terminals);
  const mobile = useMobile();
  return useMemo(
    () =>
      controllers.map((controller) => {
        const { mainId } = controller;
        const stored = preferences[preferenceKey(mainId, mobile)] as Workbench | undefined;
        const present = inventory({ sessions, terminals }, mainId);
        const workbench = reconcile(stored, present);
        return { controller, workbench, stage: stageTab(workbench, present) };
      }),
    [controllers, preferences, sessions, terminals, mobile],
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
