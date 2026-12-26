import { Collapsible } from "@base-ui/react/collapsible";
import { ArrowLeft, ArrowUpRight, ChevronRight } from "lucide-react";
import type { MouseEvent } from "react";

import { useNow } from "../client/clock";
import { useDaemon, useDaemonState } from "../client/context";
import type { PaneProps } from "../host/panes";
import { useDrag } from "../host/drag";
import { useWorkbenchController } from "../host/workbench";
import { formatElapsed } from "../state/format";
import type { Session } from "../state/protocol";
import { isProminent, sessionTitle } from "../state/sessions";
import { openTab, updateTab, type TabOf } from "../state/workbench";
import { Conversation } from "./Conversation";
import { subagentDrag } from "./drag-items";
import { HarnessGlyph } from "./HarnessGlyph";
import { ScrollPane } from "./ScrollPane";
import { RowStatus } from "./SessionRow";
import { activeSubagents, subagentSummary, useSubagents } from "./subagents";

const completedPreference = "subagents.completed";

function useSubagentNavigation() {
  const controller = useWorkbenchController();
  const show = (openSessionId: string | null) =>
    controller.edit((workbench) => updateTab(workbench, { kind: "subagents", openSessionId }));
  const popOut = (sessionId: string) =>
    controller.edit((workbench) =>
      openTab(updateTab(workbench, { kind: "subagents", openSessionId: null }), {
        kind: "chat",
        sessionId,
      }),
    );
  return { show, popOut };
}

function SubagentRow({ session }: { session: Session }) {
  const { show, popOut } = useSubagentNavigation();
  const title = useDaemonState((state) => sessionTitle(session, state.transcripts[session.id]));
  const summary = useDaemonState((state) =>
    subagentSummary(session, state.transcripts[session.id]),
  );
  const controller = useWorkbenchController();
  const drag = useDrag().source(() => subagentDrag(controller, session, title));
  const open = (event: MouseEvent) => (event.metaKey ? popOut(session.id) : show(session.id));
  return (
    <div
      className="session-row"
      data-session={session.id}
      data-prominent={isProminent(session) || undefined}
      {...drag}
    >
      <button type="button" className="row-open" aria-label={title} onClick={open} />
      <div className="row-heading">
        <HarnessGlyph target={session.target} />
        <span className="row-title truncate">{title}</span>
      </div>
      <div className="row-details">
        <span className="row-location truncate">{summary}</span>
        <RowStatus session={session} />
      </div>
      <button
        type="button"
        className="row-action"
        data-drag-exempt
        aria-label={`Open ${title} in a tab`}
        onClick={() => popOut(session.id)}
      >
        <ArrowUpRight size={12} aria-hidden />
      </button>
    </div>
  );
}

function SubagentDetail({ session, focused }: { session: Session; focused: boolean }) {
  const { show, popOut } = useSubagentNavigation();
  const title = useDaemonState((state) => sessionTitle(session, state.transcripts[session.id]));
  const now = useNow(30_000);
  return (
    <div className="subagents">
      <header className="subagent-header">
        <button type="button" className="subagent-back" onClick={() => show(null)}>
          <ArrowLeft size={14} aria-hidden />
          Subagents
        </button>
        <span aria-hidden>/</span>
        <HarnessGlyph target={session.target} />
        <span className="subagent-title truncate">{title}</span>
        <span className="subagent-elapsed">{formatElapsed(session.createdAt, now)}</span>
        <button
          type="button"
          className="icon-button"
          aria-label="Open in a tab"
          onClick={() => popOut(session.id)}
        >
          <ArrowUpRight size={14} aria-hidden />
        </button>
      </header>
      <Conversation key={session.id} session={session} focused={focused} />
    </div>
  );
}

function CompletedShelf({ subagents }: { subagents: readonly Session[] }) {
  const daemon = useDaemon();
  const open = useDaemonState((state) => state.preferences[completedPreference] === true);
  return (
    <ScrollPane fade className="shelves">
      <div className="shelf-list">
        <Collapsible.Root
          open={open}
          onOpenChange={(next) => daemon.savePreference(completedPreference, next)}
        >
          <Collapsible.Trigger className="shelf-trigger">
            <span>Completed</span>
            <span className="shelf-count">{subagents.length}</span>
            <ChevronRight size={12} className="chevron" aria-hidden />
          </Collapsible.Trigger>
          <Collapsible.Panel className="shelf-panel">
            {subagents.map((session) => (
              <SubagentRow key={session.id} session={session} />
            ))}
          </Collapsible.Panel>
        </Collapsible.Root>
      </div>
    </ScrollPane>
  );
}

export function SubagentsPane({ tab, focused }: PaneProps<TabOf<"subagents">>) {
  const { mainId } = useWorkbenchController();
  const subagents = useSubagents(mainId);
  const detailed = subagents.find(({ id }) => id === tab.openSessionId);
  if (detailed) {
    return <SubagentDetail session={detailed} focused={focused} />;
  }
  const active = activeSubagents(subagents);
  const completed = subagents.filter((session) => !active.includes(session));
  return (
    <div className="subagents">
      <ScrollPane fade className="session-scroll" role="group" aria-label="Active subagents">
        <div className="session-list">
          {active.map((session) => (
            <SubagentRow key={session.id} session={session} />
          ))}
          {active.length === 0 && <p className="menu-empty">No active subagents</p>}
        </div>
      </ScrollPane>
      {completed.length > 0 && <CompletedShelf subagents={completed} />}
    </div>
  );
}
