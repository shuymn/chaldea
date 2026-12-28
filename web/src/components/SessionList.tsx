import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { surfaceKey } from "../host/surface";
import type { Session } from "../state/protocol";
import { sectionSessions, type HeldSection, type SectionName } from "../state/sessions";
import { shelvesPreference, useFilter, useShelves, type Shelves } from "./preferences";
import { ScrollPane } from "./ScrollPane";
import { SessionRow } from "./SessionRow";

const searchDelay = 120;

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
type RowsProps = {
  section: SectionName;
  sessions: Session[];
  selected: string | null;
  onOpen: (sessionId: string) => void;
  onHold: HoldHandler;
};

function Rows({ sessions, selected, ...row }: RowsProps) {
  return sessions.map((session) => (
    <SessionRow key={session.id} session={session} selected={session.id === selected} {...row} />
  ));
}

type ShelfProps = Omit<RowsProps, "section"> & {
  name: keyof Shelves;
  title: string;
  openSessions: ReadonlySet<string | null>;
  searching: boolean;
};

function Shelf({ name, title, openSessions, searching, sessions, ...rows }: ShelfProps) {
  const daemon = useDaemon();
  const shelves = useShelves();
  const expanded = searching || shelves[name];
  const shown = sessions.filter(({ id }) => openSessions.has(id));
  return (
    <Collapsible.Root
      open={expanded}
      disabled={searching}
      onOpenChange={(open) =>
        daemon.savePreference(surfaceKey(shelvesPreference), { ...shelves, [name]: open })
      }
    >
      <Collapsible.Trigger className="shelf-trigger">
        <span>{title}</span>
        <span className="shelf-count">{sessions.length}</span>
        <ChevronRight size={12} className="chevron" aria-hidden />
      </Collapsible.Trigger>
      {!expanded && shown.length > 0 && (
        <div className="shelf-panel">
          <Rows section={name} sessions={shown} {...rows} />
        </div>
      )}
      <Collapsible.Panel className="shelf-panel">
        <Rows section={name} sessions={sessions} {...rows} />
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

type SessionListProps = {
  query: string;
  selected: string | null;
  openSessions: ReadonlySet<string | null>;
  onOpen: (sessionId: string) => void;
};

export function SessionList({ query, selected, openSessions, onOpen }: SessionListProps) {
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
  const showWorking = sections.working.length > 0;
  const showSettled =
    (!filter.includeSettled || held?.section === "settled") && sections.settled.length > 0;
  const rows = { selected, onOpen, onHold };
  const shelf = { ...rows, openSessions, searching: matches !== null };
  return (
    <ScrollPane className="session-scroll">
      <div className="session-list" role="group" aria-label="Active sessions">
        <Rows section="main" sessions={sections.main} {...rows} />
      </div>
      {(showWorking || showSettled) && (
        <div className="shelves">
          {showWorking && (
            <Shelf name="working" title="Working" sessions={sections.working} {...shelf} />
          )}
          {showSettled && (
            <Shelf name="settled" title="Settled" sessions={sections.settled} {...shelf} />
          )}
        </div>
      )}
    </ScrollPane>
  );
}
