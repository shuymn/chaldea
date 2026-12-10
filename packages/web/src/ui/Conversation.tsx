// The conversation surface of the selected thread: a header with "Terminal", the history
// window as conversation items (items.ts) newest at the bottom, the live strip, and the
// composer at the bottom edge. Scrolls to the end once per window after its tail arrives
// and the area is shown, stays at the end while it is in view (also when the area resizes),
// and keeps the item being read in place across "Load older" and "Load newer". An opened
// tool fold stays open when a page adds entries at either end of it. Not a live region: new
// events are announced by the page's one status region.

import { type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { CmdState } from "../commands/reducer";
import { HOST, type State, threadStream } from "../sync/state";
import { type Anchor, marks, restore } from "./anchor";
import { Composer } from "./Composer";
import { foldSummary, type Item, toItems } from "./items";
import { LiveStrip } from "./LiveStrip";
import type { Ops } from "./ops";

const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

function when(ts: string): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : time.format(d);
}

/** The thread's heading: `@name`, else the agent; `agent · <last segment of cwd>`; and the full cwd. */
export function threadTitle(state: State, thread: string): { title: string; sub: string; full: string } {
  const host = state.streams[HOST]?.copy;
  const info = host?.kind === "host" ? host.threads[thread]?.info : undefined;
  if (info === undefined) return { title: "thread", sub: thread, full: thread };
  return { title: info.name !== null ? `@${info.name}` : info.agent, sub: `${info.agent} · ${lastSegment(info.cwd)}`, full: info.cwd };
}

/** The last non-empty segment of a POSIX or Windows path, else the path. */
export function lastSegment(path: string): string {
  return path.split(/[\\/]/).findLast((s) => s !== "") ?? path;
}

function Body(props: { text: { body: string | null; preview: boolean } }) {
  const { body, preview } = props.text;
  if (body === null) return null;
  return (
    <p className="whitespace-pre-wrap break-words" dir="auto">
      {body}
      {preview && <span className="ms-2 text-sm italic">preview</span>}
    </p>
  );
}

/** The first and last seqs of an opened fold, as they were when it was last toggled. */
type Opened = { readonly lo: number; readonly hi: number };

/** Whether `item` is the fold `o` was taken from: it still holds either end. */
const isFold = (item: Item, o: Opened) => (item.lo <= o.lo && o.lo <= item.hi) || (item.lo <= o.hi && o.hi <= item.hi);

function ItemView(props: { item: Item; open: boolean; onToggle: (open: boolean) => void }) {
  const { item } = props;
  switch (item.kind) {
    case "user":
      return (
        <div className="msg-user ms-auto rounded border border-current px-3 py-2">
          <Body text={item.text} />
          <p className="text-end text-sm">
            <time dateTime={item.at}>{when(item.at)}</time>
          </p>
        </div>
      );
    case "assistant":
      return <Body text={item.text} />;
    case "task":
      return (
        <p className="whitespace-pre-wrap break-words" dir="auto">
          <span className="font-semibold">Task {item.state}:</span> {item.summary}
        </p>
      );
    case "approval":
      return (
        <p className="flex flex-wrap gap-x-2 text-sm">
          <span>Permission requested:</span>
          <span className="font-semibold">{item.tool}</span>
          <code className="break-all" dir="auto">
            {item.preview}
          </code>
        </p>
      );
    case "exit":
      return <p className="text-sm">Launch exited: {item.text}</p>;
    case "tools":
      return (
        <details className="text-sm" open={props.open} onToggle={(e) => props.onToggle(e.currentTarget.open)}>
          <summary>{foldSummary(item)}</summary>
          <ol className="ps-4">
            {item.entries.map((e) => (
              <li key={e.seq} data-lo={e.seq} data-hi={e.seq} data-entry="" className="py-1">
                <p className="font-semibold">{e.text.title}</p>
                <Body text={e.text} />
              </li>
            ))}
          </ol>
        </details>
      );
  }
}

function ConversationLog(props: {
  state: State;
  thread: string;
  onOlder: () => void;
  onNewer: () => void;
  onLatest: () => void;
  onRetry: () => void;
}) {
  const { state, thread } = props;
  const stream = state.streams[threadStream(thread)];
  const cursor = stream?.copy?.cursor ?? null;
  const w = state.window?.thread === thread ? state.window : null;
  const items = w === null ? [] : toItems(w.events);
  const last = w?.events.at(-1)?.seq ?? 0;
  const scroller = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const atEndNow = useRef(true);
  const ended = useRef<number | null>(null);
  const seen = useRef<{ window: number; last: number } | null>(null);
  const anchor = useRef<Anchor | null>(null);
  const current = useRef(w);
  current.current = w;
  const [opened, setOpened] = useState<readonly Opened[]>([]);
  const toggle = (item: Item, open: boolean) =>
    setOpened((prev) => {
      const rest = prev.filter((o) => !isFold(item, o));
      const was = rest.length < prev.length;
      if (!open) return was ? rest : prev;
      if (was && prev.some((o) => o.lo === item.lo && o.hi === item.hi)) return prev;
      return [...rest, { lo: item.lo, hi: item.hi }];
    });

  useEffect(() => {
    const el = end.current;
    const root = scroller.current;
    if (el === null || root === null || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries.at(-1);
        if (e === undefined) return;
        atEndNow.current = e.isIntersecting;
        setAtEnd(e.isIntersecting);
      },
      { root },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  /** The first scroll to the end of window `win`, once its tail is in and the area has a height. */
  const firstEnd = (el: HTMLElement, win: NonNullable<typeof w>) => {
    if (win.events.length === 0 || win.pending?.purpose === "tail" || el.clientHeight === 0) return;
    ended.current = win.id;
    el.scrollTop = el.scrollHeight;
    atEndNow.current = true;
  };

  useEffect(() => {
    const el = scroller.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const win = current.current;
      if (win === null) return;
      if (ended.current !== win.id) firstEnd(el, win);
      else if (atEndNow.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    // Scroll events run before resize observations in a frame; the end observer reports later.
    const onScroll = () => {
      atEndNow.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, []);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el === null || w === null) return;
    const before = seen.current;
    seen.current = { window: w.id, last };
    const a = anchor.current;
    if (a !== null && a.window === w.id) {
      if (w.pending !== null) return;
      anchor.current = null;
      restore(el, a);
      return;
    }
    anchor.current = null;
    if (ended.current !== w.id) {
      // A hidden surface measures nothing: the scroll waits until it is shown (a resize).
      firstEnd(el, w);
      return;
    }
    if (before?.window === w.id && last > before.last && w.attached && atEndNow.current) el.scrollTop = el.scrollHeight;
  });

  const page = (go: () => void) => {
    const el = scroller.current;
    if (el !== null && w !== null) anchor.current = { window: w.id, marks: marks(el) };
    go();
  };

  const canOlder = w !== null && w.pending === null && w.lo > 1;
  const canNewer = w !== null && w.pending === null && cursor !== null && w.hi < cursor;
  const error = w?.error ?? stream?.error ?? null;
  const errorLine = error && (
    <p className="flex flex-wrap items-center gap-2 py-2">
      <span>{error.message}</span>
      <button type="button" className="control" onClick={props.onRetry}>
        Retry
      </button>
    </p>
  );
  const errorAt = w?.pending?.purpose === "newer" ? "bottom" : "top";
  const jump = w !== null && (!atEnd || !w.attached);
  return (
    <>
      <div ref={scroller} className="conversation-scroll px-3" data-window-hi={last}>
        {errorAt === "top" && errorLine}
        {w !== null && (w.lo > 1 || w.pending?.purpose === "older") && (
          <p className="py-2 text-center">
            <button type="button" className="control" disabled={!canOlder} onClick={() => page(props.onOlder)}>
              {w.pending?.purpose === "older" ? "Loading older…" : "Load older"}
            </button>
          </p>
        )}
        {w === null || (w.events.length === 0 && w.pending?.purpose === "tail") ? (
          <p className="py-2">Loading the conversation…</p>
        ) : items.length === 0 ? (
          <p className="py-2 text-sm">
            {w.events.length === 0 ? "No messages yet." : "No messages in this part of the history; its events are in Events."}
          </p>
        ) : (
          <ol className="flex flex-col gap-3 py-2">
            {items.map((item) => (
              <li key={item.key} data-lo={item.lo} data-hi={item.hi} data-item={item.kind} className="flex min-w-0 flex-col">
                <ItemView item={item} open={opened.some((o) => isFold(item, o))} onToggle={(open) => toggle(item, open)} />
              </li>
            ))}
          </ol>
        )}
        {w !== null && (canNewer || w.pending?.purpose === "newer") && (
          <p className="py-2 text-center">
            <button type="button" className="control" disabled={!canNewer} onClick={() => page(props.onNewer)}>
              {w.pending?.purpose === "newer" ? "Loading newer…" : "Load newer"}
            </button>
          </p>
        )}
        {errorAt === "bottom" && errorLine}
        {w !== null && !w.attached && <p className="pb-2 text-sm">Showing older history; live events are not added here.</p>}
        <div ref={end} className="h-px" data-end="" />
      </div>
      {jump && (
        <p className="flex justify-end px-3 py-1">
          <button
            type="button"
            className="control"
            onClick={() => {
              const el = scroller.current;
              if (w?.attached && el !== null) el.scrollTop = el.scrollHeight;
              else props.onLatest();
            }}
          >
            Jump to latest
          </button>
        </p>
      )}
    </>
  );
}

export function ConversationSurface(props: {
  state: State;
  cmds: CmdState;
  thread: string;
  ops: Ops;
  onBack: () => void;
  onTerminal: () => void;
  terminalButton: Ref<HTMLButtonElement>;
  onOlder: () => void;
  onNewer: () => void;
  onLatest: () => void;
  onRetry: () => void;
}) {
  const { state, cmds, thread, ops } = props;
  const { title, sub, full } = threadTitle(state, thread);
  return (
    <div className="surface surface-conversation" data-surface="conversation">
      <header className="surface-header flex items-center gap-2 border-b border-neutral-300 px-3 py-2 dark:border-neutral-700">
        <button type="button" className="back-to-list control shrink-0" aria-label="Back to threads" onClick={props.onBack}>
          <span aria-hidden="true">‹</span>
        </button>
        <div className="me-auto min-w-0">
          <h2 id="conversation-heading" tabIndex={-1} className="truncate text-lg font-semibold" dir="auto" title={title}>
            {title}
          </h2>
          <p className="truncate text-sm" dir="auto" title={full}>
            {sub}
          </p>
        </div>
        <button ref={props.terminalButton} type="button" className="control shrink-0" onClick={props.onTerminal}>
          Terminal
        </button>
      </header>
      <ConversationLog
        state={state}
        thread={thread}
        onOlder={props.onOlder}
        onNewer={props.onNewer}
        onLatest={props.onLatest}
        onRetry={props.onRetry}
      />
      <LiveStrip state={state} cmds={cmds} thread={thread} ops={ops} />
      <Composer state={state} cmds={cmds} thread={thread} ops={ops} />
    </div>
  );
}
