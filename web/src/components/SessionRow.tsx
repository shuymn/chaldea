import { ContextMenu } from "@base-ui/react/context-menu";
import { Archive, Check, Link, Pencil, Undo2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";

import { useNow } from "../client/clock";
import { useDaemon, useDaemonState } from "../client/context";
import { sessionLink } from "../client/route";
import { hostBridge } from "../host/bridge";
import { useDrag, type DragItem } from "../host/drag";
import { useMobile } from "../host/posture";
import { useWorkspaceController } from "../host/workspace";
import { useHold } from "../input/useHold";
import { useImeGuard } from "../input/useImeGuard";
import { formatElapsed } from "../state/format";
import type { Session } from "../state/protocol";
import {
  isProminent,
  isRunning,
  sessionLocation,
  sessionTitle,
  type SectionName,
} from "../state/sessions";
import { sessionDrag } from "./drag-items";
import { HarnessGlyph } from "./HarnessGlyph";
import { ScrollPane } from "./ScrollPane";
import { Sheet, SheetAction } from "./Sheet";

export function RowStatus({ session }: { session: Session }) {
  const now = useNow(30_000);
  if (session.lifecycle === "archived") {
    return <span className="row-status">Archived</span>;
  }
  const labels = { approval: "Approval", input: "Input", failed: "Failed" } as const;
  const { status } = session;
  if (status === "approval" || status === "input" || status === "failed") {
    return (
      <span className="row-status" data-status={status}>
        {labels[status]}
      </span>
    );
  }
  return <span className="row-status">{formatElapsed(session.updatedAt, now)}</span>;
}

function useLifecycle({ id: sessionId }: Session) {
  const daemon = useDaemon();
  return (lifecycle: Session["lifecycle"]) =>
    void daemon.attempt("session.lifecycle.set", { sessionId, lifecycle });
}

export function LifecycleAction({ session }: { session: Session }) {
  const setLifecycle = useLifecycle(session);
  if (session.lifecycle !== "active") {
    return (
      <button
        type="button"
        className="row-action"
        data-drag-exempt
        data-click-guard
        aria-label={session.lifecycle === "settled" ? "Unsettle" : "Restore"}
        onClick={() => setLifecycle("active")}
      >
        <Undo2 size={12} aria-hidden />
      </button>
    );
  }
  if (isRunning(session)) {
    return null;
  }
  return (
    <button
      type="button"
      className="row-action"
      data-drag-exempt
      data-click-guard
      aria-label="Settle"
      onClick={() => setLifecycle("settled")}
    >
      <Check size={12} aria-hidden />
    </button>
  );
}

export function RenameField(props: { title: string; onDone: (title: string | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => input.current?.select(), []);
  const finish = (title: string | null) => {
    if (!finished.current) {
      finished.current = true;
      props.onDone(title);
    }
  };
  const ime = useImeGuard((event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finish((event.target as HTMLInputElement).value);
    } else if (event.key === "Escape") {
      finish(null);
    }
  });
  return (
    <input
      autoComplete="off"
      data-1p-ignore
      ref={input}
      className="row-rename"
      aria-label="Session title"
      defaultValue={props.title}
      onBlur={(event) => finish(event.target.value)}
      onCompositionEnd={ime.onCompositionEnd}
      onKeyDown={ime.onKeyDown}
    />
  );
}

function MenuActions(props: { session: Session; onRename: () => void; onCopyLink: () => void }) {
  const { session, onRename, onCopyLink } = props;
  const setLifecycle = useLifecycle(session);
  return (
    <ScrollPane>
      <ContextMenu.Item className="menu-item" onClick={onRename}>
        <Pencil size={14} aria-hidden />
        Rename
      </ContextMenu.Item>
      <ContextMenu.Item className="menu-item" onClick={onCopyLink}>
        <Link size={14} aria-hidden />
        Copy session link
      </ContextMenu.Item>
      {session.lifecycle !== "archived" && (
        <>
          <ContextMenu.Separator className="menu-separator" />
          <ContextMenu.Item
            className="menu-item menu-item-negative"
            data-click-guard
            onClick={() => setLifecycle("archived")}
          >
            <Archive size={14} aria-hidden />
            Archive
          </ContextMenu.Item>
        </>
      )}
    </ScrollPane>
  );
}

export function SheetActions({ session, onRename }: { session: Session; onRename: () => void }) {
  const setLifecycle = useLifecycle(session);
  const { lifecycle } = session;
  return (
    <div className="sheet-rows">
      {lifecycle === "active" ? (
        <SheetAction
          icon={<Check size={14} aria-hidden />}
          disabled={isRunning(session)}
          onSelect={() => setLifecycle("settled")}
        >
          Settle
        </SheetAction>
      ) : (
        <SheetAction icon={<Undo2 size={14} aria-hidden />} onSelect={() => setLifecycle("active")}>
          {lifecycle === "settled" ? "Unsettle" : "Restore"}
        </SheetAction>
      )}
      <SheetAction icon={<Pencil size={14} aria-hidden />} onSelect={onRename}>
        Rename
      </SheetAction>
      {lifecycle !== "archived" && (
        <SheetAction
          negative
          icon={<Archive size={14} aria-hidden />}
          onSelect={() => setLifecycle("archived")}
        >
          Archive
        </SheetAction>
      )}
    </div>
  );
}

type SessionItemProps = {
  session: Session;
  detail: string;
  actions: ReactNode;
  selected?: boolean;
  managed?: boolean;
  describe: (title: string) => DragItem;
  onOpen: (event: MouseEvent) => void;
  onHold?: (held: boolean) => void;
};

export function SessionItem(props: SessionItemProps) {
  const { session, detail, actions, selected = false, managed = true, onOpen, onHold } = props;
  const daemon = useDaemon();
  const coordinator = useDrag();
  const title = useDaemonState((state) => sessionTitle(session, state.transcripts[session.id]));
  const [renaming, setRenaming] = useState(false);
  const active = useRef({ menu: false, renaming: false });
  const syncHold = () => onHold?.(active.current.menu || active.current.renaming);
  useEffect(() => () => onHold?.(false), [onHold]);

  const startRename = () => {
    active.current.renaming = true;
    setRenaming(true);
    syncHold();
  };
  const finishRename = (renamed: string | null) => {
    active.current.renaming = false;
    setRenaming(false);
    syncHold();
    const next = renamed?.trim();
    if (next && next !== title) {
      void daemon.attempt("session.rename", { sessionId: session.id, title: next });
    }
  };
  const copyLink = () =>
    hostBridge()
      .copyText(sessionLink(session.id))
      .catch((error: unknown) => daemon.report(error));

  const mobile = useMobile();
  const [acting, setActing] = useState(false);
  const act = (open: boolean) => {
    active.current.menu = open;
    syncHold();
    setActing(open);
  };
  const hold = useHold(mobile && managed && !renaming, () => act(true));
  const drag = coordinator.source(() => props.describe(title));
  const row = {
    className: "session-row",
    "data-session": session.id,
    "data-selected": selected || undefined,
    "data-prominent": isProminent(session) || undefined,
  };
  const content = (
    <>
      {!renaming && (
        <button
          type="button"
          className="row-open"
          aria-current={selected ? "page" : undefined}
          aria-label={title}
          onClick={onOpen}
        />
      )}
      <div className="row-heading">
        <HarnessGlyph target={session.target} />
        {renaming ? (
          <RenameField title={title} onDone={finishRename} />
        ) : (
          <span className="row-title truncate">{title}</span>
        )}
      </div>
      <div className="row-details">
        <span className="row-location truncate">{detail}</span>
        <RowStatus session={session} />
      </div>
      {!mobile && <div className="row-actions">{actions}</div>}
    </>
  );

  if (mobile) {
    return (
      <>
        <div {...row} {...hold}>
          {content}
        </div>
        <Sheet
          label="Session actions"
          open={acting}
          onOpenChange={act}
          finalFocus={() => !document.querySelector(".row-rename")}
        >
          <h2 className="sheet-title truncate">{title}</h2>
          <SheetActions session={session} onRename={startRename} />
        </Sheet>
      </>
    );
  }
  return (
    <ContextMenu.Root
      disabled={!managed}
      onOpenChange={(open) => {
        active.current.menu = open;
        syncHold();
      }}
    >
      <ContextMenu.Trigger {...row} {...drag}>
        {content}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="floating">
          <ContextMenu.Popup
            className="menu"
            finalFocus={() => !document.querySelector(".row-rename")}
          >
            <MenuActions
              session={session}
              onRename={startRename}
              onCopyLink={() => void copyLink()}
            />
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

type SessionRowProps = {
  session: Session;
  selected: boolean;
  section: SectionName;
  onOpen: (sessionId: string) => void;
  onHold: (id: string, section: SectionName, held: boolean) => void;
};

export function SessionRow({ session, selected, section, onOpen, onHold }: SessionRowProps) {
  const workspace = useWorkspaceController();
  const location = useDaemonState((state) =>
    sessionLocation(
      session,
      state.hosts.find(({ id }) => id === session.host)?.name ?? session.host,
      state.scratchDir,
    ),
  );
  const { id } = session;
  const hold = useCallback((held: boolean) => onHold(id, section, held), [onHold, id, section]);
  return (
    <SessionItem
      session={session}
      detail={location}
      selected={selected}
      actions={<LifecycleAction session={session} />}
      describe={(title) => sessionDrag(workspace, session, title)}
      onOpen={() => onOpen(id)}
      onHold={hold}
    />
  );
}
