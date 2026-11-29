// The page: header with the status, the attention banner, the thread list with the
// new-thread form, and the selected thread's actions, inputs, composer, terminal disclosure,
// and timeline (docs/design/w1-pwa.md, docs/design/w2-composer.md,
// docs/design/t2-terminal.md).

import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { CommandRunner } from "../commands/runner";
import type { Runner } from "../sync/runner";
import type { CredentialView } from "../terminal/attach";
import { AttentionBanner } from "./AttentionBanner";
import { cardPort } from "./cardPort";
import { Composer } from "./Composer";
import { Inputs } from "./Inputs";
import { bindOps } from "./ops";
import { SpawnForm } from "./SpawnForm";
import { StatusBar } from "./StatusBar";
import { type AnswerTarget, TerminalDisclosure } from "./TerminalDisclosure";
import { ThreadActions } from "./ThreadActions";
import { ThreadList } from "./ThreadList";
import { Timeline } from "./Timeline";

export function App(props: { runner: Runner; commands: CommandRunner }) {
  const { runner, commands } = props;
  const state = useSyncExternalStore(runner.subscribe, runner.getState);
  const cmds = useSyncExternalStore(commands.subscribe, commands.getState);
  const ops = useMemo(() => bindOps(commands), [commands]);
  const select = useCallback((thread: string) => runner.dispatch({ type: "select", thread }), [runner]);
  const retry = useCallback(() => runner.dispatch({ type: "retry" }), [runner]);
  const visible = useCallback(
    (threads: string[]) => runner.dispatch({ type: "visible", threads }),
    [runner],
  );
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
  // selected first, since its disclosure mounts only for the selected thread.
  const [answer, setAnswer] = useState<AnswerTarget | null>(null);
  const answerSeq = useRef(0);
  const answerCard = useCallback(
    (thread: string, approvalId: string, button: HTMLButtonElement) => {
      const s = runner.getState();
      if (s.selected !== thread) runner.dispatch({ type: "select", thread });
      answerSeq.current += 1;
      const at = document.activeElement;
      const from = at === button || at === null || at === document.body ? button : null;
      setAnswer({ thread, approvalId, generation: s.generation, seq: answerSeq.current, from });
    },
    [runner],
  );
  const answered = useCallback((seq: number) => setAnswer((a) => (a?.seq === seq ? null : a)), []);
  const selected = state.selected;
  const cards = useMemo(() => (selected === null ? null : cardPort(runner, commands, selected)), [runner, commands, selected]);
  const host = state.streams.host;
  const agentOf = (thread: string) => (host?.copy?.kind === "host" ? (host.copy.threads[thread]?.info.agent ?? null) : null);
  return (
    <div className="page">
      <a href="#main" className="skip-link">
        Skip to the timeline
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
      {state.storageFailed && state.generation === undefined ? (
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
          <div className="layout">
            {host?.error && (
              <p className="px-3 py-2">
                {host.error.message}{" "}
                <button type="button" className="control" onClick={retry}>
                  Retry
                </button>
              </p>
            )}
            <div className="min-w-0">
              <ThreadList state={state} onSelect={select} onVisible={visible} onRetry={retry} />
              <SpawnForm state={state} cmds={cmds} ops={ops} />
            </div>
            <main id="main" tabIndex={-1} className="min-w-0">
              {state.selected !== null && (
                // Keyed by thread: a switch resets the composer's IME flag and timestamp.
                <div key={state.selected} className="pt-2">
                  <ThreadActions state={state} cmds={cmds} thread={state.selected} ops={ops} />
                  <Inputs state={state} cmds={cmds} thread={state.selected} ops={ops} />
                  <Composer state={state} cmds={cmds} thread={state.selected} ops={ops} />
                  {cards !== null && (
                    <TerminalDisclosure
                      thread={state.selected}
                      codex={agentOf(state.selected) === "codex"}
                      credential={credential}
                      cards={cards}
                      answer={answer}
                      onAnswered={answered}
                    />
                  )}
                </div>
              )}
              <Timeline
                state={state}
                onOlder={() => runner.dispatch({ type: "older" })}
                onNewer={() => runner.dispatch({ type: "newer" })}
                onLatest={() => runner.dispatch({ type: "latest" })}
                onRetry={retry}
              />
            </main>
          </div>
        </>
      )}
    </div>
  );
}
