import { useSyncExternalStore } from "react";

export type Posture = "desktop" | "unfolded" | "compact";

const compactWidth = 768;
const desktopWidth = 1200;

const atLeast = (width: number) => globalThis.window?.matchMedia?.(`(min-width: ${width}px)`);
const [wide, unfolded] = [atLeast(desktopWidth), atLeast(compactWidth)];
const coarse = globalThis.window?.matchMedia?.("(pointer: coarse)");

export function currentPosture(): Posture {
  const { host } = window;
  if (host?.nativeShell || (wide?.matches !== false && !host?.androidShell)) {
    return "desktop";
  }
  return unfolded?.matches ? "unfolded" : "compact";
}

export const isMobile = (): boolean => currentPosture() !== "desktop";

export function onPosture(listener: () => void): () => void {
  const queries = [wide, unfolded];
  for (const query of queries) {
    query?.addEventListener("change", listener);
  }
  return () => {
    for (const query of queries) {
      query?.removeEventListener("change", listener);
    }
  };
}

export function reflectPosture(): void {
  const posture = currentPosture();
  const { dataset } = document.documentElement;
  dataset.posture = posture;
  if (posture === "desktop") {
    delete dataset.mobile;
  } else {
    dataset.mobile = "";
  }
}

export function usePosture(): Posture {
  return useSyncExternalStore(onPosture, currentPosture);
}

function onCoarsePointer(listener: () => void): () => void {
  coarse?.addEventListener("change", listener);
  return () => coarse?.removeEventListener("change", listener);
}

export function useCoarsePointer(): boolean {
  return useSyncExternalStore(onCoarsePointer, () => coarse?.matches ?? false);
}

export function useMobile(): boolean {
  return usePosture() !== "desktop";
}
