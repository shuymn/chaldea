import { createContext, use, useCallback, type RefCallback } from "react";

import type { CiteOrigin, Citations } from "./citations";

export const CitationsContext = createContext<Citations | null>(null);

export function useCitations(): Citations {
  const citations = use(CitationsContext);
  if (!citations) {
    throw new Error("missing CitationsContext");
  }
  return citations;
}

export function useCiteSource({ sourceId, kind, title, sessionId }: CiteOrigin) {
  const citations = useCitations();
  const ref: RefCallback<HTMLElement> = useCallback(
    (root) => (root ? citations.register({ sourceId, kind, title, sessionId, root }) : undefined),
    [citations, sourceId, kind, title, sessionId],
  );
  return {
    ref,
    "data-cite-source": sourceId,
    "data-cite-kind": kind,
    "data-cite-title": title,
  };
}
