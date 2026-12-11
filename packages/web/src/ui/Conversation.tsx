// The conversation surface of the selected thread: a header with "Terminal", the history as
// conversation items, the live strip, and the composer.

import { type Ref, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { type CmdState, draftOf } from "../commands/reducer";
import { HOST, type State, threadStream } from "../sync/state";
import { type Anchor, marks, restore } from "./anchor";
import { Composer } from "./Composer";
import { type Decision, draftIsEmptyOrFill, fill, parseDecision } from "./decision";
import { foldSummary, type Item, toItems } from "./items";
import { LiveStrip } from "./LiveStrip";
import type { Ops } from "./ops";
import { pendingReportSeq } from "./rows";

const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

export function when(ts: string): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : time.format(d);
}

export function threadTitle(state: State, thread: string): { title: string; sub: string; full: string } {
  const host = state.streams[HOST]?.copy;
  const info = host?.kind === "host" ? host.threads[thread]?.info : undefined;
  if (info === undefined) return { title: "thread", sub: thread, full: thread };
  return { title: info.name !== null ? `@${info.name}` : info.agent, sub: `${info.agent} · ${lastSegment(info.cwd)}`, full: info.cwd };
}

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

type Opened = { readonly lo: number; readonly hi: number };

const isFold = (item: Item, o: Opened) => (item.lo <= o.lo && o.lo <= item.hi) || (item.lo <= o.hi && o.hi <= item.hi);

type Fold = Extract<Item, { kind: "tools" }>;

function ItemView(props: { item: Exclude<Item, Fold> }) {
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
  }
}

interface DraftFill {
  readonly draft: string;
  readonly composing: boolean;
  readonly onFill: (text: string) => void;
}

function DecisionCard(props: { decision: Decision; fill: DraftFill }) {
  const { decision: d } = props;
  const { draft, composing } = props.fill;
  const id = useId();
  const open = !composing && draftIsEmptyOrFill(d, draft);
  return (
    <section className="rounded border border-current px-3 py-2" aria-labelledby={`${id}-q`} data-decision={d.id}>
      <p className="text-sm">
        <span className="font-semibold">Decision</span> {d.id}
      </p>
      <p id={`${id}-q`} className="whitespace-pre-wrap break-words" dir="auto">
        {d.question}
      </p>
      {d.options.some((o) => o.text !== o.label) && (
        <ul className="py-1 text-sm">
          {d.options.map((o) => (
            <li key={o.text} className="break-words" dir="auto">
              {o.text}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Options" aria-describedby={`${id}-note`}>
        {d.options.map((o) => {
          const text = fill(d, o.label);
          return (
            <button
              key={o.label}
              type="button"
              className="control"
              disabled={!open}
              aria-pressed={draft === text}
              onClick={() => {
                if (open) props.fill.onFill(text);
              }}
            >
              {o.label}
            </button>
          );
        })}
      </div>
      <p id={`${id}-note`} className="text-sm" data-decision-note="">
        {composing
          ? "Finish composing in the message to fill an option."
          : open
            ? "Tapping an option fills the message below. Edit it, then send."
            : "The message has your own text; clear it to fill an option."}
      </p>
    </section>
  );
}

function ToolFold(props: { item: Fold; open: boolean; onToggle: (open: boolean) => void }) {
  const { item } = props;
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

function ConversationLog(props: {
  state: State;
  thread: string;
  onOlder: () => void;
  onNewer: () => void;
  onLatest: () => void;
  onRetry: () => void;
  fill: DraftFill;
}) {
  const { state, thread } = props;
  const stream = state.streams[threadStream(thread)];
  const cursor = stream?.copy?.cursor ?? null;
  const w = state.window?.thread === thread ? state.window : null;
  const events = w?.events;
  const items = useMemo(() => (events === undefined ? [] : toItems(events)), [events]);
  const report = pendingReportSeq(state, thread);
  const card = useMemo(() => {
    const item = items.find((i) => i.kind === "task" && i.state === "blocked" && i.lo === report);
    const decision = item?.kind === "task" ? parseDecision(item.summary) : null;
    return item !== undefined && decision?.tappable ? { item, decision } : null;
  }, [items, report]);
  const last = w?.events.at(-1)?.seq ?? 0;
  const scroller = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const atEndNow = useRef(true);
  const ended = useRef<number | null>(null);
  const seen = useRef<{ window: number; last: number } | null>(null);
  const anchor = useRef<Anchor | null>(null);
  const [opened, setOpened] = useState<readonly Opened[]>([]);
  const toggle = (item: Item, open: boolean) =>
    setOpened((prev) => {
      if (open && prev.some((o) => o.lo === item.lo && o.hi === item.hi)) return prev;
      const rest = prev.filter((o) => !isFold(item, o));
      if (!open) return rest.length < prev.length ? rest : prev;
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
      // A hidden surface measures nothing: the scroll waits until it is shown.
      if (w.events.length === 0 || w.pending?.purpose === "tail" || el.clientHeight === 0) return;
      ended.current = w.id;
      el.scrollTop = el.scrollHeight;
      atEndNow.current = true;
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
                {item.kind === "tools" ? (
                  <ToolFold item={item} open={opened.some((o) => isFold(item, o))} onToggle={(open) => toggle(item, open)} />
                ) : item === card?.item ? (
                  <DecisionCard decision={card.decision} fill={props.fill} />
                ) : (
                  <ItemView item={item} />
                )}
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
        <div ref={end} className="h-px" />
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
  onAnswer: (approvalId: string, button: HTMLButtonElement) => void;
  terminalButton: Ref<HTMLButtonElement>;
  onOlder: () => void;
  onNewer: () => void;
  onLatest: () => void;
  onRetry: () => void;
}) {
  const { state, cmds, thread, ops } = props;
  const { title, sub, full } = threadTitle(state, thread);
  const [composing, setComposing] = useState(false);
  return (
    <div
      className="surface surface-conversation"
      data-surface="conversation"
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
      onBlur={() => setComposing(false)}
    >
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
        fill={{ draft: draftOf(cmds, thread).text, composing, onFill: (text) => ops.edit(thread, text) }}
      />
      <LiveStrip state={state} cmds={cmds} thread={thread} ops={ops} onAnswer={props.onAnswer} onTerminal={props.onTerminal} />
      <Composer state={state} cmds={cmds} thread={thread} ops={ops} />
    </div>
  );
}
