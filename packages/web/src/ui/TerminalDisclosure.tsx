// The "Terminal" disclosure of the selected thread (docs/design/t2-terminal.md §2.1): closed
// by default. Opening it loads the terminal chunk behind a `lazy()` boundary, so first paint
// fetches neither its JS nor its WASM. Closing it hides the view, which ends its attempt and
// keeps the last screen; showing it again does not reattach (only Redraw does, D5). A thread
// switch unmounts it. A chunk that fails to load shows Reload and asks for no ticket.

import { Component, lazy, type ReactNode, Suspense, useRef, useState } from "react";

import type { CredentialView, DisclosureIntent } from "../terminal/attach";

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
 * The disclosure's intent, owned here and set at the activation gesture itself: a summary
 * click (Enter and Space on it dispatch one too) runs before the `toggle` event, which the
 * browser queues and may coalesce. A toggle with no gesture (a script setting `open`) sets it
 * then.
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

  set(open: boolean, generation: () => string | null | undefined): void {
    if (open === this.open) return;
    this.open = open;
    if (open) this.gen = generation();
    for (const l of this.listeners) l();
  }
}

export function TerminalDisclosure(props: { thread: string; codex: boolean; credential: CredentialView }) {
  const [opened, setOpened] = useState(false);
  const [intent] = useState(() => new Intent());
  const details = useRef<HTMLDetailsElement>(null);
  const set = (open: boolean) => {
    if (open) setOpened(true);
    intent.set(open, () => props.credential.generation());
  };
  return (
    <details ref={details} className="px-3 pb-3" onToggle={(e) => set(e.currentTarget.open)}>
      {/* The click toggles `open` after this handler: the new intent is its opposite. */}
      <summary className="font-semibold" onClick={() => set(!(details.current?.open ?? false))}>
        Terminal
      </summary>
      {opened && (
        <LoadBoundary>
          <Suspense fallback={<p className="text-sm">Loading the terminal…</p>}>
            <TerminalView thread={props.thread} codex={props.codex} credential={props.credential} intent={intent} />
          </Suspense>
        </LoadBoundary>
      )}
    </details>
  );
}
