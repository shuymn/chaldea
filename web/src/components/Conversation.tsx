import type { ComposerActions } from "@earendil-works/elanor-react";
import {
  imageLinks,
  MarkdownBlock,
  MarkdownRoot,
  useMarkdownBlocks,
} from "@earendil-works/elanor-markdown/react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";

import { useDaemon, useDaemonState } from "../client/context";
import {
  agentColumns,
  hasProjection,
  sessionSelections,
  type Setting,
} from "../state/agent-config";
import type { Session } from "../state/protocol";
import { isRunning } from "../state/sessions";
import type { Turn } from "../state/transcript";
import { AgentConfig } from "./AgentConfig";
import { ComposerSurface, type Message } from "./ComposerSurface";
import { ContextRing } from "./ContextRing";
import { MessageFooter } from "./MessageFooter";
import { StepFold } from "./StepFold";

type TurnProps = { sessionId: string; turnId: string };
type QuoteProps = { onQuote: (text: string) => void };

const noTurns: readonly string[] = [];
const emptyMessage: Message = [];
const pinnedDistance = 48;

function useTurn<T>({ sessionId, turnId }: TurnProps, selector: (turn: Turn) => T): T | undefined {
  return useDaemonState((state) => {
    const turn = state.transcripts[sessionId]?.turns[turnId];
    return turn && selector(turn);
  });
}

function AnswerBlocks({ text, writing }: { text: string; writing: boolean }) {
  const { settled, open, growing } = useMarkdownBlocks(text, { writing });
  return [...settled, ...open].map((block) => (
    <Fragment key={block.start}>
      <span hidden data-block={block.start} data-block-end={block.start + block.source.length} />
      <MarkdownBlock block={block} open={block === growing} />
    </Fragment>
  ));
}

function Answer(props: TurnProps) {
  const text = useTurn(props, (turn) => turn.text) ?? "";
  const writing = useTurn(props, (turn) => turn.phase === "running") ?? false;
  return text === "" ? null : (
    <div className="answer">
      <MarkdownRoot components={imageLinks}>
        <AnswerBlocks text={text} writing={writing} />
      </MarkdownRoot>
    </div>
  );
}

function UserMessage(props: TurnProps & QuoteProps) {
  const text = useTurn(props, (turn) => turn.userText);
  const time = useTurn(props, (turn) => turn.startedAt);
  if (!text || !time) {
    return null;
  }
  return (
    <div className="user-message">
      <div className="user-bubble">{text}</div>
      <MessageFooter text={text} time={time} onQuote={props.onQuote} />
    </div>
  );
}

function Fold(props: TurnProps) {
  const phase = useTurn(props, (turn) => turn.phase);
  const startedAt = useTurn(props, (turn) => turn.startedAt);
  const activity = useTurn(props, (turn) => turn.activity);
  const steps = useTurn(props, (turn) => turn.steps);
  const result = useTurn(props, (turn) => turn.result);
  if (!phase || phase === "detached" || !startedAt || !steps || !result) {
    return null;
  }
  return (
    <StepFold
      running={phase === "running"}
      startedAt={startedAt}
      activity={activity ?? ""}
      steps={steps}
      result={result}
    />
  );
}

function AnswerFooter(props: TurnProps & QuoteProps) {
  const endedAt = useTurn(props, (turn) => (turn.phase === "running" ? "" : turn.endedAt));
  const error = useTurn(props, (turn) =>
    turn.phase === "failed" ? (turn.result.error ?? "The turn failed") : "",
  );
  const text = useTurn(props, (turn) => (turn.phase === "running" ? "" : turn.text)) ?? "";
  return (
    <>
      {error && (
        <p className="turn-error" role="alert">
          {error}
        </p>
      )}
      {endedAt && <MessageFooter text={text} time={endedAt} onQuote={props.onQuote} />}
    </>
  );
}

const TurnView = memo(function TurnView(props: TurnProps & QuoteProps) {
  const contextReset = useTurn(props, (turn) => turn.contextReset);
  return (
    <article className="turn" data-turn={props.turnId}>
      {contextReset && <p className="context-reset">Context reset — started a new agent session</p>}
      <UserMessage {...props} />
      <div className="assistant-message">
        <Fold sessionId={props.sessionId} turnId={props.turnId} />
        <Answer sessionId={props.sessionId} turnId={props.turnId} />
        <AnswerFooter {...props} />
      </div>
    </article>
  );
});

function useStickToEnd(
  viewport: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    const scroller = viewport.current;
    const column = content.current;
    if (!scroller || !column) {
      return;
    }
    let pinned = true;
    const follow = () => {
      if (pinned) {
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
      }
    };
    const track = () => {
      pinned = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < pinnedDistance;
    };
    const observer = new ResizeObserver(follow);
    observer.observe(column);
    observer.observe(scroller);
    scroller.addEventListener("scroll", track, { passive: true });
    follow();
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", track);
    };
  }, [viewport, content]);
}

function SessionComposer(props: {
  session: Session;
  actionsRef: RefObject<ComposerActions | null>;
}) {
  const { session, actionsRef } = props;
  const daemon = useDaemon();
  const draftKey = `session:${session.id}`;
  const draft = useDaemonState((state) => state.drafts[draftKey]) as Message | undefined;
  const cached = useDaemonState((state) => state.targets.find(({ id }) => id === session.target));
  const projection = hasProjection(session.config) ? session.config : cached;

  const save = (message: Message) =>
    daemon.saveDraft(draftKey, message.length === 0 ? null : message);
  const submit = async (text: string) => {
    save([]);
    if (!(await daemon.attempt("session.prompt", { sessionId: session.id, text }))) {
      save([text]);
    }
  };
  const configure = (setting: Setting, value: string) =>
    void daemon.attempt("session.config.set", {
      sessionId: session.id,
      ...(setting.source === "mode" ? { modeId: value } : { configId: setting.id, value }),
    });

  return (
    <ComposerSurface
      variant="session"
      historyKey={draftKey}
      placeholder={`Message ${session.target}…`}
      value={draft ?? emptyMessage}
      busy={isRunning(session)}
      actionsRef={actionsRef}
      onChange={save}
      onSubmit={(text) => void submit(text)}
      onStop={() => void daemon.attempt("session.cancel", { sessionId: session.id })}
      controls={
        <>
          <ContextRing usage={session.config.usage} />
          <AgentConfig
            side="top"
            target={session.target}
            targets={[session.target]}
            columns={projection ? agentColumns(projection, sessionSelections(session.config)) : {}}
            onSelect={configure}
          />
        </>
      }
    />
  );
}

export function Conversation({ session }: { session: Session }) {
  const daemon = useDaemon();
  const order = useDaemonState((state) => state.transcripts[session.id]?.order ?? noTurns);
  const viewport = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const composer = useRef<ComposerActions>(null);
  useStickToEnd(viewport, column);

  const quote = useCallback((text: string) => {
    const quoted = text.replace(/^/gm, "> ");
    composer.current?.insert(`${quoted}\n\n`, { at: "end", startLine: true });
    composer.current?.focus();
  }, []);

  useEffect(() => composer.current?.focus(), []);
  useEffect(() => {
    if (session.unread) {
      void daemon.attempt("session.read", { sessionId: session.id });
    }
  }, [daemon, session.id, session.unread]);

  return (
    <div className="conversation">
      <div className="conversation-viewport" ref={viewport}>
        <div className="reading-column" ref={column} role="log" aria-label="Conversation">
          {order.map((turnId) => (
            <TurnView key={turnId} sessionId={session.id} turnId={turnId} onQuote={quote} />
          ))}
        </div>
      </div>
      <div className="composer-dock">
        <SessionComposer session={session} actionsRef={composer} />
      </div>
    </div>
  );
}
