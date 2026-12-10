// The live strip between the conversation and the composer, from the thread's copy rather
// than the history window: its open permission cards with "Answer" first (so a capped strip
// never hides them), then its attention notes, then its inputs. A launch note leads to the
// terminal surface, where the launch controls are. Not a live region.

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { hintLaunch } from "../commands/controls";
import { hintText } from "../commands/messages";
import type { CmdState } from "../commands/reducer";
import { type State, threadCopy } from "../sync/state";
import { type Entry, threadEntries, TITLE } from "./attention";
import { Inputs } from "./Inputs";
import type { Ops } from "./ops";
import { cardPreview, visible } from "./preview";

const LAUNCH: ReadonlySet<Entry["kind"]> = new Set([
  "session_start_timeout",
  "startup_stall",
  "input_gate_timeout",
  "resume_blocked",
]);

export function LiveStrip(props: {
  state: State;
  cmds: CmdState;
  thread: string;
  ops: Ops;
  onAnswer: (approvalId: string, button: HTMLButtonElement) => void;
  onTerminal: () => void;
}) {
  const { state, cmds, thread, ops } = props;
  const copy = threadCopy(state, thread);
  const entries = threadEntries(state, thread);
  const active = copy?.inputs.length ?? 0;
  const done = copy?.done.length ?? 0;
  const [open, setOpen] = useState(active > 0);
  useEffect(() => setOpen(active > 0), [active > 0]);
  const strip = useRef<HTMLDivElement>(null);
  const carded = (copy?.cards.length ?? 0) > 0;
  // A first permission is inserted above whatever the owner scrolled to.
  useLayoutEffect(() => {
    if (carded && strip.current !== null) strip.current.scrollTop = 0;
  }, [carded]);
  if (entries.length === 0 && active === 0 && done === 0) return null;
  const hint = hintLaunch(state, thread);
  // A turn that ended with no hook leaves it `unknown`; its `Stop` may not settle, so the
  // queued input can need one more Mark ready (SB14, docs/design/esc-orphan-card.md §2).
  const turnUnknown = copy?.turn === "unknown";
  const named = (id: string | null) => {
    const i = id === null ? undefined : [...(copy?.inputs ?? []), ...(copy?.done ?? [])].find((x) => x.id === id);
    return i === undefined ? null : i.preview.length > 60 ? `${i.preview.slice(0, 60)}…` : i.preview;
  };
  return (
    <div ref={strip} className="live-strip border-t border-neutral-300 dark:border-neutral-700" data-live-strip="">
      {entries.length > 0 && (
        <section aria-label="Attention" className="px-3 py-1">
          <ul>
            {entries.map((e) => (
              <li
                key={e.kind === "card" ? `card:${e.card.approvalId}` : `${e.kind}:${e.input ?? ""}`}
                data-cause={e.kind}
                data-card={e.kind === "card" ? e.card.approvalId : undefined}
                data-input={e.kind !== "card" && e.input !== null ? e.input : undefined}
                className="flex flex-wrap items-center gap-2 py-1"
              >
                <span>{TITLE[e.kind]}</span>
                {e.kind !== "card" && named(e.input) !== null && (
                  <span className="break-all text-sm" dir="auto" data-input-preview="">
                    {named(e.input)}
                  </span>
                )}
                {e.kind === "card" && (
                  <>
                    <span className="font-semibold" data-tool="">
                      {visible(e.card.toolName)}
                    </span>
                    <button type="button" className="control" onClick={(ev) => props.onAnswer(e.card.approvalId, ev.currentTarget)}>
                      Answer
                    </button>
                    <code className="break-all text-sm" dir="auto" data-tool-input="">
                      {cardPreview(e.card.preview)}
                    </code>
                  </>
                )}
                {LAUNCH.has(e.kind) && (
                  <button type="button" className="control" onClick={props.onTerminal}>
                    Actions in terminal
                  </button>
                )}
                {e.kind === "input_gate_timeout" && turnUnknown && (
                  <span className="hint break-words text-sm" data-ready-hint="">
                    The CLI's turn may have ended without a signal: if its composer is empty, one more Mark ready may be needed.
                  </span>
                )}
                {e.kind === "resume_blocked" && hint !== null && (
                  // Only for a current launch whose death is unconfirmed.
                  <span className="hint break-words text-sm">{hintText(thread, hint)}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {active + done > 0 && (
        <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
          <summary className="px-3 py-1 text-sm">
            Inputs: {active} active, {done} done
          </summary>
          <Inputs state={state} cmds={cmds} thread={thread} ops={ops} />
        </details>
      )}
    </div>
  );
}
