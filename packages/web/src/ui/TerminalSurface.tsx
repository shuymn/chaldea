// The terminal surface of the selected thread (docs/design/t2-terminal.md §2.1): a header
// naming the thread with its three axes, the thread actions, the terminal disclosure, and
// the raw events under Events. Mounted only while shown: leaving it ends the attach attempt.

import type { Ref } from "react";

import type { CmdState } from "../commands/reducer";
import { HOST, rowView, type State } from "../sync/state";
import type { CredentialView } from "../terminal/attach";
import type { CardPort } from "../terminal/keys";
import { threadTitle } from "./Conversation";
import type { Ops } from "./ops";
import { type AnswerTarget, TerminalDisclosure } from "./TerminalDisclosure";
import { ThreadActions } from "./ThreadActions";
import { Timeline } from "./Timeline";

const label = (s: string) => s.replaceAll("_", " ");

export function TerminalSurface(props: {
  surfaceRef: Ref<HTMLDivElement>;
  state: State;
  cmds: CmdState;
  thread: string;
  ops: Ops;
  credential: CredentialView;
  cards: CardPort;
  answer: AnswerTarget | null;
  onAnswered: (seq: number) => void;
  onBack: () => void;
  onOlder: () => void;
  onNewer: () => void;
  onLatest: () => void;
  onRetry: () => void;
}) {
  const { state, cmds, thread, ops } = props;
  const { title } = threadTitle(state, thread);
  const host = state.streams[HOST]?.copy;
  const row = host?.kind === "host" ? host.threads[thread] : undefined;
  const view = row === undefined || state.gone[thread] ? null : rowView(state, row);
  return (
    <div ref={props.surfaceRef} className="surface surface-terminal" data-surface="terminal">
      <header className="surface-header flex items-center gap-2 border-b border-neutral-300 px-3 py-2 dark:border-neutral-700">
        <button type="button" className="control shrink-0" aria-label="Back to conversation" onClick={props.onBack}>
          <span aria-hidden="true">‹</span>
        </button>
        <div className="me-auto min-w-0">
          <h2 id="terminal-heading" tabIndex={-1} className="break-all text-lg font-semibold" dir="auto">
            Terminal · {title}
          </h2>
          {view !== null && (
            <p className="text-sm" data-axes="">
              {label(view.process)} · {label(view.turn)} · task {label(view.task)}
              {view.label && <span className="ms-2 italic">{view.label}</span>}
            </p>
          )}
        </div>
      </header>
      <div className="surface-scroll pt-2">
        <ThreadActions state={state} cmds={cmds} thread={thread} ops={ops} />
        <TerminalDisclosure
          thread={thread}
          codex={row?.info.agent === "codex"}
          credential={props.credential}
          cards={props.cards}
          answer={props.answer}
          onAnswered={props.onAnswered}
        />
        <details className="pb-3" data-events="">
          <summary className="px-3 font-semibold">Events</summary>
          <Timeline
            state={state}
            onOlder={props.onOlder}
            onNewer={props.onNewer}
            onLatest={props.onLatest}
            onRetry={props.onRetry}
          />
        </details>
      </div>
    </div>
  );
}
