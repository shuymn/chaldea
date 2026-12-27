import { ContextMenu } from "@base-ui/react/context-menu";
import { Archive, Check, Link, Pencil, Undo2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";

import { useNow } from "../client/clock";
import { useDaemon, useDaemonState } from "../client/context";
import { sessionLink } from "../client/route";
import { hostBridge } from "../host/bridge";
import { useDrag, type DragItem } from "../host/drag";
import { useWorkspaceController } from "../host/workspace";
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

export function LifecycleAction({ session }: { session: Session }) {
  const daemon = useDaemon();
  const sessionId = session.id;
  const setLifecycle = (lifecycle: Session["lifecycle"]) =>
    void daemon.attempt("session.lifecycle.set", { sessionId, lifecycle });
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

function RenameField(props: { title: string; onDone: (title: string | null) => void }) {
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

  const drag = coordinator.source(() => props.describe(title));

  return (
    <ContextMenu.Root
      disabled={!managed}
      onOpenChange={(open) => {
        active.current.menu = open;
        syncHold();
      }}
    >
      <ContextMenu.Trigger
        className="session-row"
        data-session={session.id}
        data-selected={selected || undefined}
        data-prominent={isProminent(session) || undefined}
        {...drag}
      >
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
        <div className="row-actions">{actions}</div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="floating">
          <ContextMenu.Popup
            className="menu"
            finalFocus={() => !document.querySelector(".row-rename")}
          >
            <ScrollPane fade>
              <ContextMenu.Item className="menu-item" onClick={startRename}>
                <Pencil size={14} aria-hidden />
                Rename
              </ContextMenu.Item>
              <ContextMenu.Item className="menu-item" onClick={() => void copyLink()}>
                <Link size={14} aria-hidden />
                Copy session link
              </ContextMenu.Item>
              {session.lifecycle !== "archived" && (
                <>
                  <ContextMenu.Separator className="menu-separator" />
                  <ContextMenu.Item
                    className="menu-item menu-item-negative"
                    data-click-guard
                    onClick={() =>
                      void daemon.attempt("session.lifecycle.set", {
                        sessionId: session.id,
                        lifecycle: "archived",
                      })
                    }
                  >
                    <Archive size={14} aria-hidden />
                    Archive
                  </ContextMenu.Item>
                </>
              )}
            </ScrollPane>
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
  onHold: (id: string, section: SectionName, held: boolean) => void;
};

export function SessionRow({ session, selected, section, onHold }: SessionRowProps) {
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
      onOpen={() => workspace.show(id)}
      onHold={hold}
    />
  );
}
