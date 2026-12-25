import type { ComposerActions } from "@earendil-works/elanor-react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import { useDaemon, useDaemonState } from "../client/context";
import type { Session } from "../state/protocol";
import { isRunning } from "../state/sessions";
import { finalText, type Turn, type TurnSegment } from "../state/transcript";
import { AgentConfig } from "./AgentConfig";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { ComposerSurface, type Message } from "./ComposerSurface";
import { ContextRing } from "./ContextRing";
import { FileCard } from "./FileCard";
import { HandoffDivider } from "./HandoffDivider";
import { InteractionDock } from "./InteractionDock";
import { MessageFooter } from "./MessageFooter";
import { ScrollPane } from "./ScrollPane";
import { StepFold, StepStatus } from "./StepFold";
import { SubagentBar } from "./SubagentBar";
import { groupByTurn, useSubagents } from "./subagents";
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

type AssistantMessageProps = { sessionId: string; turn: Turn; cwd: string } & QuoteProps;

function AssistantMessage({ sessionId, turn, cwd, onQuote }: AssistantMessageProps) {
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
      {turn.artifacts.length > 0 && (
        <div className="turn-artifacts">
          {turn.artifacts.map((artifact) => (
            <FileCard key={artifact.artifactId} sessionId={sessionId} artifact={artifact} />
          ))}
        </div>
      )}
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
    turn.artifacts.length === 0 &&
    turn.segments.every(({ type }) => type === "activity");
  if (!turn || hidden) {
    return null;
  }
  return (
    <article className="turn" data-turn={props.turnId}>
      {turn.handoff && <HandoffDivider handoff={turn.handoff} time={turn.startedAt} />}
      {turn.contextReset && (
        <p className="context-reset">Context reset — started a new agent session</p>
      )}
      {turn.userText && (
        <div className="user-message">
          <div className="user-bubble">{turn.userText}</div>
          <MessageFooter text={turn.userText} time={turn.startedAt} onQuote={props.onQuote} />
        </div>
      )}
      <AssistantMessage
        sessionId={props.sessionId}
        turn={turn}
        cwd={props.cwd}
        onQuote={props.onQuote}
      />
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
  focused: boolean;
  actionsRef: RefObject<ComposerActions | null>;
}) {
  const { session, actionsRef } = props;
  const daemon = useDaemon();
  const draftKey = `session:${session.id}`;
  const draft = useDaemonState((state) => state.drafts[draftKey]) as Message | undefined;

  const save = (message: Message) =>
    daemon.saveDraft(draftKey, message.length === 0 ? null : message);
  const submit = async (text: string) => {
    save([]);
    if (!(await daemon.attempt("session.prompt", { sessionId: session.id, text }))) {
      save([text]);
    }
  };

  const stop = async () => {
    await daemon.settleDraft(draftKey);
    await daemon.attempt("session.cancel", { sessionId: session.id });
  };

  return (
    <ComposerSurface
      variant="session"
      autoFocus={props.focused}
      historyKey={draftKey}
      placeholder={`Message ${session.target}…`}
      value={draft ?? emptyMessage}
      busy={isRunning(session)}
      actionsRef={actionsRef}
      onChange={save}
      onSubmit={(text) => void submit(text)}
      onStop={() => void stop()}
      controls={
        <>
          <ContextRing usage={session.config.usage} />
          <AgentConfig side="top" scope={{ kind: "session", session }} />
        </>
      }
    />
  );
}

function useStableReading(viewport: RefObject<HTMLElement | null>, first: string | undefined) {
  const anchor = useRef<{ turnId: string; top: number }>(null);
  useLayoutEffect(() => {
    const scroller = viewport.current;
    const topOf = (turnId: string) =>
      scroller?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(turnId)}"]`)?.offsetTop;
    const previous = anchor.current;
    const moved = previous && topOf(previous.turnId);
    if (
      scroller &&
      previous &&
      previous.turnId !== first &&
      moved !== undefined &&
      moved !== null
    ) {
      scroller.scrollBy({ top: moved - previous.top, behavior: "instant" });
    }
    const top = first === undefined ? undefined : topOf(first);
    anchor.current = first === undefined || top === undefined ? null : { turnId: first, top };
  }, [viewport, first]);
}

function EarlierTurns({ sessionId }: { sessionId: string }) {
  const daemon = useDaemon();
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    await daemon.loadEarlierTranscript(sessionId);
    setLoading(false);
  };
  return (
    <button type="button" className="earlier-turns" disabled={loading} onClick={() => void load()}>
      Load earlier turns
    </button>
  );
}

function SubagentBars(props: { mainId: string; subagents: readonly Session[] | undefined }) {
  return (
    props.subagents !== undefined && (
      <div className="subagent-bars">
        {props.subagents.map((subagent) => (
          <SubagentBar key={subagent.id} mainId={props.mainId} subagent={subagent} />
        ))}
      </div>
    )
  );
}

export function Conversation({ session, focused }: { session: Session; focused: boolean }) {
  const daemon = useDaemon();
  const order = useDaemonState((state) => state.transcripts[session.id]?.order ?? noTurns);
  const loaded = useDaemonState((state) => state.transcripts[session.id]?.loaded ?? false);
  const hasEarlier = useDaemonState((state) => state.transcripts[session.id]?.hasEarlier ?? false);
  const connected = useDaemonState((state) => state.connection === "open");
  const subagents = useSubagents(session.kind === "main" ? session.id : null);
  const spawned = useMemo(
    () => groupByTurn(subagents, order, daemon.getState().transcripts[session.id]?.turns ?? {}),
    [daemon, subagents, order, session.id],
  );
  const viewport = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const composer = useRef<ComposerActions>(null);
  useStickToEnd(viewport, column);
  useStableReading(viewport, order[0]);

  useEffect(() => {
    if (connected && !loaded) {
      void daemon.ensureTranscript(session.id);
    }
  }, [daemon, connected, loaded, session.id]);

  const quote = useCallback((text: string) => {
    const quoted = text.replace(/^/gm, "> ");
    composer.current?.insert(`${quoted}\n\n`, { at: "end", startLine: true });
    composer.current?.focus();
  }, []);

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
        <div
          className="reading-column"
          ref={column}
          role="log"
          aria-label="Conversation"
          aria-busy={!loaded}
        >
          {hasEarlier && <EarlierTurns sessionId={session.id} />}
          {order.map((turnId) => (
            <Fragment key={turnId}>
              <TurnView sessionId={session.id} turnId={turnId} cwd={session.cwd} onQuote={quote} />
              <SubagentBars mainId={session.id} subagents={spawned.get(turnId)} />
            </Fragment>
          ))}
          {!hasEarlier && <SubagentBars mainId={session.id} subagents={spawned.get(undefined)} />}
        </div>
      </ScrollPane>
      <div className="composer-dock">
        <InteractionDock session={session} />
        {session.pendingHandoffFrom !== "" && (
          <p className="handoff-armed">
            Switching from {session.pendingHandoffFrom} — context will hand off on your next message
          </p>
        )}
        <SessionComposer session={session} focused={focused} actionsRef={composer} />
      </div>
    </div>
  );
}
