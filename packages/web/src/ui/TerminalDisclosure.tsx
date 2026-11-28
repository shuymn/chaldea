// The selected thread's terminal control (docs/design/t2-terminal.md §2.1): a button, closed
// by default. Its click is the only thing that opens or closes the view, and the only
// place that changes the open intent and records the credential generation for it. Opening loads the
// terminal chunk behind a `lazy()` boundary, so first paint fetches neither its JS nor its
// WASM. Closing hides the view (`hidden`), which ends its attempt and keeps the last screen;
// opening again does not reattach (only Redraw does, D5). A thread switch unmounts it. A
// chunk that fails to load shows Reload and asks for no ticket.

import { Component, lazy, type ReactNode, Suspense, useState } from "react";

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

export function TerminalDisclosure(props: { thread: string; codex: boolean; credential: CredentialView }) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  const [intent] = useState(() => new Intent());
  const panel = `${props.thread}-terminal`;
  return (
    <div className="px-3 pb-3">
      <button
        type="button"
        className="control font-semibold"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => {
          const next = !open;
          intent.set(next, props.credential.generation());
          setOpen(next);
          if (next) setOpened(true);
        }}
      >
        {open ? "Close terminal" : "Open terminal"}
      </button>
      <div id={panel} hidden={!open}>
        {opened && (
          <LoadBoundary>
            <Suspense fallback={<p className="text-sm">Loading the terminal…</p>}>
              <TerminalView thread={props.thread} codex={props.codex} credential={props.credential} intent={intent} />
            </Suspense>
          </LoadBoundary>
        )}
      </div>
    </div>
  );
}
