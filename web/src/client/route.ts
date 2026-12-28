import { useSyncExternalStore } from "react";

const prefix = "#/sessions/";
const linkPrefix = "chaldea://sessions/";
const sentinel = "/__chaldea_session__";

export function sessionHash(sessionId: string | null): string {
  return sessionId === null ? "#/" : prefix + encodeURIComponent(sessionId);
}

export function sessionLink(sessionId: string): string {
  return linkPrefix + encodeURIComponent(sessionId);
}

function decodedId(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded) || null;
  } catch {
    return null;
  }
}

export function parseSessionLink(url: string): string | null {
  const encoded = url.startsWith(linkPrefix) ? url.slice(linkPrefix.length) : "";
  return /[/?#]/.test(encoded) ? null : decodedId(encoded);
}

export function sessionAddress(sessionId: string): string {
  return `${sentinel}?id=${encodeURIComponent(sessionId)}`;
}

export function addressedSession(href: string): string | null {
  return href.startsWith(`${sentinel}?`)
    ? new URLSearchParams(href.slice(sentinel.length)).get("id")
    : null;
}

export function parseRoute(hash: string): string | null {
  return hash.startsWith(prefix) ? decodedId(hash.slice(prefix.length)) : null;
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
