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

export function openSession(sessionId: string | null): void {
  const next = sessionHash(sessionId);
  if (window.location.hash === next) {
    return;
  }
  window.history.pushState(null, "", next);
  for (const listener of listeners) {
    listener();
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
