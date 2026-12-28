import { createContext, use, useMemo, useSyncExternalStore } from "react";

import { useDaemonState } from "../client/context";
import type { DaemonClient } from "../client/daemon";
import { historyEntry, parseRoute, writeRoute } from "../client/route";
import { lineageOf, rootOf, type SessionMap } from "../state/sessions";
import { minimumExtent, type LeafExtent } from "../state/splits";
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
import { onPosture } from "./posture";
import { surfaceKey } from "./surface";
import { WorkbenchController } from "./workbench";

const workspacePreference = "workspace:slots";

function stateOf(sessions: SessionMap, sessionId: string): SessionState {
  const session = sessions[sessionId];
  if (!session || rootOf(sessions, sessionId) !== sessionId) {
    return "missing";
  }
  return session.lifecycle === "archived" ? "archived" : "live";
}

function reconciled(layout: WorkspaceLayout, sessions: SessionMap): WorkspaceLayout {
  return reconcileWorkspace(layout, (sessionId) => stateOf(sessions, sessionId));
}

export class WorkspaceController {
  readonly daemon: DaemonClient;
  readonly #layouts = new Map<string, WorkspaceLayout>();
  #route: string | null | undefined;
  #settingsOpen = false;
  readonly #listeners = new Set<() => void>();
  readonly #controllers = new Map<string | null, WorkbenchController>();

  constructor(daemon: DaemonClient) {
    this.daemon = daemon;
    const { hash } = window.location;
    const route = parseRoute(hash);
    const { sessions } = daemon.getState();
    const known = route === null || sessions[route] !== undefined;
    const root = known && route !== null ? rootOf(sessions, route) : null;
    this.#route = root === route ? route : undefined;
    const slot = this.#slot(root);
    const key = surfaceKey(workspacePreference);
    const restored = this.#restored(key, historyEntry()[key]);
    const kept =
      restored &&
      (hash === "" ? isSplit(restored) : slotOf(restored, slot.sessionId) !== undefined);
    this.#layouts.set(
      key,
      !kept ? initialWorkspace(slot) : hash === "" ? restored : showSession(restored, slot),
    );
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    const stop = onPosture(listener);
    return () => {
      this.#listeners.delete(listener);
      stop();
    };
  };

  readonly stored = (): WorkspaceLayout => {
    const key = surfaceKey(workspacePreference);
    const layout =
      this.#layouts.get(key) ??
      this.#restored(key) ??
      initialWorkspace(this.#slot(this.#route ?? null));
    this.#layouts.set(key, layout);
    return layout;
  };

  #restored(
    key: string,
    stored = this.daemon.getState().preferences[key],
  ): WorkspaceLayout | undefined {
    return stored === undefined
      ? undefined
      : reconciled(stored as WorkspaceLayout, this.daemon.getState().sessions);
  }

  read(): WorkspaceLayout {
    return reconciled(this.stored(), this.daemon.getState().sessions);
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
    const layout = this.read();
    const shown = lineageOf(this.daemon.getState().sessions, sessionId).find(
      (id) => slotOf(layout, id) !== undefined,
    );
    return shown === undefined ? this.focused() : this.workbench(shown);
  }

  readonly settingsOpen = (): boolean => this.#settingsOpen;

  readonly openSettings = (): void => this.#coverWithSettings(true);

  readonly closeSettings = (): void => this.#coverWithSettings(false);

  readonly toggleSettings = (): void => this.#coverWithSettings(!this.#settingsOpen);

  #coverWithSettings(open: boolean): void {
    if (open !== this.#settingsOpen) {
      this.#settingsOpen = open;
      this.#notify();
    }
  }

  readonly newTerminal = (): void => {
    this.closeSettings();
    void this.focused().newTerminal();
  };

  readonly show = (sessionId: string | null): void => {
    this.closeSettings();
    const slot = this.#rootSlot(sessionId);
    this.edit((layout) => showSession(layout, slot), "push");
  };

  readonly newSession = (): void => {
    this.show(null);
  };

  readonly created = (sessionId: string): void => {
    this.edit((layout) => {
      const slotId = slotOf(layout, null);
      return slotId === undefined ? layout : fillSlot(layout, slotId, { sessionId });
    }, "push");
  };

  readonly place = (sessionId: string | null, placement: Placement): void => {
    this.closeSettings();
    const slot = this.#rootSlot(sessionId);
    this.edit((layout) => placeSession(layout, slot, placement), "push");
  };

  readonly focus = (slotId: string): void => {
    this.edit((layout) => focusSlot(layout, slotId));
  };

  readonly slotExtent: LeafExtent = (slotId, axis) => {
    const { sessionId = null } = this.read().slots[slotId] ?? {};
    return minimumExtent(this.workbench(sessionId).read().splits, axis);
  };

  readonly close = (slotId: string): void => {
    this.edit((layout) => closeSlot(layout, slotId));
  };

  canCloseTab(): boolean {
    return this.#settingsOpen || this.focused().canCloseActiveTab();
  }

  readonly closeActiveTab = (): void => {
    if (this.#settingsOpen) {
      this.closeSettings();
      return;
    }
    this.focused().closeActiveTab();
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
    const key = surfaceKey(workspacePreference);
    this.#layouts.set(key, changed);
    this.daemon.savePreference(key, changed);
    this.#syncRoute(method);
    this.#notify();
  };

  #notify(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }

  follow(route: string | null): void {
    if (route !== this.#route) {
      this.#route = route;
      this.closeSettings();
      const slot = this.#rootSlot(route);
      this.edit((layout) => showSession(layout, slot));
      if (slot.sessionId !== route) {
        this.#syncRoute("replace");
      }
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
    writeRoute(this.#route, { [surfaceKey(workspacePreference)]: layout }, method);
  }

  #rootSlot(sessionId: string | null): Slot {
    if (sessionId === null) {
      this.workbench(null).open({ kind: "chat", sessionId: null });
      return this.#slot(null);
    }
    const root = rootOf(this.daemon.getState().sessions, sessionId);
    if (root !== sessionId) {
      this.workbench(root).open({ kind: "chat", sessionId });
    }
    return this.#slot(root);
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

export function useSettingsOpen(controller: WorkspaceController): boolean {
  return useSyncExternalStore(controller.subscribe, controller.settingsOpen);
}

export const WorkspaceContext = createContext<WorkspaceController | null>(null);

export function useWorkspaceController(): WorkspaceController {
  const controller = use(WorkspaceContext);
  if (!controller) {
    throw new Error("missing WorkspaceContext");
  }
  return controller;
}
