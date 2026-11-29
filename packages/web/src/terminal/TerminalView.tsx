// The terminal view of one thread (docs/design/t2-terminal.md §2.1–§2.4), the lazy chunk's
// entry: App.tsx imports it only when the terminal button first opens it, so first paint loads no
// terminal JS or WASM. It renders the attached PTY and passes deliberate input through
// attach.ts; it dispatches nothing to the sync or command state (T2-13).

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { AttachController, type CredentialView, type DisclosureIntent, INITIAL_VIEW, type ViewState } from "./attach";
import { createEmulator, loadGhostty } from "./ghostty";
import { KeyBar } from "./KeyBar";
import { type AnswerRequest, CardMemory, type CardPort } from "./keys";
import { heldText, Latches } from "./latch";
import { OperateSwitch } from "./OperateSwitch";

/** One latch store per page: it outlives views and attempts (§6.0 "Write latch"). */
const latches = new Latches();
/** Card mode's memory, per page like the latches. */
const cardMemory = new CardMemory();


const noSubscribe = () => () => {};
const initial = () => INITIAL_VIEW;

function socketUrl(path: string): string {
  const u = new URL(path, location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.toString();
}

function statusText(v: ViewState): string {
  switch (v.phase) {
    case "loading":
      return "Loading the terminal…";
    case "load_failed":
      return "The terminal could not load.";
    case "connecting":
      return "Connecting…";
    case "live":
      return `${v.operate ? "Live · operating" : "Live · read-only"}${v.degraded ? " · the screen may be incomplete; Redraw repaints it" : ""}`;
    case "ended":
      return `Disconnected · last screen (${v.reason ?? "ended"})`;
  }
}

export default function TerminalView(props: {
  thread: string;
  codex: boolean;
  credential: CredentialView;
  /** Opening starts the first attempt; closing ends it and keeps the last screen (D5). */
  intent: DisclosureIntent;
  /** The thread copy's cards and W2's card key path (the page's side, `ui/cardPort.ts`). */
  cards: CardPort;
  answer: AnswerRequest | null;
}) {
  const { thread, codex, credential, intent, cards, answer } = props;
  const wrapper = useRef<HTMLDivElement>(null);
  const operateRef = useRef<HTMLInputElement>(null);
  const [ctl, setCtl] = useState<AttachController | null>(null);
  const hint = `${thread}-terminal-keys`;
  useEffect(() => {
    const c = new AttachController(thread, {
      fetch: (input, init) => fetch(input, init),
      openSocket: (url) => new WebSocket(url),
      socketUrl,
      credential,
      latches,
      loadGhostty: () => loadGhostty(),
      createEmulator: (w, ghostty, swallow) => createEmulator(w, ghostty, swallow),
      pasteId: () => crypto.randomUUID(),
      cards: { port: cards, memory: cardMemory },
    });
    setCtl(c);
    // Follows the intent as it changes, not a later render: the first attempt starts only
    // while it is open (closing it while the chunk loaded starts nothing); closing ends it.
    // `start` acts once: reopening shows the last screen (D5).
    const follow = () => {
      if (!intent.shown()) {
        c.hide();
      } else if (wrapper.current) {
        c.start(wrapper.current, {
          generation: intent.generation(),
          exit: () => operateRef.current?.focus(),
          hint,
        });
      }
    };
    follow();
    const unsubscribe = intent.subscribe(follow);
    return () => {
      unsubscribe();
      c.dispose();
    };
  }, [thread, credential, intent, hint, cards]);
  const v = useSyncExternalStore(ctl?.subscribe ?? noSubscribe, ctl?.getState ?? initial);
  // "Answer in terminal": the bar binds to the card, and the Operate switch takes focus once
  // it can (it is disabled until the view is live).
  const focusOperate = useRef<AnswerRequest | null>(null);
  useEffect(() => {
    if (answer === null || ctl === null) return;
    ctl.answerCard(answer.approvalId);
    focusOperate.current = answer;
  }, [answer, ctl]);
  useEffect(() => {
    const req = focusOperate.current;
    if (req === null) return;
    // An attempt that ended (a disconnected view, a close) drops the Answer, and its handoff
    // with it: a later Redraw is not that opening.
    if (v.phase === "ended" || v.phase === "load_failed") focusOperate.current = null;
    if (v.phase !== "live") return;
    focusOperate.current = null;
    // Only for a click that had the focus (or found none), and only while focus is still on
    // that button or nowhere: the owner may be elsewhere, e.g. composing, while the view loaded.
    const at = document.activeElement;
    if (req.from !== null && (at === req.from || at === null || at === document.body)) operateRef.current?.focus();
  }, [v.phase, answer, ctl]);
  const held = heldText(v.latch);
  return (
    <section
      aria-label="Terminal view"
      className="terminal flex flex-col gap-2"
      data-phase={v.phase}
      data-latch={v.latch.kind}
    >
      <div className="flex flex-wrap items-center gap-2">
        <OperateSwitch
          ref={operateRef}
          checked={v.operate}
          disabled={v.phase !== "live"}
          onChange={(on) => ctl?.setOperate(on)}
        />
        <button
          type="button"
          className="control"
          disabled={v.phase === "loading" || v.phase === "load_failed"}
          // Only while the button's intent is open: a panel shown by other means attaches nothing.
          onClick={() => {
            if (intent.shown()) ctl?.redraw();
          }}
        >
          Redraw
        </button>
        {v.phase === "load_failed" && (
          <button type="button" className="control" onClick={() => location.reload()}>
            Reload
          </button>
        )}
        {/* Outside the input controls, which disable with the attempt: Continue has its own rule. */}
        {v.latch.kind === "held" && (
          <button type="button" className="control" disabled={!v.canContinue} onClick={() => ctl?.continueWrites()}>
            Continue
          </button>
        )}
      </div>
      <div role="status" className="text-sm">
        <p data-terminal-status="">{statusText(v)}</p>
        {held !== null && <p data-held="">{held} Continue lets new input through; nothing held back is sent.</p>}
        {v.notice !== null && <p data-notice="">{v.notice}</p>}
      </div>
      <p className="text-sm" id={hint}>
        While operating, every key goes to the CLI; Ctrl+Shift+Enter leaves the terminal for the Operate switch.
      </p>
      {codex && <p className="text-sm">On Windows, Codex may lose typed non-ASCII text.</p>}
      <div ref={wrapper} className="terminal-wrap" data-disconnected={v.phase === "ended" ? "" : undefined} />
      <KeyBar bar={v.bar} ctl={ctl} id={`${thread}-keybar`} />
    </section>
  );
}
