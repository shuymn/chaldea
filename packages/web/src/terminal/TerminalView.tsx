// The terminal view of one thread (docs/design/t2-terminal.md §2.1–§2.4), the lazy chunk's
// entry: App.tsx imports it only when the Terminal disclosure opens, so first paint loads no
// terminal JS or WASM. It renders the attached PTY and passes deliberate input through
// attach.ts; it dispatches nothing to the sync or command state (T2-13).

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { AttachController, type CredentialView, type ViewState } from "./attach";
import { createEmulator, loadGhostty } from "./ghostty";
import { heldText, Latches } from "./latch";
import { OperateSwitch } from "./OperateSwitch";

/** One latch store per page: it outlives views and attempts (§6.0 "Write latch"). */
const latches = new Latches();

const INITIAL: ViewState = {
  attempt: 0,
  phase: "loading",
  launch: null,
  operate: false,
  degraded: false,
  reason: null,
  notice: null,
  latch: { kind: "open" },
  canContinue: false,
};

const noSubscribe = () => () => {};
const initial = () => INITIAL;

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
  /** The disclosure is open; hiding ends the attempt and keeps the last screen (D5). */
  shown: boolean;
  /** The credential generation of the open gesture that asked for the view. */
  scope: string | null | undefined;
}) {
  const { thread, codex, credential, shown, scope } = props;
  const wrapper = useRef<HTMLDivElement>(null);
  const operateRef = useRef<HTMLInputElement>(null);
  const started = useRef(false);
  const [ctl, setCtl] = useState<AttachController | null>(null);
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
    });
    setCtl(c);
    started.current = false;
    return () => c.dispose();
  }, [thread, credential]);
  // The disclosure's current intent: the first attempt starts only while it is open (closing
  // it while the chunk loaded starts nothing); hiding ends the attempt.
  useEffect(() => {
    if (ctl === null) return;
    if (shown && !started.current && wrapper.current) {
      started.current = true;
      ctl.start(wrapper.current, { generation: scope, exit: () => operateRef.current?.focus() });
    } else if (!shown) {
      ctl.hide();
    }
  }, [shown, ctl, scope]);
  const v = useSyncExternalStore(ctl?.subscribe ?? noSubscribe, ctl?.getState ?? initial);
  const held = heldText(v.latch);
  return (
    <section
      aria-label="Terminal view"
      className="terminal flex flex-col gap-2"
      data-phase={v.phase}
      data-latch={v.latch.kind}
      data-attempt={v.attempt}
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
          onClick={() => ctl?.redraw()}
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
      <p className="text-sm" id={`${thread}-terminal-keys`}>
        While operating, every key goes to the CLI; Ctrl+Shift+F6 leaves the terminal for the Operate switch.
      </p>
      {codex && <p className="text-sm">On Windows, Codex may lose typed non-ASCII text.</p>}
      <div ref={wrapper} className="terminal-wrap" data-disconnected={v.phase === "ended" ? "" : undefined} />
    </section>
  );
}
