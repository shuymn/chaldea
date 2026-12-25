export type HostBridge = {
  copyText(text: string): Promise<void>;
};

declare global {
  interface Window {
    host?: Partial<HostBridge>;
  }
}

const browserHost: HostBridge = {
  copyText: (text) => navigator.clipboard.writeText(text),
};

export function hostBridge(): HostBridge {
  return { ...browserHost, ...window.host };
}
