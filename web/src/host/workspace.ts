import { createContext, use, useMemo, useSyncExternalStore } from "react";

import { useDaemonState } from "../client/context";
import type { DaemonClient } from "../client/daemon";
import { historyEntry, parseRoute, writeRoute } from "../client/route";
import type { Session } from "../state/protocol";
import type { Placement } from "../state/workbench";
import {
  closeSlot,
  fillSlot,
  focusedSession,
  focusSlot,
  initialWorkspace,
  isSplit,
  placeSession,
  reconcileWorkspace,
  showSession,
  slotOf,
  type SessionState,
  type Slot,
  type WorkspaceLayout,
} from "../state/workspace";
import { WorkbenchController } from "./workbench";

export const workspacePreference = "workspace:slots";

type SessionMap = Readonly<Record<string, Session>>;

function stateOf(sessions: SessionMap, sessionId: string): SessionState {
  const session = sessions[sessionId];
  if (!session) {
    return "missing";
  }
  return session.lifecycle === "archived" ? "archived" : "live";
}

function reconciled(layout: WorkspaceLayout, sessions: SessionMap): WorkspaceLayout {
  return reconcileWorkspace(layout, (sessionId) => stateOf(sessions, sessionId));
}

export class WorkspaceController {
  readonly daemon: DaemonClient;
  #layout: WorkspaceLayout;
  #route: string | null | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #controllers = new Map<string | null, WorkbenchController>();

  constructor(daemon: DaemonClient) {
    this.daemon = daemon;
    const { hash } = window.location;
    const route = parseRoute(hash);
    const known = route === null || daemon.getState().sessions[route] !== undefined;
    this.#route = known ? route : undefined;
    const slot = this.#slot(known ? route : null);
    const stored = (historyEntry().workspace ??
      daemon.getState().preferences[workspacePreference]) as WorkspaceLayout | undefined;
    const restored = stored && reconciled(stored, daemon.getState().sessions);
    const kept =
      restored &&
      (hash === "" ? isSplit(restored) : slotOf(restored, slot.sessionId) !== undefined);
    this.#layout = !kept
      ? initialWorkspace(slot)
      : hash === ""
        ? restored
        : showSession(restored, slot);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly stored = (): WorkspaceLayout => this.#layout;

  read(): WorkspaceLayout {
    return reconciled(this.#layout, this.daemon.getState().sessions);
  }

  workbench(sessionId: string | null): WorkbenchController {
    const existing = this.#controllers.get(sessionId);
    if (existing) {
      return existing;
    }
    const controller = new WorkbenchController(this.daemon, sessionId);
    this.#controllers.set(sessionId, controller);
    return controller;
  }

  focused(): WorkbenchController {
    return this.workbench(focusedSession(this.read()));
  }

  showing(sessionId: string): WorkbenchController {
    const { sessions } = this.daemon.getState();
    const layout = this.read();
    for (let id: string | undefined = sessionId; id; id = sessions[id]?.parentId) {
      if (slotOf(layout, id) !== undefined) {
        return this.workbench(id);
      }
    }
    return this.focused();
  }

  readonly show = (sessionId: string | null): void => {
    this.edit((layout) => showSession(layout, this.#slot(sessionId)), "push");
  };

  readonly newSession = (): void => {
    this.workbench(null).open({ kind: "chat", sessionId: null });
    this.show(null);
  };

  readonly created = (sessionId: string): void => {
    this.edit((layout) => {
      const slotId = slotOf(layout, null);
      return slotId === undefined ? layout : fillSlot(layout, slotId, { sessionId });
    }, "push");
  };

  readonly place = (sessionId: string | null, placement: Placement): void => {
    this.edit((layout) => placeSession(layout, this.#slot(sessionId), placement), "push");
  };

  readonly focus = (slotId: string): void => {
    this.edit((layout) => focusSlot(layout, slotId));
  };

  readonly close = (slotId: string): void => {
    this.edit((layout) => closeSlot(layout, slotId));
  };

  readonly closeActiveTab = (): void => {
    const layout = this.read();
    if (isSplit(layout) && this.focused().showsRoot()) {
      this.close(layout.focusedSlotId);
    } else {
      this.focused().closeActiveTab();
    }
  };

  readonly edit = (
    change: (layout: WorkspaceLayout) => WorkspaceLayout,
    method: "push" | "replace" = "replace",
  ): void => {
    const layout = this.read();
    const changed = change(layout);
    if (changed === layout) {
      return;
    }
    this.#layout = changed;
    this.daemon.savePreference(workspacePreference, changed);
    this.#syncRoute(method);
    for (const listener of this.#listeners) {
      listener();
    }
  };

  follow(route: string | null): void {
    if (route !== this.#route) {
      this.#route = route;
      this.edit((layout) => showSession(layout, this.#slot(route)));
    }
  }

  reveal(sessionId: string | null): void {
    if (sessionId === focusedSession(this.read())) {
      this.#syncRoute("replace");
    }
  }

  #syncRoute(method: "push" | "replace"): void {
    const layout = this.read();
    this.#route = focusedSession(layout);
    writeRoute(this.#route, { workspace: layout }, method);
  }

  #slot(sessionId: string | null): Slot {
    const { sessions } = this.daemon.getState();
    return sessionId !== null && stateOf(sessions, sessionId) === "archived"
      ? { sessionId, archived: true }
      : { sessionId };
  }
}

export function useWorkspace(controller: WorkspaceController): WorkspaceLayout {
  const stored = useSyncExternalStore(controller.subscribe, controller.stored);
  const sessions = useDaemonState((state) => state.sessions);
  return useMemo(() => reconciled(stored, sessions), [stored, sessions]);
}

export const WorkspaceContext = createContext<WorkspaceController | null>(null);

export function useWorkspaceController(): WorkspaceController {
  const controller = use(WorkspaceContext);
  if (!controller) {
    throw new Error("missing WorkspaceContext");
  }
  return controller;
}
