import { createContext, use, useSyncExternalStore } from "react";

import type { State } from "../state/reducer";
import type { DaemonClient } from "./daemon";

export const DaemonContext = createContext<DaemonClient | null>(null);

export function useDaemon(): DaemonClient {
  const client = use(DaemonContext);
  if (!client) {
    throw new Error("missing DaemonContext");
  }
  return client;
}

export function useDaemonState<T>(selector: (state: State) => T): T {
  const client = useDaemon();
  return useSyncExternalStore(client.subscribe, () => selector(client.getState()));
}
