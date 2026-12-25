import { useDaemonState } from "../client/context";
import { defaultFilter, type SessionFilter } from "../state/sessions";

export const filterPreference = "sidebar.filter";
export const shelvesPreference = "sidebar.shelves";
export const collapsedPreference = "sidebar.collapsed";

export type Shelves = { working: boolean; settled: boolean };
const closedShelves: Shelves = { working: false, settled: false };

export function useFilter(): SessionFilter {
  return (
    (useDaemonState((state) => state.preferences[filterPreference]) as SessionFilter | undefined) ??
    defaultFilter
  );
}

export function useShelves(): Shelves {
  return (
    (useDaemonState((state) => state.preferences[shelvesPreference]) as Shelves | undefined) ??
    closedShelves
  );
}

export function useSidebarCollapsed(): boolean {
  return useDaemonState((state) => state.preferences[collapsedPreference] === true);
}
