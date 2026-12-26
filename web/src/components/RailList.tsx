import { Collapsible } from "@base-ui/react/collapsible";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import type { PaneProps } from "../host/panes";
import { useWorkbenchController } from "../host/workbench";
import type { Session } from "../state/protocol";
import type { Transcript } from "../state/transcript";
import { openTab, updateTab, type TabOf } from "../state/workbench";
import { Conversation } from "./Conversation";
import { childDrag } from "./drag-items";
import { ScrollPane } from "./ScrollPane";
import { LifecycleAction, SessionItem } from "./SessionRow";

type RailKind = "subagents" | "side-chats";
type Rail = {
  title: string;
  active: { label: string; sessions: readonly Session[]; empty: ReactNode };
  shelf: { title: string; preference: string; sessions: readonly Session[] };
  managed?: boolean;
  summarize: (session: Session, transcript: Transcript | undefined) => string;
};
type RailListProps = PaneProps<TabOf<RailKind>> & Rail;

function useRailNavigation(kind: RailKind) {
  const controller = useWorkbenchController();
  const show = (openSessionId: string | null) =>
    controller.edit((workbench) => updateTab(workbench, { kind, openSessionId }));
  const popOut = (sessionId: string) =>
    controller.edit((workbench) =>
      openTab(updateTab(workbench, { kind, openSessionId: null }), { kind: "chat", sessionId }),
    );
  return { show, popOut };
}

type RailRowProps = Pick<Rail, "managed" | "summarize"> & { kind: RailKind; session: Session };

function RailRow({ kind, session, managed = false, summarize }: RailRowProps) {
  const { show, popOut } = useRailNavigation(kind);
  const controller = useWorkbenchController();
  const summary = useDaemonState((state) => summarize(session, state.transcripts[session.id]));
  return (
    <SessionItem
      session={session}
      detail={summary}
      managed={managed}
      describe={(title) => childDrag(controller, session, title)}
      onOpen={(event: MouseEvent) => (event.metaKey ? popOut(session.id) : show(session.id))}
      actions={
        <>
          {managed && <LifecycleAction session={session} />}
          <button
            type="button"
            className="row-action"
            data-drag-exempt
            aria-label="Open in a tab"
            onClick={() => popOut(session.id)}
          >
            <ArrowUpRight size={12} aria-hidden />
          </button>
        </>
      }
    />
  );
}

function RailShelf({ shelf, children }: { shelf: Rail["shelf"]; children: ReactNode }) {
  const daemon = useDaemon();
  const { title, preference, sessions } = shelf;
  const open = useDaemonState((state) => state.preferences[preference] === true);
  return (
    <ScrollPane fade className="shelves">
      <div className="shelf-list">
        <Collapsible.Root
          open={open}
          onOpenChange={(next) => daemon.savePreference(preference, next)}
        >
          <Collapsible.Trigger className="shelf-trigger">
            <span>{title}</span>
            <span className="shelf-count">{sessions.length}</span>
            <ChevronRight size={12} className="chevron" aria-hidden />
          </Collapsible.Trigger>
          <Collapsible.Panel className="shelf-panel">{children}</Collapsible.Panel>
        </Collapsible.Root>
      </div>
    </ScrollPane>
  );
}

export function RailList({ tab, focused, title, active, shelf, ...row }: RailListProps) {
  const { kind, openSessionId } = tab;
  const { show, popOut } = useRailNavigation(kind);
  const opened = [...active.sessions, ...shelf.sessions].find(({ id }) => id === openSessionId);
  if (opened) {
    return (
      <Conversation
        key={opened.id}
        session={opened}
        focused={focused}
        origin={{ title, onReturn: () => show(null), onPopOut: () => popOut(opened.id) }}
      />
    );
  }
  const rows = (sessions: readonly Session[]) =>
    sessions.map((session) => <RailRow key={session.id} kind={kind} session={session} {...row} />);
  return (
    <div className="rail-list">
      <ScrollPane fade className="session-scroll" role="group" aria-label={active.label}>
        <div className="session-list">
          {active.sessions.length === 0 ? active.empty : rows(active.sessions)}
        </div>
      </ScrollPane>
      {shelf.sessions.length > 0 && <RailShelf shelf={shelf}>{rows(shelf.sessions)}</RailShelf>}
    </div>
  );
}
