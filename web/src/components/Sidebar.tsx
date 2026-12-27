import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight, PanelLeft, Search, Settings, SquarePen } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";

import { useDaemon, useDaemonState } from "../client/context";
import type { DaemonClient } from "../client/daemon";
import { useImeGuard } from "../input/useImeGuard";
import type { Session } from "../state/protocol";
import { sectionSessions, type HeldSection, type SectionName } from "../state/sessions";
import { FilterPopover } from "./FilterPopover";
import {
  collapsedPreference,
  shelvesPreference,
  useFilter,
  useShelves,
  type Shelves,
} from "./preferences";
import { ScrollPane } from "./ScrollPane";
import { SessionRow } from "./SessionRow";

const searchDelay = 120;

export function toggleSidebar(daemon: DaemonClient): void {
  const collapsed = daemon.getState().preferences[collapsedPreference] === true;
  const leaving = document.querySelector(collapsed ? ".band-chrome:not([inert] *)" : ".sidebar");
  const focusLeaves = leaving?.contains(document.activeElement) ?? false;
  flushSync(() => daemon.savePreference(collapsedPreference, !collapsed));
  if (focusLeaves) {
    document.querySelector<HTMLElement>(".sidebar-toggle:not([hidden] *, [inert] *)")?.focus();
  }
}

export function SidebarToggle({ collapsed }: { collapsed: boolean }) {
  const daemon = useDaemon();
  return (
    <button
      type="button"
      className="icon-button sidebar-toggle"
      aria-label={collapsed ? "Show sidebar" : "Hide sidebar"}
      aria-expanded={!collapsed}
      onClick={() => toggleSidebar(daemon)}
    >
      <PanelLeft size={16} aria-hidden />
    </button>
  );
}

function useSearch(query: string): ReadonlySet<string> | null {
  const daemon = useDaemon();
  const text = query.trim();
  const [matches, setMatches] = useState<ReadonlySet<string> | null>(null);

  useEffect(() => {
    if (text === "") {
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      daemon.query("search.query", { query: text }).then(
        ({ sessionIds }) => current && setMatches(new Set(sessionIds)),
        (error: unknown) => current && daemon.report(error),
      );
    }, searchDelay);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [daemon, text]);

  return text === "" ? null : matches;
}

type HoldHandler = (id: string, section: SectionName, held: boolean) => void;

function Rows(props: {
  section: SectionName;
  sessions: Session[];
  selected: string | null;
  onHold: HoldHandler;
}) {
  return props.sessions.map((session) => (
    <SessionRow
      key={session.id}
      session={session}
      selected={session.id === props.selected}
      section={props.section}
      onHold={props.onHold}
    />
  ));
}

function Shelf(props: {
  name: keyof Shelves;
  title: string;
  sessions: Session[];
  selected: string | null;
  openSessions: ReadonlySet<string | null>;
  searching: boolean;
  onHold: HoldHandler;
}) {
  const daemon = useDaemon();
  const shelves = useShelves();
  const expanded = props.searching || shelves[props.name];
  const shown = props.sessions.filter(({ id }) => props.openSessions.has(id));
  return (
    <Collapsible.Root
      open={expanded}
      disabled={props.searching}
      onOpenChange={(open) =>
        daemon.savePreference(shelvesPreference, { ...shelves, [props.name]: open })
      }
      className="shelf"
    >
      <Collapsible.Trigger className="shelf-trigger">
        <span>{props.title}</span>
        <span className="shelf-count">{props.sessions.length}</span>
        <ChevronRight size={12} className="chevron" aria-hidden />
      </Collapsible.Trigger>
      {!expanded && shown.length > 0 && (
        <div className="shelf-panel">
          <Rows
            section={props.name}
            sessions={shown}
            selected={props.selected}
            onHold={props.onHold}
          />
        </div>
      )}
      <Collapsible.Panel className="shelf-panel">
        <Rows
          section={props.name}
          sessions={props.sessions}
          selected={props.selected}
          onHold={props.onHold}
        />
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

type SidebarProps = {
  selected: string | null;
  openSessions: ReadonlySet<string | null>;
  collapsed: boolean;
  settingsOpen: boolean;
  onNewSession: () => void;
  onToggleSettings: () => void;
};

export function Sidebar(props: SidebarProps) {
  const { selected, openSessions, collapsed } = props;
  const [query, setQuery] = useState("");
  const [held, setHeld] = useState<HeldSection | null>(null);
  const matches = useSearch(query);
  const filter = useFilter();
  const sessions = useDaemonState((state) => state.sessions);
  const onHold = useCallback<HoldHandler>((id, section, active) => {
    setHeld((current) => {
      if (active) {
        return current?.id === id && current.section === section ? current : { id, section };
      }
      return current?.id === id ? null : current;
    });
  }, []);
  const sections = useMemo(
    () => sectionSessions(Object.values(sessions), filter, matches, held),
    [sessions, filter, matches, held],
  );
  const ime = useImeGuard((event) => {
    if (event.key === "Escape") {
      setQuery("");
    }
  });
  const showWorking = sections.working.length > 0;
  const showSettled =
    (!filter.includeSettled || held?.section === "settled") && sections.settled.length > 0;

  return (
    <nav className="sidebar" aria-label="Sessions" hidden={collapsed} inert={collapsed}>
      <header className="sidebar-header">
        <div className="sidebar-chrome">
          <SidebarToggle collapsed={false} />
        </div>
        <div className="search-bar">
          <Search size={14} aria-hidden />
          <input
            autoComplete="off"
            data-1p-ignore
            type="search"
            className="search-input"
            placeholder="Search"
            aria-label="Search sessions"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={ime.onKeyDown}
          />
          <FilterPopover />
          <button
            type="button"
            className="icon-button new-session"
            aria-label="New session"
            aria-pressed={selected === null}
            onClick={props.onNewSession}
          >
            <SquarePen size={14} aria-hidden />
          </button>
        </div>
      </header>
      <ScrollPane fade className="session-scroll" role="group" aria-label="Active sessions">
        <div className="session-list">
          <Rows section="main" sessions={sections.main} selected={selected} onHold={onHold} />
        </div>
      </ScrollPane>
      {(showWorking || showSettled) && (
        <ScrollPane fade className="shelves">
          <div className="shelf-list">
            {showWorking && (
              <Shelf
                name="working"
                title="Working"
                sessions={sections.working}
                selected={selected}
                openSessions={openSessions}
                searching={matches !== null}
                onHold={onHold}
              />
            )}
            {showSettled && (
              <Shelf
                name="settled"
                title="Settled"
                sessions={sections.settled}
                selected={selected}
                openSessions={openSessions}
                searching={matches !== null}
                onHold={onHold}
              />
            )}
          </div>
        </ScrollPane>
      )}
      <footer className="sidebar-footer">
        <button
          type="button"
          className="icon-button"
          aria-label="Settings"
          aria-pressed={props.settingsOpen}
          onClick={props.onToggleSettings}
        >
          <Settings size={16} aria-hidden />
        </button>
      </footer>
    </nav>
  );
}
