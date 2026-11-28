// The "Terminal" disclosure of the selected thread (docs/design/t2-terminal.md §2.1): closed
// by default. Opening it loads the terminal chunk behind a `lazy()` boundary, so first paint
// fetches neither its JS nor its WASM. Closing it hides the view, which ends its attempt and
// keeps the last screen; showing it again does not reattach (only Redraw does, D5). A thread
// switch unmounts it. A chunk that fails to load shows Reload and asks for no ticket.

import { Component, lazy, type ReactNode, Suspense, useState } from "react";

import type { CredentialView } from "../terminal/attach";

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

export function TerminalDisclosure(props: { thread: string; codex: boolean; credential: CredentialView }) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  // The credential generation of the latest open gesture, taken before the chunk or the WASM
  // loads: the view's first attempt is scoped to it (attach.ts).
  const [scope, setScope] = useState<string | null | undefined>(undefined);
  return (
    <details
      className="px-3 pb-3"
      onToggle={(e) => {
        const now = e.currentTarget.open;
        if (now) {
          setScope(props.credential.generation());
          setOpened(true);
        }
        setOpen(now);
      }}
    >
      <summary className="font-semibold">Terminal</summary>
      {opened && (
        <LoadBoundary>
          <Suspense fallback={<p className="text-sm">Loading the terminal…</p>}>
            <TerminalView
              thread={props.thread}
              codex={props.codex}
              credential={props.credential}
              shown={open}
              scope={scope}
            />
          </Suspense>
        </LoadBoundary>
      )}
    </details>
  );
}
