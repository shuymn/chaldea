import { Dialog } from "@base-ui/react/dialog";
import {
  ChartColumn,
  ChevronRight,
  FileText,
  MessageSquare,
  Plus,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useNow } from "../client/clock";
import { useDaemon, useDaemonState } from "../client/context";
import { useBackLayer, useMobileShell, useMobileState } from "../host/mobile";
import { usePosture } from "../host/posture";
import type { OpenWorkbench } from "../host/workbench";
import { useHold } from "../input/useHold";
import { formatRunning } from "../state/format";
import type { Session, Terminal } from "../state/protocol";
import { familyOf } from "../state/sessions";
import { artifactTab, shownSession, tabId } from "../state/workbench";
import { useArtifacts } from "./ArtifactsPane";
import { activeSubagents, statusLabel, unsettled, useSideChats, useSubagents } from "./children";
import { HarnessGlyph } from "./HarnessGlyph";
import { ScrollPane } from "./ScrollPane";
import { RenameField, SheetActions } from "./SessionRow";
import { Sheet, SheetAction } from "./Sheet";
import { childTitle } from "./TopBar";

type RailItemProps = {
  icon: ReactNode;
  title: string;
  detail?: ReactNode;
  selected: boolean;
  onOpen: () => void;
  onHold?: () => void;
};

function RailItem({ icon, title, detail, selected, onOpen, onHold }: RailItemProps) {
  const hold = useHold(onHold !== undefined, () => onHold?.());
  return (
    <button
      type="button"
      className="rail-item"
      aria-current={selected ? "page" : undefined}
      aria-label={title}
      {...hold}
      onClick={onOpen}
    >
      {icon}
      <span className="rail-item-title truncate">{title}</span>
      {detail && <span className="rail-item-detail truncate">{detail}</span>}
    </button>
  );
}

type RailSectionProps = {
  title: string;
  count?: number;
  add?: { label: string; run: () => void };
  children: ReactNode;
};

function RailSection({ title, count = 0, add, children }: RailSectionProps) {
  return (
    <section className="rail-section" aria-label={title}>
      <header className="rail-section-header">
        <h2 className="rail-section-title">{title}</h2>
        {count > 0 && <span>{count}</span>}
        {add && (
          <button type="button" className="rail-add" aria-label={add.label} onClick={add.run}>
            <Plus size={14} aria-hidden />
          </button>
        )}
      </header>
      {children}
    </section>
  );
}

function RailDisclosure(props: { title: string; preference: string; children: ReactNode[] }) {
  const { title, preference, children } = props;
  const daemon = useDaemon();
  const open = useDaemonState((state) => state.preferences[preference] === true);
  return (
    children.length > 0 && (
      <>
        <button
          type="button"
          className="rail-disclosure"
          aria-expanded={open}
          onClick={() => daemon.savePreference(preference, !open)}
        >
          <span>{title}</span>
          <span className="shelf-count">{children.length}</span>
          <ChevronRight size={12} className="chevron" aria-hidden />
        </button>
        {open && children}
      </>
    )
  );
}

function SideChatItem({ session, selected }: { session: Session; selected: boolean }) {
  const shell = useMobileShell();
  const daemon = useDaemon();
  const title = useDaemonState((state) => childTitle(session, state));
  const [acting, setActing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const icon = <MessageSquare size={14} aria-hidden />;
  const rename = (renamed: string | null) => {
    setRenaming(false);
    const next = renamed?.trim();
    if (next && next !== session.title) {
      void daemon.attempt("session.rename", { sessionId: session.id, title: next });
    }
  };
  return (
    <>
      {renaming ? (
        <div className="rail-item">
          {icon}
          <RenameField title={session.title} onDone={rename} />
        </div>
      ) : (
        <RailItem
          icon={icon}
          title={title}
          selected={selected}
          onOpen={() => shell.present({ kind: "side-chats", openSessionId: session.id })}
          onHold={() => setActing(true)}
        />
      )}
      <Sheet
        label="Side chat actions"
        open={acting}
        onOpenChange={setActing}
        finalFocus={() => !document.querySelector(".row-rename")}
      >
        <h2 className="sheet-title truncate">{title}</h2>
        <SheetActions session={session} onRename={() => setRenaming(true)} />
      </Sheet>
    </>
  );
}

function TerminalItem({ terminal, selected }: { terminal: Terminal; selected: boolean }) {
  const shell = useMobileShell();
  const { id, title, exitCode } = terminal;
  const [acting, setActing] = useState(false);
  return (
    <>
      <RailItem
        icon={
          <TerminalIcon
            size={14}
            className={exitCode === null ? "rail-icon-live" : undefined}
            aria-hidden
          />
        }
        title={title}
        detail={exitCode !== null && `Exited with code ${exitCode}`}
        selected={selected}
        onOpen={() => shell.present({ kind: "terminal", terminalId: id })}
        onHold={() => setActing(true)}
      />
      <Sheet label="Terminal actions" open={acting} onOpenChange={setActing}>
        <h2 className="sheet-title truncate">{title}</h2>
        <div className="sheet-rows">
          <SheetAction
            negative
            icon={<X size={14} aria-hidden />}
            onSelect={() => void shell.closeTerminal(id)}
          >
            Close terminal
          </SheetAction>
        </div>
      </Sheet>
    </>
  );
}

function SubagentItem({ session, selected }: { session: Session; selected: boolean }) {
  const shell = useMobileShell();
  const now = useNow(1000);
  const title = useDaemonState((state) => childTitle(session, state));
  const { status, createdAt } = session;
  const labels = { approval: "Approval", input: "Input" } as const;
  return (
    <RailItem
      icon={<HarnessGlyph target={session.target} />}
      title={title}
      detail={
        status === "approval" || status === "input" ? (
          <span className="row-status" data-status={status}>
            {labels[status]}
          </span>
        ) : status === "working" ? (
          `Running · ${formatRunning(createdAt, now)}`
        ) : (
          statusLabel(session)
        )
      }
      selected={selected}
      onOpen={() => shell.present({ kind: "subagents", openSessionId: session.id })}
    />
  );
}

function Sections({ controller, stage }: Pick<OpenWorkbench, "controller" | "stage">) {
  const { mainId } = controller;
  const shell = useMobileShell();
  const sideChats = useSideChats(mainId);
  const subagents = useSubagents(mainId);
  const artifacts = useArtifacts(mainId);
  const terminals = useDaemonState((state) => state.terminals);
  const sessions = useDaemonState((state) => state.sessions);
  const family = familyOf(sessions, mainId);
  const shown = shownSession(stage);
  const selected = tabId(stage);
  const [chatting, running] = [unsettled(sideChats), activeSubagents(subagents)];
  const sideChat = (session: Session) => (
    <SideChatItem key={session.id} session={session} selected={session.id === shown} />
  );
  const subagent = (session: Session) => (
    <SubagentItem key={session.id} session={session} selected={session.id === shown} />
  );
  return (
    <ScrollPane className="rail-scroll">
      <RailSection title="Chats" add={{ label: "New side chat", run: shell.newSideChat }}>
        <RailItem
          icon={<MessageSquare size={14} aria-hidden />}
          title="Main chat"
          selected={controller.isRoot(stage)}
          onOpen={() => shell.present(controller.root)}
        />
        {chatting.map(sideChat)}
        <RailDisclosure title="Settled" preference="sideChats.settled">
          {sideChats.filter((session) => !chatting.includes(session)).map(sideChat)}
        </RailDisclosure>
      </RailSection>
      <RailSection title="Terminals" add={{ label: "New terminal", run: shell.newTerminal }}>
        {Object.values(terminals)
          .filter(({ sessionId }) => family.has(sessionId))
          .toSorted((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
          .map((terminal) => (
            <TerminalItem
              key={terminal.id}
              terminal={terminal}
              selected={selected === `terminal:${terminal.id}`}
            />
          ))}
      </RailSection>
      <RailSection title="Subagents" count={running.length}>
        {running.map(subagent)}
        <RailDisclosure title="Completed" preference="subagents.completed">
          {subagents.filter((session) => !running.includes(session)).map(subagent)}
        </RailDisclosure>
      </RailSection>
      <RailSection title="Artifacts">
        {artifacts.map((artifact) => {
          const Icon = artifact.kind === "widget" ? ChartColumn : FileText;
          const tab = artifactTab(artifact.sessionId, artifact);
          return (
            <RailItem
              key={artifact.artifactId}
              icon={<Icon size={14} className="rail-icon-live" aria-hidden />}
              title={artifact.title}
              selected={selected === tabId(tab)}
              onOpen={() => shell.present(tab)}
            />
          );
        })}
      </RailSection>
    </ScrollPane>
  );
}

export function WorkspaceRail(props: Pick<OpenWorkbench, "controller" | "stage">) {
  const shell = useMobileShell();
  const { rail, drawer } = useMobileState(shell);
  const compact = usePosture() === "compact";
  const open = props.controller.mainId !== null;
  const modal = compact && drawer && open;
  useBackLayer(modal, shell.closeDrawer);
  if (compact) {
    return (
      <Dialog.Root open={modal} onOpenChange={(next) => !next && shell.closeDrawer()}>
        <Dialog.Portal>
          <Dialog.Backdrop className="scrim" />
          <Dialog.Popup className="rail drawer" data-side="end" aria-label="Workspace">
            <header className="rail-header">
              <Dialog.Title className="rail-title">Workspace</Dialog.Title>
              <Dialog.Close className="bar-button" aria-label="Close">
                <X size={16} aria-hidden />
              </Dialog.Close>
            </header>
            <Sections {...props} />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    );
  }
  return (
    open &&
    rail === "workspace" && (
      <aside className="rail" data-side="end" aria-label="Workspace">
        <header className="rail-header">
          <h2 className="rail-title">Workspace</h2>
        </header>
        <Sections {...props} />
      </aside>
    )
  );
}
