import type { Attention } from "../state/attention";
import type { FindCommand } from "../find/finder";
import type { ChromeRegions } from "./chrome-regions";
import { findCommandOf } from "./platform";

export type MenuCommand =
  | "new-session"
  | "toggle-sidebar"
  | "new-terminal"
  | "open-settings"
  | "close-tab"
  | FindCommand;
export type MenuState = { canCloseTab: boolean };
export type HostBridge = {
  copyText(text: string, html?: string): Promise<void>;
  readClipboardText(): Promise<string>;
};
export type MobileHost = {
  androidShell: boolean;
  pairedHost: string;
  disconnect(): void;
  setCanGoBack(canGoBack: boolean): void;
  daemonConnected(): void;
  receive: { back?: () => boolean };
};
export type NativeShell = {
  nativeShell: true;
  onMenuCommand(listener: (command: MenuCommand) => void): () => void;
  onOpenSession(listener: (sessionId: string) => void): () => void;
  setMenuState(state: MenuState): void;
  isWindowFocused(): boolean;
  updateChromeRegions(regions: ChromeRegions): void;
  reportAttention(attention: Attention): void;
  daemonDisconnected(): void;
};
export type HostEvent = "window-focus" | "wake";

declare global {
  interface Window {
    host?: Partial<HostBridge & NativeShell & MobileHost>;
  }
}

const browserHost: HostBridge = {
  copyText: (text, html) => {
    if (
      html === undefined ||
      typeof ClipboardItem === "undefined" ||
      typeof navigator.clipboard.write !== "function"
    ) {
      return navigator.clipboard.writeText(text);
    }
    return navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      }),
    ]);
  },
  readClipboardText: () => navigator.clipboard.readText(),
};

const shortcuts: Readonly<Record<string, MenuCommand>> = {
  b: "toggle-sidebar",
  j: "new-terminal",
  ",": "open-settings",
  w: "close-tab",
};

export function hostBridge(): HostBridge {
  return { ...browserHost, ...window.host };
}

export function exposeBack(back: () => boolean): () => void {
  const { host } = window;
  if (!host || host.nativeShell) {
    return () => {};
  }
  host.receive = { ...host.receive, back };
  return () => {
    delete host.receive?.back;
  };
}

export function onHostEvent(event: HostEvent, listener: () => void): void {
  window.addEventListener(`chaldea:${event}`, listener);
}

export function onOpenSession(listener: (sessionId: string) => void): (() => void) | undefined {
  return window.host?.onOpenSession?.(listener);
}

export function onMenuCommand(listener: (command: MenuCommand) => void): () => void {
  if (window.host?.onMenuCommand) {
    return window.host.onMenuCommand(listener);
  }
  const find = (event: KeyboardEvent) => {
    const command = findCommandOf(event);
    if (command !== undefined) {
      event.preventDefault();
      listener(command);
    }
  };
  const press = (event: KeyboardEvent) => {
    const { metaKey, ctrlKey, altKey, shiftKey, repeat } = event;
    const command = shortcuts[event.key.toLowerCase()];
    if (!metaKey || ctrlKey || altKey || shiftKey || command === undefined) {
      return;
    }
    event.preventDefault();
    if (!repeat) {
      listener(command);
    }
  };
  window.addEventListener("keydown", find);
  window.addEventListener("keydown", press);
  return () => {
    window.removeEventListener("keydown", find);
    window.removeEventListener("keydown", press);
  };
}
