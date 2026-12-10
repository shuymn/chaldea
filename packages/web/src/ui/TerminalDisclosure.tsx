// The selected thread's terminal control (docs/design/t2-terminal.md §2.1): a button, closed
// by default. Its click is the only thing that opens or closes the view, and the only
// place that changes the open intent and records the credential generation for it. Opening loads the
// terminal chunk behind a `lazy()` boundary, so first paint fetches neither its JS nor its
// WASM. Closing hides the view (`hidden`), which ends its attempt and keeps the last screen;
// opening again does not reattach (only Redraw does, D5). A thread switch, or leaving the
// terminal surface, unmounts it. A chunk that fails to load shows Reload and asks for no ticket.
//
// "Answer in terminal" (docs/design/t2-terminal.md §6.0 "Loading", "Card mode") opens the view
// through this same gesture: the banner's click records the credential generation in use then
// (App.tsx selects the thread first when it is another one and shows its terminal surface), and the disclosure of that thread
// sets its `Intent` with it, exactly as its button would, then hands the card to the view.

import { Component, lazy, type ReactNode, Suspense, useEffect, useRef, useState } from "react";

import type { CredentialView, DisclosureIntent } from "../terminal/attach";
import type { AnswerRequest, CardPort } from "../terminal/keys";

const TerminalView = lazy(() => import("../terminal/TerminalView"));

class LoadBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <p role="status" className="flex flex-wrap items-center gap-2 text-sm">
        <span>The terminal could not load.</span>
        <button type="button" className="control" onClick={() => location.reload()}>
          Reload
        </button>
      </p>
    );
  }
}

/**
 * The view's intent, set only by the button's click: whether the view is wanted, and the
 * credential generation that click saw. The view follows it synchronously.
 */
class Intent implements DisclosureIntent {
  private open = false;
  private gen: string | null | undefined = undefined;
  private readonly listeners = new Set<() => void>();

  shown = () => this.open;
  generation = () => this.gen;
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  set(open: boolean, generation: string | null | undefined): void {
    this.open = open;
    if (open) this.gen = generation;
    for (const l of this.listeners) l();
  }
}

/** An "Answer in terminal" click: its card, and the credential generation the click saw. */
export interface AnswerTarget {
  readonly thread: string;
  readonly approvalId: string;
  readonly generation: string | null | undefined;
  readonly seq: number;
  /** The Answer button, when focus was on it or on nothing at the click (`AnswerRequest.from`). */
  readonly from: Element | null;
}

export function TerminalDisclosure(props: {
  thread: string;
  codex: boolean;
  credential: CredentialView;
  cards: CardPort;
  answer: AnswerTarget | null;
  /** The answer was taken: a later mount of this thread must not take it again. */
  onAnswered: (seq: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  const [intent] = useState(() => new Intent());
  const [bind, setBind] = useState<AnswerRequest | null>(null);
  const answered = useRef<number | null>(null);
  const panel = `${props.thread}-terminal`;
  /** The one open/close path: the button's click, and "Answer in terminal" with its click's generation. */
  const show = (next: boolean, generation: string | null | undefined) => {
    intent.set(next, generation);
    setOpen(next);
    if (next) setOpened(true);
    // An answer belongs to the opening it came with: closing drops it, also before the view
    // loaded, so a later ordinary open binds nothing.
    else setBind(null);
  };
  const { answer, thread, onAnswered } = props;
  useEffect(() => {
    if (answer === null || answer.thread !== thread || answered.current === answer.seq) return;
    answered.current = answer.seq;
    onAnswered(answer.seq);
    // A click from before a re-pairing (another generation) is consumed and does nothing: the
    // gesture is scoped to the credential it saw, as the button's is.
    if (answer.generation !== props.credential.generation()) return;
    // An open view stays as it is (only Redraw reattaches, D5); a closed one opens.
    if (!intent.shown()) show(true, answer.generation);
    setBind({ approvalId: answer.approvalId, from: answer.from });
  });
  return (
    <div className="px-3 pb-3">
      <button
        type="button"
        className="control font-semibold"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => show(!open, props.credential.generation())}
      >
        {open ? "Close terminal" : "Open terminal"}
      </button>
      <div id={panel} hidden={!open}>
        {opened && (
          <LoadBoundary>
            <Suspense fallback={<p className="text-sm">Loading the terminal…</p>}>
              <TerminalView
                thread={props.thread}
                codex={props.codex}
                credential={props.credential}
                intent={intent}
                cards={props.cards}
                answer={bind}
              />
            </Suspense>
          </LoadBoundary>
        )}
      </div>
    </div>
  );
}
