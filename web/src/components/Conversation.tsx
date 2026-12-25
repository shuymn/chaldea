import type { ComposerActions } from "@earendil-works/elanor-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import {
  agentColumns,
  hasProjection,
  sessionSelections,
  type Setting,
} from "../state/agent-config";
import type { Session } from "../state/protocol";
import { isRunning } from "../state/sessions";
import { finalText, type Turn, type TurnSegment } from "../state/transcript";
import { AgentConfig } from "./AgentConfig";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { ApprovalDock } from "./ApprovalDock";
import { ComposerSurface, type Message } from "./ComposerSurface";
import { ContextRing } from "./ContextRing";
import { MessageFooter } from "./MessageFooter";
import { ScrollPane } from "./ScrollPane";
import { StepFold, StepStatus } from "./StepFold";
import { TurnNotice } from "./TurnNotice";

type QuoteProps = { onQuote: (text: string) => void };

const noTurns: readonly string[] = [];
const emptyMessage: Message = [];
const pinnedDistance = 48;

function Segment({ turn, segment, cwd }: { turn: Turn; segment: TurnSegment; cwd: string }) {
  const running = turn.phase === "running";
  const last = segment === turn.segments.at(-1);
  switch (segment.type) {
    case "activity": {
      if (turn.phase === "detached") {
        return null;
      }
      const activities = turn.segments.filter(({ type }) => type === "activity");
      return (
        <StepFold
          segment={segment}
          cwd={cwd}
          trailing={running && last}
          running={running}
          durationMs={activities.length === 1 && !running ? turn.result.durationMs : undefined}
          stopReason={segment === activities.at(-1) ? turn.result.stopReason : undefined}
        />
      );
    }
    case "message":
      return <AnswerMarkdown text={segment.text} writing={running && last} />;
    case "notice":
      return <TurnNotice notice={segment} />;
  }
}

function AssistantMessage({ turn, cwd, onQuote }: { turn: Turn; cwd: string } & QuoteProps) {
  const { phase, segments, result } = turn;
  const running = phase === "running";
  const text = running ? "" : finalText(turn);
  const status = running
    ? segments.at(-1)?.type !== "activity"
    : phase !== "detached" && segments.every(({ type }) => type !== "activity");
  return (
    <div className="assistant-message">
      {segments.map((segment) => (
        <Segment key={segment.id} turn={turn} segment={segment} cwd={cwd} />
      ))}
      {status && <StepStatus running={running} startedAt={turn.startedAt} result={result} />}
      {phase === "failed" && (
        <p className="turn-error" role="alert">
          {result.error ?? "The turn failed"}
        </p>
      )}
      {!running && (phase !== "detached" || text !== "") && (
        <MessageFooter text={text} time={turn.endedAt} onQuote={onQuote} />
      )}
    </div>
  );
}

type TurnViewProps = { sessionId: string; turnId: string; cwd: string } & QuoteProps;

const TurnView = memo(function TurnView(props: TurnViewProps) {
  const turn = useDaemonState((state) => state.transcripts[props.sessionId]?.turns[props.turnId]);
  const hidden =
    turn?.phase === "detached" &&
    !turn.contextReset &&
    turn.segments.every(({ type }) => type === "activity");
  if (!turn || hidden) {
    return null;
  }
  return (
    <article className="turn" data-turn={props.turnId}>
      {turn.contextReset && (
        <p className="context-reset">Context reset — started a new agent session</p>
      )}
      {turn.userText && (
        <div className="user-message">
          <div className="user-bubble">{turn.userText}</div>
          <MessageFooter text={turn.userText} time={turn.startedAt} onQuote={props.onQuote} />
        </div>
      )}
      <AssistantMessage turn={turn} cwd={props.cwd} onQuote={props.onQuote} />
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
    let position = scroller.scrollTop;
    const follow = () => {
      if (pinned) {
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
        position = scroller.scrollTop;
      }
    };
    const track = () => {
      const { scrollHeight, clientHeight, scrollTop } = scroller;
      const retreated = scrollTop < position;
      pinned = scrollHeight - clientHeight - scrollTop < pinnedDistance || (pinned && !retreated);
      position = scrollTop;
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
      <ScrollPane
        className="conversation-scroll"
        viewportClassName="conversation-viewport"
        viewportRef={viewport}
      >
        <div className="reading-column" ref={column} role="log" aria-label="Conversation">
          {order.map((turnId) => (
            <TurnView
              key={turnId}
              sessionId={session.id}
              turnId={turnId}
              cwd={session.cwd}
              onQuote={quote}
            />
          ))}
        </div>
      </ScrollPane>
      <div className="composer-dock">
        <ApprovalDock session={session} />
        <SessionComposer session={session} actionsRef={composer} />
      </div>
    </div>
  );
}
