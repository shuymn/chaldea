import { GripVertical, Image, Pencil, Quote as QuoteMark, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useImeGuard } from "../input/useImeGuard";
import { attachmentsOf, normalized, quotesOf, summaryOf } from "../state/prompt";
import type { QueueItem } from "../state/protocol";
import { inOrder, moved } from "../state/queue";
import { AttachmentSummary } from "./AttachmentImage";
import { QuoteSummary } from "./QuoteSummary";
import { ScrollPane } from "./ScrollPane";

const noItems: readonly QueueItem[] = [];

type Drag = { id: string; from: number; to: number; distance: number };

function QueueEditor({ item, onClose }: { item: QueueItem; onClose: () => void }) {
  const daemon = useDaemon();
  const { id: itemId, sessionId, prompt } = item;
  const [parts, setParts] = useState(() =>
    prompt.parts.some((part) => "text" in part) ? prompt.parts : [...prompt.parts, { text: "" }],
  );
  const closed = useRef(false);
  const editor = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => editor.current?.querySelector("input")?.focus(), []);
  const close = (save: boolean) => {
    if (closed.current) {
      return;
    }
    closed.current = true;
    const edited = normalized(parts);
    const changed = JSON.stringify(edited) !== JSON.stringify(prompt);
    if (save && changed && summaryOf(edited) !== "") {
      void daemon.attempt("session.queue.update", { sessionId, itemId, ...edited });
    }
    onClose();
  };
  const ime = useImeGuard((event) => {
    if (event.key === "Enter" || event.key === "Escape") {
      event.preventDefault();
      close(event.key === "Enter");
    }
  });
  return (
    <div
      ref={editor}
      className="queue-editor"
      onBlur={({ currentTarget, relatedTarget }) => {
        if (!currentTarget.contains(relatedTarget)) {
          close(true);
        }
      }}
    >
      {parts.map((part, index) => {
        if ("quote" in part) {
          // oxlint-disable-next-line react/no-array-index-key -- Parts keep their places while they are edited.
          return <QuoteSummary key={index} quote={part.quote} />;
        }
        if ("attachment" in part) {
          // oxlint-disable-next-line react/no-array-index-key -- Parts keep their places while they are edited.
          return <AttachmentSummary key={index} attachment={part.attachment} />;
        }
        return (
          <input
            autoComplete="off"
            data-1p-ignore
            // oxlint-disable-next-line react/no-array-index-key -- Parts keep their places while they are edited.
            key={index}
            className="queue-input"
            aria-label="Queued message"
            value={part.text}
            onChange={({ target }) => setParts(parts.with(index, { text: target.value }))}
            {...ime}
          />
        );
      })}
    </div>
  );
}

type QueueRowProps = {
  item: QueueItem;
  index: number;
  drag: Drag | null;
  onDrag: (drag: Drag | null) => void;
  onMove: (from: number, to: number) => void;
  last: number;
};

function QueueRow(props: QueueRowProps) {
  const { item, index, drag, onDrag, onMove, last } = props;
  const daemon = useDaemon();
  const [editing, setEditing] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const row = useRef<HTMLLIElement>(null);
  const grip = useRef<HTMLButtonElement>(null);
  const grabbed = useRef(0);
  const { id: itemId, sessionId, prompt } = item;
  const quotes = quotesOf(prompt);
  const attachments = attachmentsOf(prompt);
  const dragged = drag?.id === itemId;
  const drop =
    drag?.to === index && !dragged ? (drag.from < index ? "after" : "before") : undefined;

  const leave = async (command: "session.steer" | "session.queue.remove") => {
    setLeaving(true);
    if (!(await daemon.attempt(command, { sessionId, itemId }))) {
      setLeaving(false);
    }
  };
  const follow = (event: PointerEvent) => {
    if (dragged && grip.current?.hasPointerCapture(event.pointerId)) {
      const rowSize = row.current?.offsetHeight || 1;
      const distance = event.clientY - grabbed.current;
      const to = Math.min(Math.max(index + Math.round(distance / rowSize), 0), last);
      onDrag({ id: itemId, from: index, to, distance });
    }
  };
  const nudge = (event: KeyboardEvent) => {
    if (event.key === "Escape" && dragged) {
      event.preventDefault();
      onDrag(null);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      onMove(index, index + (event.key === "ArrowUp" ? -1 : 1));
    }
  };

  return (
    <li
      ref={row}
      className="queue-row"
      data-queue-item={itemId}
      data-dragged={dragged || undefined}
      data-drop={drop}
      style={dragged ? { translate: `0 ${drag.distance}px` } : undefined}
    >
      <button
        ref={grip}
        type="button"
        className="queue-grip"
        aria-label={`Reorder queued message ${index + 1}`}
        aria-keyshortcuts="ArrowUp ArrowDown"
        onPointerDown={(event) => {
          if (event.button === 0) {
            grabbed.current = event.clientY;
            grip.current?.setPointerCapture(event.pointerId);
            onDrag({ id: itemId, from: index, to: index, distance: 0 });
          }
        }}
        onPointerMove={follow}
        onPointerUp={() => dragged && onMove(drag.from, drag.to)}
        onLostPointerCapture={() => onDrag(null)}
        onKeyDown={nudge}
      >
        <GripVertical size={14} aria-hidden />
      </button>
      {editing ? (
        <QueueEditor item={item} onClose={() => setEditing(false)} />
      ) : (
        <span className="queue-text truncate">{summaryOf(prompt)}</span>
      )}
      {quotes.length > 0 && (
        <span className="queue-quotes" role="img" aria-label={`Quotes: ${quotes.length}`}>
          <QuoteMark size={12} aria-hidden />
          {quotes.length}
        </span>
      )}
      {attachments.length > 0 && (
        <span
          className="queue-attachments"
          role="img"
          aria-label={`Attachments: ${attachments.length}`}
        >
          <Image size={12} aria-hidden />
          {attachments.length}
        </span>
      )}
      <button
        type="button"
        className="queue-steer"
        data-click-guard
        disabled={leaving}
        onClick={() => void leave("session.steer")}
      >
        Steer
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label="Edit queued message"
        onClick={() => setEditing(true)}
      >
        <Pencil size={14} aria-hidden />
      </button>
      <button
        type="button"
        className="icon-button"
        data-click-guard
        aria-label="Remove queued message"
        disabled={leaving}
        onClick={() => void leave("session.queue.remove")}
      >
        <X size={14} aria-hidden />
      </button>
    </li>
  );
}

export function QueueStack({ sessionId }: { sessionId: string }) {
  const daemon = useDaemon();
  const items = useDaemonState((state) => state.queues[sessionId] ?? noItems);
  const [pending, setPending] = useState<{ base: typeof items; ids: string[] } | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const rows = useRef<HTMLOListElement>(null);
  const moving = useRef<string | null>(null);
  const reordering = useRef<Promise<unknown>>(Promise.resolve());
  useLayoutEffect(() => {
    if (moving.current !== null) {
      const row = `[data-queue-item="${CSS.escape(moving.current)}"]`;
      moving.current = null;
      rows.current?.querySelector<HTMLElement>(`${row} .queue-grip`)?.focus();
    }
  });
  const shown = inOrder(items, pending?.base === items ? pending.ids : null);
  if (shown.length === 0) {
    return null;
  }

  const move = async (from: number, to: number) => {
    const ids = shown.map(({ id }) => id);
    const itemIds = moved(ids, from, to);
    if (itemIds.every((id, index) => id === ids[index])) {
      return;
    }
    moving.current = ids[from] ?? null;
    setPending({ base: items, ids: itemIds });
    const reordered = reordering.current.then(() =>
      daemon.attempt("session.queue.reorder", { sessionId, itemIds }),
    );
    reordering.current = reordered;
    if (!(await reordered)) {
      setPending(null);
    }
  };

  return (
    <section className="queue" aria-label="Queued messages">
      <ScrollPane className="queue-scroll">
        <ol ref={rows} className="queue-rows">
          {shown.map((item, index) => (
            <QueueRow
              key={item.id}
              item={item}
              index={index}
              last={shown.length - 1}
              drag={drag}
              onDrag={setDrag}
              onMove={(from, to) => void move(from, to)}
            />
          ))}
        </ol>
      </ScrollPane>
    </section>
  );
}
