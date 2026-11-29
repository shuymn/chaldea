// The attention banner (docs/design/w2-composer.md §2.4): a `<section aria-label="Attention">`,
// not a live region, listing attention.ts's entries with the actions that match each one's
// current input and state. `awaiting_approval` has no action; each open card (T2,
// docs/design/t2-terminal.md §2.6) shows its tool, a `tool_input` preview, and "Answer in
// terminal", which selects the thread, opens its view, and binds the key bar to the card.

import { hintLaunch, readyLaunch, slots, stopLaunch } from "../commands/controls";
import { hintText } from "../commands/messages";
import { busy, type CmdState } from "../commands/reducer";
import { HOST, type State, threadCopy } from "../sync/state";
import { attentionEntries, type Entry } from "./attention";
import { CommandLine } from "./CommandLine";
import { InputActions } from "./Inputs";
import type { Ops } from "./ops";
import { useLaunchConfirm } from "./ThreadActions";

const TITLE: Record<Entry["kind"], string> = {
  session_start_timeout: "The CLI did not start its session in time",
  startup_stall: "The CLI stalled while starting",
  input_unconfirmed: "An input may or may not have reached the CLI",
  input_gate_timeout: "A queued input waited too long for readiness",
  resume_blocked: "Resume is blocked",
  awaiting_approval: "Awaiting an approval in the CLI",
  card: "Approval",
};

/** The banner's `tool_input` preview, in characters. */
const PREVIEW_CHARS = 200;

/** "Answer in terminal" on one card of a thread. */
type AnswerCard = (thread: string, approvalId: string, button: HTMLButtonElement) => void;

function ThreadEntries(props: {
  state: State;
  cmds: CmdState;
  thread: string;
  entries: Entry[];
  ops: Ops;
  onAnswer: AnswerCard | undefined;
}) {
  const { state, cmds, thread, entries, ops, onAnswer } = props;
  const { ask, dialogs } = useLaunchConfirm(state, thread, ops);
  const hint = hintLaunch(state, thread);
  // A turn that ended with no hook leaves it `unknown`; its `Stop` may not settle, so the
  // queued input can need one more Mark ready (SB14, docs/design/esc-orphan-card.md §2).
  const turnUnknown = threadCopy(state, thread)?.turn === "unknown";
  const host = state.streams[HOST]?.copy;
  const info = host?.kind === "host" ? host.threads[thread]?.info : undefined;
  return (
    <li data-attention-thread={thread} className="py-1">
      <p className="text-sm">
        <span className="font-semibold">{info?.agent ?? "thread"}</span>{" "}
        <span className="break-all" dir="auto">
          {info?.cwd ?? thread}
        </span>
      </p>
      <ul>
        {entries.map((e) => (
          <li
            key={`${e.kind}:${e.input?.id ?? ""}:${e.kind === "card" ? e.card.approvalId : ""}`}
            data-cause={e.kind}
            data-card={e.kind === "card" ? e.card.approvalId : undefined}
            className="flex flex-wrap items-center gap-2 py-1"
          >
            <span>{TITLE[e.kind]}</span>
            {e.kind === "card" && (
              <>
                <span className="font-semibold" data-tool="">
                  {e.card.toolName}
                </span>
                <code className="break-all text-sm" dir="auto" data-tool-input="">
                  {e.card.preview.length > PREVIEW_CHARS ? `${e.card.preview.slice(0, PREVIEW_CHARS)}…` : e.card.preview}
                </code>
                {onAnswer !== undefined && (
                  <button type="button" className="control" onClick={(ev) => onAnswer(thread, e.card.approvalId, ev.currentTarget)}>
                    Answer in terminal
                  </button>
                )}
              </>
            )}
            {e.input !== null && (
              <>
                <InputActions state={state} cmds={cmds} thread={thread} input={e.input} ops={ops} />
                <CommandLine state={state} cmds={cmds} slot={slots.input(e.input.id)} ops={ops} />
              </>
            )}
            {e.kind === "input_gate_timeout" && (
              <button
                type="button"
                className="control"
                disabled={readyLaunch(state, thread) === null || busy(cmds, slots.ready(thread))}
                onClick={() => ask("ready")}
              >
                Mark ready
              </button>
            )}
            {e.kind === "input_gate_timeout" && turnUnknown && (
              <span className="hint break-words text-sm" data-ready-hint="">
                The CLI's turn may have ended without a signal: if its composer is empty, one more Mark ready may be needed.
              </span>
            )}
            {(e.kind === "session_start_timeout" || e.kind === "startup_stall") && (
              <button
                type="button"
                className="control"
                disabled={stopLaunch(state, thread) === null || busy(cmds, slots.launch(thread))}
                onClick={() => ask("stop")}
              >
                Stop
              </button>
            )}
            {e.kind === "resume_blocked" && hint !== null && (
              // Only for a current launch whose death is unconfirmed.
              <span className="hint break-words text-sm">{hintText(thread, hint)}</span>
            )}
          </li>
        ))}
      </ul>
      {dialogs}
    </li>
  );
}

export function AttentionBanner(props: { state: State; cmds: CmdState; ops: Ops; onAnswer?: AnswerCard }) {
  const entries = attentionEntries(props.state);
  if (entries.length === 0) return null;
  const threads = [...new Set(entries.map((e) => e.thread))];
  return (
    <section aria-label="Attention" className="attention border-b border-current px-3 py-2">
      <h2 className="font-semibold">Attention</h2>
      <ul>
        {threads.map((t) => (
          <ThreadEntries
            key={t}
            state={props.state}
            cmds={props.cmds}
            thread={t}
            entries={entries.filter((e) => e.thread === t)}
            ops={props.ops}
            onAnswer={props.onAnswer}
          />
        ))}
      </ul>
    </section>
  );
}
