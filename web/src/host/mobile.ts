import { createContext, use, useEffect, useRef, useSyncExternalStore } from "react";

import { parseRoute } from "../client/route";
import type { Tab } from "../state/workbench";
import { exposeBack } from "./bridge";
import { currentPosture, onPosture } from "./posture";
import type { WorkspaceController } from "./workspace";

export type Rail = "sessions" | "workspace";
export type MobileState = { home: boolean; rail: Rail | null; drawer: boolean };

export class MobileShell {
  readonly #workspace: WorkspaceController;
  readonly #listeners = new Set<() => void>();
  #layers: readonly (() => void)[] = [];
  #state: MobileState = {
    home: currentPosture() === "compact" && parseRoute(window.location.hash) === null,
    rail: "sessions",
    drawer: false,
  };

  constructor(workspace: WorkspaceController) {
    this.#workspace = workspace;
  }

  readonly getState = (): MobileState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly show = (sessionId: string | null): void => {
    this.#workspace.show(sessionId);
    this.#enterStage();
  };

  readonly newSession = (): void => {
    this.#workspace.newSession();
    this.#enterStage();
  };

  readonly openSettings = (): void => {
    this.#workspace.openSettings();
    this.#enterStage();
  };

  readonly present = (tab: Tab): void => this.visit(() => this.#controller().open(tab));

  readonly newTerminal = (): void => this.visit(this.#controller().newTerminal);

  readonly newSideChat = (): void => this.visit(this.#controller().newSideChat);

  readonly closeTerminal = async (terminalId: string): Promise<void> => {
    const controller = this.#controller();
    const stage = controller.stage();
    if (stage.kind === "terminal" && stage.terminalId === terminalId) {
      controller.open(controller.root);
    }
    await controller.close(`terminal:${terminalId}`);
  };

  readonly visit = (move: () => unknown): void => {
    this.#workspace.closeSettings();
    void this.#controller().visit(move);
    this.#enterStage();
  };

  readonly toggleRail = (rail: Rail): void =>
    this.#change({ rail: this.#state.rail === rail ? null : rail });

  readonly openDrawer = (): void => this.#change({ drawer: true });

  readonly closeDrawer = (): void => this.#change({ drawer: false });

  readonly settle = (): void => {
    this.#change({
      drawer: false,
      ...(currentPosture() !== "compact" && { home: false }),
    });
  };

  cover(close: () => void): () => void {
    this.#layers = [...this.#layers, close];
    this.#notify();
    return () => {
      this.#layers = this.#layers.filter((layer) => layer !== close);
      this.#notify();
    };
  }

  canGoBack(): boolean {
    const posture = currentPosture();
    const staged = posture === "unfolded" || (posture === "compact" && !this.#state.home);
    return this.#layers.length > 0 || (staged && (this.#strayed() || posture === "compact"));
  }

  readonly back = (): boolean => {
    const layer = this.#layers.at(-1);
    if (layer) {
      layer();
      return true;
    }
    if (!this.canGoBack()) {
      return false;
    }
    if (this.#strayed()) {
      this.present(this.#controller().root);
    } else {
      this.#change({ home: true });
    }
    return true;
  };

  #strayed(): boolean {
    const controller = this.#controller();
    return this.#workspace.settingsOpen() || !controller.isRoot(controller.stage());
  }

  #controller() {
    return this.#workspace.focused();
  }

  #enterStage(): void {
    this.#change({ home: false, drawer: false });
  }

  #change(changes: Partial<MobileState>): void {
    this.#state = { ...this.#state, ...changes };
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

export function trackBack(shell: MobileShell, workspace: WorkspaceController): () => void {
  let reported: boolean | undefined;
  const sync = () => {
    const canGoBack = shell.canGoBack();
    if (canGoBack !== reported) {
      reported = canGoBack;
      window.host?.setCanGoBack?.(canGoBack);
    }
  };
  sync();
  const stops = [
    exposeBack(shell.back),
    shell.subscribe(sync),
    workspace.subscribe(sync),
    workspace.daemon.subscribe(sync),
    onPosture(shell.settle),
  ];
  return () => {
    for (const stop of stops) {
      stop();
    }
  };
}

export const MobileContext = createContext<MobileShell | null>(null);

export function useMobileShell(): MobileShell {
  const shell = use(MobileContext);
  if (!shell) {
    throw new Error("missing MobileContext");
  }
  return shell;
}

export function useMobileState(shell: MobileShell): MobileState {
  return useSyncExternalStore(shell.subscribe, shell.getState);
}

export function useBackLayer(open: boolean, close: () => void): void {
  const shell = useMobileShell();
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  useEffect(() => (open ? shell.cover(() => latest.current()) : undefined), [shell, open]);
}
