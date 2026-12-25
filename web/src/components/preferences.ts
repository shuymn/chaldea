import { useDaemonState } from "../client/context";
import { noSelections, withPermission, type Selections } from "../state/agent-config";
import { targetInfo } from "../state/reducer";
import { defaultFilter, type SessionFilter } from "../state/sessions";

export const filterPreference = "sidebar.filter";
export const shelvesPreference = "sidebar.shelves";
export const collapsedPreference = "sidebar.collapsed";
export const defaultAgentPreference = "defaultAgent";
export const defaultModePreference = "defaultMode";
export const defaultHostPreference = "defaultHost";
export const enterWhileRunningPreference = "enterWhileRunning";
export const lastAgentPreference = "newSessionAgent";

export type Shelves = { working: boolean; settled: boolean };
export type AgentChoice = { target: string; selections: Selections };
export type EnterWhileRunning = "steer" | "queue";

const closedShelves: Shelves = { working: false, settled: false };

export function usePreference<T>(key: string): T | undefined {
  return useDaemonState((state) => state.preferences[key]) as T | undefined;
}

export function useFilter(): SessionFilter {
  return usePreference<SessionFilter>(filterPreference) ?? defaultFilter;
}

export function useShelves(): Shelves {
  return usePreference<Shelves>(shelvesPreference) ?? closedShelves;
}

export function useSidebarCollapsed(): boolean {
  return usePreference<boolean>(collapsedPreference) === true;
}

export function useEnterWhileRunning(): EnterWhileRunning {
  return usePreference<EnterWhileRunning>(enterWhileRunningPreference) ?? "steer";
}

export function useDefaultHost(): string {
  const preferred = usePreference<string>(defaultHostPreference) ?? "";
  return useDaemonState((state) =>
    state.hosts.some(({ id }) => id === preferred) ? preferred : "",
  );
}

export function useDefaultAgent(host: string): AgentChoice {
  const targets = useDaemonState((state) => state.targets);
  const preferred = usePreference<AgentChoice>(defaultAgentPreference);
  const last = usePreference<AgentChoice>(lastAgentPreference);
  const mode = usePreference<string>(defaultModePreference);
  const { target, selections } = [preferred, last].find((choice) =>
    targets.some(({ id }) => id === choice?.target),
  ) ?? { target: targets[0]?.id ?? "", selections: noSelections };
  const projection = useDaemonState((state) => targetInfo(state, host, target));
  return { target, selections: withPermission(projection, selections, mode) };
}
