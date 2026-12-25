import type { ComponentType } from "react";

import type { DaemonClient } from "../client/daemon";
import type { State } from "../state/reducer";
import type { Tab, TabKind, TabOf } from "../state/workbench";

export type PaneProps<T extends Tab = Tab> = { tab: T; focused: boolean };
export type SurfaceProps<T extends Tab = Tab> = PaneProps<T> & { visible: boolean };

export type PaneRenderer<T extends Tab = Tab> = {
  title: (tab: T, state: State, mainId: string | null) => string;
  description?: string;
  Icon?: ComponentType<{ tab: T }>;
  closing: "never" | "forget" | "restorable";
  close?: (daemon: DaemonClient, tab: T) => Promise<boolean>;
  activity?: (tab: T, state: State, mainId: string | null) => unknown;
} & (
  | { Pane: ComponentType<PaneProps<T>>; Surface?: undefined }
  | { Surface: ComponentType<SurfaceProps<T>>; Pane?: undefined }
);

const renderers = new Map<TabKind, PaneRenderer>();

export function registerPane<K extends TabKind>(kind: K, renderer: PaneRenderer<TabOf<K>>): void {
  renderers.set(kind, renderer as unknown as PaneRenderer);
}

export function paneRenderer(kind: TabKind): PaneRenderer {
  const renderer = renderers.get(kind);
  if (!renderer) {
    throw new Error(`no renderer for pane kind "${kind}"`);
  }
  return renderer;
}
