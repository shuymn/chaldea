// The page: header with the status, the attention banner, and three surfaces that each
// scroll by themselves: the thread list with the new-thread form, the selected thread's
// conversation (live strip and composer at its bottom edge), and its terminal surface
// (thread actions, terminal disclosure, Events). Under 48rem one surface shows; from 48rem
// the list and one surface; from 75rem the list, the conversation, and the terminal surface
// when open (docs/design/w1-pwa.md §2.5, docs/design/w2-composer.md,
// docs/design/t2-terminal.md §2.1).

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { CommandRunner } from "../commands/runner";
import type { Runner } from "../sync/runner";
import type { CredentialView } from "../terminal/attach";
import { AttentionBanner } from "./AttentionBanner";
import { cardPort } from "./cardPort";
import { ConversationSurface } from "./Conversation";
import { bindOps } from "./ops";
import { SpawnForm } from "./SpawnForm";
import { StatusBar } from "./StatusBar";
import type { AnswerTarget } from "./TerminalDisclosure";
import { TerminalSurface } from "./TerminalSurface";
import { ThreadList } from "./ThreadList";

export function App(props: { runner: Runner; commands: CommandRunner }) {
  const { runner, commands } = props;
  const state = useSyncExternalStore(runner.subscribe, runner.getState);
  const cmds = useSyncExternalStore(commands.subscribe, commands.getState);
  const ops = useMemo(() => bindOps(commands), [commands]);
  // Under 48rem: the list, or the selected thread's surface.
  const [pane, setPane] = useState<"list" | "thread">("list");
  // The thread whose terminal surface is open; another selection shows its conversation.
  const [terminalOf, setTerminalOf] = useState<string | null>(null);
  const terminalButton = useRef<HTMLButtonElement>(null);
  const terminalSurface = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const select = useCallback(
    (thread: string) => {
      runner.dispatch({ type: "select", thread });
      setPane("thread");
    },
    [runner],
  );
  const retry = useCallback(() => runner.dispatch({ type: "retry" }), [runner]);
  const visible = useCallback(
    (threads: string[]) => runner.dispatch({ type: "visible", threads }),
    [runner],
  );
  const onOlder = useCallback(() => runner.dispatch({ type: "older" }), [runner]);
  const onNewer = useCallback(() => runner.dispatch({ type: "newer" }), [runner]);
  const onLatest = useCallback(() => runner.dispatch({ type: "latest" }), [runner]);
  // The terminal sees the credential only: W1's generation rules, never the reducers.
  const credential = useMemo<CredentialView>(
    () => ({
      generation: () => runner.getState().generation,
      token: (generation) => runner.token(generation),
      subscribe: runner.subscribe,
      unauthorized: (generation) => runner.dispatch({ type: "commandUnauthorized", generation }),
    }),
    [runner],
  );
  // "Answer in terminal": the click's generation is recorded here; another followed thread is
  // selected first and its terminal surface shown, since the disclosure mounts only there.
  const [answer, setAnswer] = useState<AnswerTarget | null>(null);
  const answerSeq = useRef(0);
  const answerCard = useCallback(
    (thread: string, approvalId: string, button: HTMLButtonElement) => {
      const s = runner.getState();
      if (s.selected !== thread) runner.dispatch({ type: "select", thread });
      setTerminalOf(thread);
      setPane("thread");
      answerSeq.current += 1;
      const at = document.activeElement;
      const from = at === button || at === null || at === document.body ? button : null;
      setAnswer({ thread, approvalId, generation: s.generation, seq: answerSeq.current, from });
    },
    [runner],
  );
  const answered = useCallback((seq: number) => setAnswer((a) => (a?.seq === seq ? null : a)), []);
  const selected = state.selected;
  const terminal = selected !== null && terminalOf === selected;
  // A pending answer and an open terminal surface belong to the selection they were given
  // for; a new selection (a row, or a spawn's) shows its thread's conversation.
  useEffect(() => {
    setAnswer((a) => (a !== null && a.thread !== selected ? null : a));
    setTerminalOf((t) => (t === selected ? t : null));
    if (selected !== null) setPane("thread");
  }, [selected]);
  const leaveTerminal = useCallback(() => {
    const at = document.activeElement;
    refocus.current = at !== null && (terminalSurface.current?.contains(at) ?? false);
    setTerminalOf(null);
    setAnswer(null);
  }, []);
  useEffect(() => {
    if (terminal || !refocus.current) return;
    refocus.current = false;
    terminalButton.current?.focus();
  }, [terminal]);
  const cards = useMemo(() => (selected === null ? null : cardPort(runner, commands, selected)), [runner, commands, selected]);
  const host = state.streams.host;
  const agentOf = (thread: string) => (host?.copy?.kind === "host" ? (host.copy.threads[thread]?.info.agent ?? null) : null);
  const shownPane = selected === null ? "list" : pane;
  const storageFailed = state.storageFailed && state.generation === undefined;
  const notice = storageFailed || state.generation === null;
  const skip = notice
    ? { href: "#main", text: "Skip to the notice" }
    : terminal
      ? { href: "#terminal-heading", text: "Skip to the terminal" }
      : selected !== null && shownPane === "thread"
        ? { href: "#conversation-heading", text: "Skip to the conversation" }
        : { href: "#threads-heading", text: "Skip to the threads" };
  return (
    <div className="page">
      <a href={skip.href} className="skip-link">
        {skip.text}
      </a>
      <header className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-neutral-300 px-3 py-2 dark:border-neutral-700">
        <h1 className="text-xl font-bold">Chaldea</h1>
        <StatusBar state={state} cmds={cmds} />
        {host?.copy?.kind === "host" && (
          <span className="text-sm" data-raw-unknown="host">
            host raw_unknown count: {host.copy.rawUnknown}
          </span>
        )}
      </header>
      {storageFailed ? (
        <main id="main" className="p-3">
          <p className="flex flex-wrap items-center gap-2">
            <span>
              Browser storage is unavailable, so the pairing cannot be read. Retry, or run{" "}
              <code>chaldea open</code> again.
            </span>
            <button type="button" className="control" onClick={() => void runner.retryStorage()}>
              Retry
            </button>
          </p>
        </main>
      ) : state.generation === null ? (
        <main id="main" className="p-3">
          <p>
            This link is spent or expired; run <code>chaldea open</code> again.
          </p>
        </main>
      ) : (
        <>
          <AttentionBanner state={state} cmds={cmds} ops={ops} onAnswer={answerCard} />
          {host?.error && (
            <p className="px-3 py-2">
              {host.error.message}{" "}
              <button type="button" className="control" onClick={retry}>
                Retry
              </button>
            </p>
          )}
          <div className="layout" data-pane={shownPane} data-shown={terminal ? "terminal" : "conversation"}>
            <div className="pane-list">
              <ThreadList state={state} onSelect={select} onVisible={visible} onRetry={retry} />
              <details className="spawn px-3 py-2">
                <summary className="font-semibold">+ New thread</summary>
                <SpawnForm state={state} cmds={cmds} ops={ops} />
              </details>
            </div>
            <main id="main" className="pane-thread">
              {selected === null ? (
                <p className="p-3">Select a thread to read its conversation.</p>
              ) : (
                // Keyed by thread: a switch resets the composer's IME flag and timestamp and
                // the conversation's scroll.
                <ConversationSurface
                  key={`conversation:${selected}`}
                  state={state}
                  cmds={cmds}
                  thread={selected}
                  ops={ops}
                  onBack={() => setPane("list")}
                  onTerminal={() => {
                    setTerminalOf(selected);
                    setAnswer(null);
                  }}
                  terminalButton={terminalButton}
                  onOlder={onOlder}
                  onNewer={onNewer}
                  onLatest={onLatest}
                  onRetry={retry}
                />
              )}
              {terminal && cards !== null && (
                <TerminalSurface
                  key={`terminal:${selected}`}
                  surfaceRef={terminalSurface}
                  state={state}
                  cmds={cmds}
                  thread={selected}
                  ops={ops}
                  codex={agentOf(selected) === "codex"}
                  credential={credential}
                  cards={cards}
                  answer={answer}
                  onAnswered={answered}
                  onBack={leaveTerminal}
                  onOlder={onOlder}
                  onNewer={onNewer}
                  onLatest={onLatest}
                  onRetry={retry}
                />
              )}
            </main>
          </div>
        </>
      )}
    </div>
  );
}
