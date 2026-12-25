import type { ComponentType } from "react";

export type Pane = { kind: string; sessionId: string | null };
export type PaneRenderer = {
  title: (pane: Pane) => string;
  Component: ComponentType<{ pane: Pane }>;
};

const renderers = new Map<string, PaneRenderer>();

export function registerPane(kind: string, renderer: PaneRenderer): void {
  renderers.set(kind, renderer);
}

export function paneRenderer(kind: string): PaneRenderer {
  const renderer = renderers.get(kind);
  if (!renderer) {
    throw new Error(`no renderer for pane kind "${kind}"`);
  }
  return renderer;
}
