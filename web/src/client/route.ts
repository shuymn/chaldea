import { useSyncExternalStore } from "react";

const prefix = "#/sessions/";

export function sessionHash(sessionId: string | null): string {
  return sessionId === null ? "#/" : prefix + encodeURIComponent(sessionId);
}

export function sessionLink(sessionId: string): string {
  return `chaldea://sessions/${encodeURIComponent(sessionId)}`;
}

export function parseRoute(hash: string): string | null {
  if (!hash.startsWith(prefix)) {
    return null;
  }
  try {
    return decodeURIComponent(hash.slice(prefix.length)) || null;
  } catch {
    return null;
  }
}

const listeners = new Set<() => void>();

export type HistoryEntry = Readonly<Record<string, unknown>>;

export function historyEntry(): HistoryEntry {
  const { state } = window.history as { state: unknown };
  return typeof state === "object" && state !== null ? { ...state } : {};
}

export function writeRoute(
  sessionId: string | null,
  entry: HistoryEntry,
  method: "push" | "replace",
): void {
  const next = sessionHash(sessionId);
  const moved = window.location.hash !== next;
  if (method === "push" && moved) {
    window.history.pushState(entry, "", next);
  } else {
    window.history.replaceState(entry, "", next);
  }
  if (moved) {
    for (const listener of listeners) {
      listener();
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("hashchange", listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("hashchange", listener);
    window.removeEventListener("popstate", listener);
  };
}

export function useRoute(): string | null {
  return useSyncExternalStore(subscribe, () => parseRoute(window.location.hash));
}
