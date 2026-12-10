// The thread list: one group per `rows.ts` group, each row once, with its name, one line saying
// why it is in its group, and "Answer" on a waiting permission or decision. A row without a
// valid thread copy is labelled "last known" or "unavailable" (F1); a followed row whose
// stream failed shows the failure and a retry. The rows on screen (IntersectionObserver over
// the row nodes themselves, so a row that changes group stays observed) are reported once
// scrolling settles: no scroll event and no visibility change for 250 ms; while the list
// itself is hidden, the last rows stand.

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import { listRows, type RowView, rowView, type State } from "../sync/state";
import { lastSegment, when } from "./Conversation";
import { GROUPS, type Group, groupOf, rowFacts, type RowLine } from "./rows";

export const SETTLE_MS = 250;

const HEADING: Record<Group, string> = { waiting: "Waiting for you", working: "Working", quiet: "Quiet" };

type AnswerCard = (thread: string, approvalId: string, button: HTMLButtonElement) => void;

function Row(props: {
  view: RowView;
  line: RowLine;
  selected: boolean;
  observe: (el: HTMLLIElement | null) => (() => void) | undefined;
  onSelect: (thread: string) => void;
  onAnswer: AnswerCard;
  onDecision: (thread: string) => void;
  onRetry: () => void;
}) {
  const { view, line, selected } = props;
  const { info } = view;
  const sub = `${info.agent} · ${lastSegment(info.cwd)}`;
  const answer = line.answer;
  return (
    <li
      ref={props.observe}
      data-thread={info.thread_id}
      data-group={line.group}
      className="border-b border-neutral-300 dark:border-neutral-700"
    >
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={() => props.onSelect(info.thread_id)}
        className="block w-full px-3 py-2 text-start hover:bg-neutral-100 aria-[current=true]:bg-neutral-200 dark:hover:bg-neutral-800 dark:aria-[current=true]:bg-neutral-700"
      >
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="break-all font-semibold" dir="auto" title={info.name === null ? info.cwd : undefined}>
            {info.name !== null ? `@${info.name}` : sub}
          </span>
          {line.chip !== null && (
            <span className="text-sm" data-chip={line.chip}>
              {line.chip}
            </span>
          )}
          {view.label && <span className="text-sm italic">{view.label}</span>}
          {line.at !== null && (
            <time className="ms-auto text-sm" dateTime={line.at}>
              {when(line.at)}
            </time>
          )}
        </span>
        <span className="block break-words text-sm" dir="auto" data-line="">
          {line.line}
        </span>
        {info.name !== null && (
          <span className="block truncate text-sm" dir="auto" title={info.cwd}>
            {sub}
          </span>
        )}
        {view.retrying && <span className="block text-sm italic">reads failing, retrying</span>}
      </button>
      {answer !== null && (
        <p className="px-3 pb-2">
          <button
            type="button"
            className="control"
            data-answer=""
            onClick={(ev) =>
              answer.kind === "permission"
                ? props.onAnswer(info.thread_id, answer.approvalId, ev.currentTarget)
                : props.onDecision(info.thread_id)
            }
          >
            Answer
          </button>
        </p>
      )}
      {view.error && (
        <p className="flex flex-wrap items-center gap-2 px-3 pb-2 text-sm">
          <span>{view.error.message}</span>
          <button type="button" className="control" onClick={props.onRetry}>
            Retry
          </button>
        </p>
      )}
    </li>
  );
}

export function ThreadList(props: {
  state: State;
  onSelect: (thread: string) => void;
  onAnswer: AnswerCard;
  onDecision: (thread: string) => void;
  onVisible: (threads: string[]) => void;
  onRetry: () => void;
}) {
  const { state, onVisible } = props;
  const rows = listRows(state).map((r) => ({ view: rowView(state, r), line: groupOf(rowFacts(state, r)) }));
  const navRef = useRef<HTMLElement>(null);
  const io = useRef<IntersectionObserver | null>(null);
  const nodes = useRef(new Set<HTMLLIElement>());
  const visible = useRef(new Set<string>());
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);
  const report = useRef(onVisible);
  report.current = onVisible;
  const ids = rows.map((r) => r.view.info.thread_id).join(" ");
  // A row that changes group is a new node: read the focused control from the DOM being
  // replaced, and give the new row's matching control the focus that fell to the body.
  const focused = useRef<{ thread: string; answer: boolean } | null>(null);
  const at = typeof document === "undefined" ? null : document.activeElement;
  const from = at instanceof HTMLElement && navRef.current?.contains(at) ? at.closest<HTMLElement>("li[data-thread]") : null;
  focused.current = from?.dataset.thread === undefined ? null : { thread: from.dataset.thread, answer: at?.hasAttribute("data-answer") ?? false };

  useLayoutEffect(() => {
    const f = focused.current;
    if (f === null || (document.activeElement !== null && document.activeElement !== document.body)) return;
    const li = navRef.current?.querySelector(`li[data-thread="${f.thread}"]`);
    const target = (f.answer ? li?.querySelector<HTMLElement>("[data-answer]") : null) ?? li?.querySelector<HTMLElement>("button");
    target?.focus();
  });

  const observe = useCallback((el: HTMLLIElement | null) => {
    if (el === null) return undefined;
    nodes.current.add(el);
    io.current?.observe(el);
    return () => {
      nodes.current.delete(el);
      io.current?.unobserve(el);
    };
  }, []);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof IntersectionObserver === "undefined") return;
    // Every visibility change and every scroll restarts the settle timer.
    const restart = () => {
      if (settle.current !== null) clearTimeout(settle.current);
      settle.current = setTimeout(() => {
        settle.current = null;
        report.current([...visible.current]);
      }, SETTLE_MS);
    };
    const observer = new IntersectionObserver((entries) => {
      // Hiding the list can deliver non-intersecting entries for rows that did not scroll away.
      if (typeof nav.checkVisibility === "function" && !nav.checkVisibility()) return;
      for (const e of entries) {
        const t = (e.target as HTMLElement).dataset.thread;
        if (!t) continue;
        if (e.isIntersecting) visible.current.add(t);
        else visible.current.delete(t);
      }
      restart();
    });
    io.current = observer;
    for (const li of nodes.current) observer.observe(li);
    // Capture: a scroll of the page or of any container scrolls the rows.
    addEventListener("scroll", restart, { capture: true, passive: true });
    return () => {
      io.current = null;
      observer.disconnect();
      removeEventListener("scroll", restart, { capture: true });
      if (settle.current !== null) clearTimeout(settle.current);
    };
  }, []);

  useEffect(() => {
    const present = new Set(ids.split(" "));
    visible.current = new Set([...visible.current].filter((t) => present.has(t)));
  }, [ids]);

  return (
    <nav ref={navRef} id="threads" aria-label="Threads" className="min-w-0">
      {rows.length === 0 ? (
        <p className="px-3 py-2">No threads yet.</p>
      ) : (
        GROUPS.map((g) => {
          const members = rows.filter((r) => r.line.group === g);
          if (members.length === 0) return null;
          members.sort((a, b) => Number(a.view.info.closed) - Number(b.view.info.closed));
          return (
            <div key={g} data-group-list={g}>
              <h2 className="px-3 pt-3 pb-1 text-sm font-semibold">
                {HEADING[g]} <span className="font-normal">· {members.length}</span>
              </h2>
              <ul>
                {members.map((r) => (
                  <Row
                    key={r.view.info.thread_id}
                    view={r.view}
                    line={r.line}
                    selected={state.selected === r.view.info.thread_id}
                    observe={observe}
                    onSelect={props.onSelect}
                    onAnswer={props.onAnswer}
                    onDecision={props.onDecision}
                    onRetry={props.onRetry}
                  />
                ))}
              </ul>
            </div>
          );
        })
      )}
    </nav>
  );
}
