import { GripVertical, Pencil, Quote as QuoteMark, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useImeGuard } from "../input/useImeGuard";
import type { QueueItem } from "../state/protocol";
import { inOrder, moved } from "../state/queue";
import { ScrollPane } from "./ScrollPane";

const rowSize = 32;
const noItems: readonly QueueItem[] = [];

type Drag = { id: string; from: number; to: number; distance: number };

function QueueEditor({ item, onClose }: { item: QueueItem; onClose: () => void }) {
  const daemon = useDaemon();
  const [text, setText] = useState(item.text);
  const closed = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => input.current?.focus(), []);
  const close = (save: boolean) => {
    if (closed.current) {
      return;
    }
    closed.current = true;
    const { id: itemId, sessionId, quotes = [] } = item;
    if (save && text !== item.text && (text.trim() !== "" || quotes.length > 0)) {
      void daemon.attempt("session.queue.update", { sessionId, itemId, text, quotes });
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
    <input
      ref={input}
      className="queue-input"
      aria-label="Queued message"
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={() => close(true)}
      {...ime}
    />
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
  const grip = useRef<HTMLButtonElement>(null);
  const grabbed = useRef(0);
  const { id: itemId, sessionId, text, quotes = [] } = item;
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
        <span className="queue-text truncate">
          {text || quotes[0]?.comment || quotes[0]?.excerpt}
        </span>
      )}
      {quotes.length > 0 && (
        <span className="queue-quotes" role="img" aria-label={`Quotes: ${quotes.length}`}>
          <QuoteMark size={12} aria-hidden />
          {quotes.length}
        </span>
      )}
      <button
        type="button"
        className="queue-steer"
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
    if (!(await daemon.attempt("session.queue.reorder", { sessionId, itemIds }))) {
      setPending(null);
    }
  };

  return (
    <section className="queue" aria-label="Queued messages">
      <ScrollPane fade className="queue-scroll">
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
