import { ContextMenu } from "@base-ui/react/context-menu";
import { Archive, Check, Link, Pencil, Square, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { openSession, sessionHash } from "../client/route";
import { hostBridge } from "../host/bridge";
import { useImeGuard } from "../input/useImeGuard";
import { formatElapsed } from "../state/format";
import type { Session } from "../state/protocol";
import { isProminent, isRunning, sessionLocation, sessionTitle } from "../state/sessions";
import { HarnessGlyph } from "./HarnessGlyph";
import { useNow } from "./useNow";

function RowStatus({ session }: { session: Session }) {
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
        aria-label={session.lifecycle === "settled" ? "Unsettle" : "Restore"}
        onClick={() => setLifecycle("active")}
      >
        <Undo2 size={12} aria-hidden />
      </button>
    );
  }
  return isRunning(session) ? (
    <button
      type="button"
      className="row-action"
      aria-label="Stop"
      onClick={() => void daemon.attempt("session.cancel", { sessionId })}
    >
      <Square size={12} aria-hidden />
    </button>
  ) : (
    <button
      type="button"
      className="row-action"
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

export function SessionRow({ session, selected }: { session: Session; selected: boolean }) {
  const daemon = useDaemon();
  const title = useDaemonState((state) => sessionTitle(session, state.transcripts[session.id]));
  const location = useDaemonState((state) =>
    sessionLocation(
      session,
      state.hosts.find(({ id }) => id === session.host)?.name ?? session.host,
      state.scratchDir,
    ),
  );
  const [renaming, setRenaming] = useState(false);

  const finishRename = (renamed: string | null) => {
    setRenaming(false);
    const next = renamed?.trim();
    if (next && next !== title) {
      void daemon.attempt("session.rename", { sessionId: session.id, title: next });
    }
  };
  const copyLink = () =>
    hostBridge()
      .copyText(new URL(sessionHash(session.id), window.location.href).href)
      .catch((error: unknown) => daemon.report(error));

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger
        className="session-row"
        data-session={session.id}
        data-selected={selected || undefined}
        data-prominent={isProminent(session) || undefined}
      >
        {!renaming && (
          <button
            type="button"
            className="row-open"
            aria-current={selected ? "page" : undefined}
            aria-label={title}
            onClick={() => openSession(session.id)}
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
            <ContextMenu.Item className="menu-item" onClick={() => setRenaming(true)}>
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
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
