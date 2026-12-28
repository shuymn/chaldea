import { useDaemon, useDaemonState } from "../client/context";
import { useEnabledTargets } from "../client/useTargetProjection";
import { useMobile } from "../host/posture";
import { surfaceKey } from "../host/surface";
import {
  firstEnabled,
  hostAgent,
  hostSelections,
  noSelections,
  withPermission,
  type AgentChoice,
  type Selections,
} from "../state/agent-config";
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
export const lastAgentsPreference = "newSessionAgents";

export type Shelves = { working: boolean; settled: boolean };
export type AgentChoices = Readonly<Record<string, AgentChoice>>;
export type EnterWhileRunning = "steer" | "queue";

const closedShelves: Shelves = { working: false, settled: false };

export function usePreference<T>(key: string): T | undefined {
  return useDaemonState((state) => state.preferences[key]) as T | undefined;
}

function useSurfacePreference<T>(key: string): T | undefined {
  return usePreference<T>(surfaceKey(key, useMobile()));
}

export function useFilter(): SessionFilter {
  return useSurfacePreference<SessionFilter>(filterPreference) ?? defaultFilter;
}

export function useShelves(): Shelves {
  return useSurfacePreference<Shelves>(shelvesPreference) ?? closedShelves;
}

export function useDisclosure(preference: string): [boolean, (open: boolean) => void] {
  const daemon = useDaemon();
  const open = useSurfacePreference<boolean>(preference) === true;
  return [open, (next) => daemon.savePreference(surfaceKey(preference), next)];
}

export function useSidebarCollapsed(): boolean {
  return usePreference<boolean>(collapsedPreference) === true;
}

export function useEnterWhileRunning(): EnterWhileRunning {
  const own = useSurfacePreference<EnterWhileRunning>(enterWhileRunningPreference);
  const inherited = usePreference<EnterWhileRunning>(enterWhileRunningPreference);
  return own ?? inherited ?? "steer";
}

export function useDefaultHost(): string {
  const preferred = usePreference<string>(defaultHostPreference) ?? "";
  return useDaemonState((state) =>
    state.hosts.some(({ id }) => id === preferred) ? preferred : "",
  );
}

export function useHostSelections(host: string): (target: string) => Selections {
  const settings = useDaemonState((state) => state.hosts.find(({ id }) => id === host));
  return (target) => (settings && hostSelections(settings, target)) ?? noSelections;
}

export function useDefaultAgent(host: string): AgentChoice {
  const enabled = useEnabledTargets(host);
  const settings = useDaemonState((state) => state.hosts.find(({ id }) => id === host));
  const own = settings && hostAgent(settings);
  const preferred = usePreference<AgentChoice>(defaultAgentPreference);
  const last = usePreference<AgentChoices>(lastAgentsPreference)?.[host];
  const lastAnywhere = usePreference<AgentChoice>(lastAgentPreference);
  const mode = usePreference<string>(defaultModePreference);
  const choice = firstEnabled(enabled, [own, preferred, last, lastAnywhere]);
  const projection = useDaemonState((state) => targetInfo(state, host, choice.target));
  const saved = settings && hostSelections(settings, choice.target);
  return choice === own
    ? choice
    : {
        ...choice,
        selections: saved ?? withPermission(projection, choice.selections, mode),
      };
}
