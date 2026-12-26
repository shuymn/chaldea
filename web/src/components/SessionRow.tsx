import { ContextMenu } from "@base-ui/react/context-menu";
import { Archive, Check, Link, Pencil, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useNow } from "../client/clock";
import { useDaemon, useDaemonState } from "../client/context";
import { sessionLink } from "../client/route";
import { hostBridge } from "../host/bridge";
import { useDrag } from "../host/drag";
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

function RowAction({ session }: { session: Session }) {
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

export function SessionRow({
  session,
  selected,
  section,
  onHold,
}: {
  session: Session;
  selected: boolean;
  section?: SectionName;
  onHold?: (id: string, section: SectionName, held: boolean) => void;
}) {
  const daemon = useDaemon();
  const workspace = useWorkspaceController();
  const coordinator = useDrag();
  const title = useDaemonState((state) => sessionTitle(session, state.transcripts[session.id]));
  const location = useDaemonState((state) =>
    sessionLocation(
      session,
      state.hosts.find(({ id }) => id === session.host)?.name ?? session.host,
      state.scratchDir,
    ),
  );
  const [renaming, setRenaming] = useState(false);
  const active = useRef({ menu: false, renaming: false });
  const syncHold = () => {
    if (section) {
      onHold?.(session.id, section, active.current.menu || active.current.renaming);
    }
  };
  useEffect(() => {
    return () => {
      if (section) {
        onHold?.(session.id, section, false);
      }
    };
  }, [onHold, section, session.id]);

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

  const drag = coordinator.source(() => sessionDrag(workspace, session, title));

  return (
    <ContextMenu.Root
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
            onClick={() => workspace.show(session.id)}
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
          <span className="row-location truncate">{location}</span>
          <RowStatus session={session} />
        </div>
        <RowAction session={session} />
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
