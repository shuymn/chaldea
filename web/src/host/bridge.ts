export type MenuCommand = "toggle-sidebar" | "new-terminal" | "open-settings" | "close-tab";
export type HostBridge = {
  copyText(text: string): Promise<void>;
};
export type NativeMenu = {
  onMenuCommand(listener: (command: MenuCommand) => void): () => void;
};

declare global {
  interface Window {
    host?: Partial<HostBridge & NativeMenu>;
  }
}

const browserHost: HostBridge = {
  copyText: (text) => navigator.clipboard.writeText(text),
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

export function onMenuCommand(listener: (command: MenuCommand) => void): () => void {
  if (window.host?.onMenuCommand) {
    return window.host.onMenuCommand(listener);
  }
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
  window.addEventListener("keydown", press);
  return () => window.removeEventListener("keydown", press);
}
