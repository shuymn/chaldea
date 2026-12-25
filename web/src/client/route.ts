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

export function openSession(sessionId: string | null): void {
  window.location.hash = sessionHash(sessionId);
}

function subscribe(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

export function useRoute(): string | null {
  return useSyncExternalStore(subscribe, () => parseRoute(window.location.hash));
}
