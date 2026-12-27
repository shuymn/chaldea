import { ArrowLeft, ArrowUpRight } from "lucide-react";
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

import type { CiteOrigin, ComposerHandle } from "../cite/citations";
import { useCitations, useCiteSource } from "../cite/context";
import { useNow } from "../client/clock";
import { useDaemon, useDaemonState } from "../client/context";
import { formatElapsed } from "../state/format";
import { promptOf, readMessage, sessionDraftKey, type Message } from "../state/message";
import { isCompactCommand, proseOf } from "../state/prompt";
import type { Prompt, QuoteChip, Session } from "../state/protocol";
import { isRunning, sessionTitle, writableSessionId } from "../state/sessions";
import { compactionLabel, finalMessage, type Turn, type TurnSegment } from "../state/transcript";
import { AgentConfig, AgentSummary } from "./AgentConfig";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { CompactionFold } from "./CompactionFold";
import { ComposerSurface } from "./ComposerSurface";
import { ContextRing } from "./ContextRing";
import { FileCard } from "./FileCard";
import { HandoffDivider } from "./HandoffDivider";
import { HarnessGlyph } from "./HarnessGlyph";
import { InteractionDock } from "./InteractionDock";
import { MessageFooter } from "./MessageFooter";
import { MessageQuote } from "./MessageQuote";
import { PlanView } from "./PlanView";
import { useEnterWhileRunning, type EnterWhileRunning } from "./preferences";
import { QueueStack } from "./QueueStack";
import { ScrollPane } from "./ScrollPane";
import { StepFold, StepStatus } from "./StepFold";
import { SubagentBar } from "./SubagentBar";
import { groupByTurn, statusLabel, useSpawned } from "./children";
import { TurnNotice } from "./TurnNotice";

type Place = {
  sessionId: string;
  title: string;
  cwd: string;
  writableId: string;
};

const noTurns: readonly string[] = [];
const pinnedDistance = 48;
const questionOutcomes = { answered: "Answered", declined: "Skipped question" } as const;

const messageOrigin = (place: Place, turnId: string, id: string): CiteOrigin => {
  const { sessionId, title, writableId } = place;
  const own = writableId === sessionId;
  return {
    sourceId: own ? `${turnId}:${id}` : `${sessionId}:${turnId}:${id}`,
    kind: own ? "message" : "subagent",
    title,
    sessionId: writableId,
  };
};

function Answer(props: {
  text: string;
  writing: boolean;
  place: Place;
  turnId: string;
  id: string;
}) {
  const { text, writing, place, turnId, id } = props;
  const origin = useMemo(() => messageOrigin(place, turnId, id), [place, turnId, id]);
  return (
    <AnswerMarkdown text={text} writing={writing} origin={origin} sessionId={place.sessionId} />
  );
}

function Segment(props: { turn: Turn; segment: TurnSegment; place: Place }) {
  const { turn, segment, place } = props;
  const running = turn.phase === "running";
  const last = segment === turn.segments.at(-1);
  switch (segment.type) {
    case "activity": {
      if (turn.phase === "detached" || (segment.steps.length === 0 && !(running && last))) {
        return null;
      }
      const activities = turn.segments.filter(({ type }) => type === "activity");
      return (
        <StepFold
          segment={segment}
          cwd={place.cwd}
          trailing={running && last}
          running={running}
          durationMs={activities.length === 1 && !running ? turn.result.durationMs : undefined}
          stopReason={segment === activities.at(-1) ? turn.result.stopReason : undefined}
        />
      );
    }
    case "message":
      return (
        <Answer
          text={segment.text}
          writing={running && last}
          place={place}
          turnId={turn.id}
          id={segment.id}
        />
      );
    case "notice":
      return <TurnNotice notice={segment} />;
    case "prompt":
      return (
        <UserMessage
          prompt={segment.prompt}
          turnId={turn.id}
          id={segment.id}
          time={segment.createdAt}
          place={place}
        />
      );
    case "question":
      return (
        <p className="question-trace truncate" title={segment.summary}>
          ↳ {questionOutcomes[segment.outcome]} · {segment.summary}
        </p>
      );
    case "compaction":
      return (
        <CompactionFold
          segment={
            running || segment.status !== "in_progress"
              ? segment
              : { ...segment, status: "cancelled" }
          }
        />
      );
  }
}

function AssistantMessage({ turn, place }: { turn: Turn; place: Place }) {
  const citations = useCitations();
  const { phase, segments, result } = turn;
  const running = phase === "running";
  const answer = running ? undefined : finalMessage(turn);
  const text = answer?.text ?? "";
  const worked = segments.some(({ type }) => type === "activity");
  const compacting = turn.prompt !== null && isCompactCommand(turn.prompt) && segments.length === 0;
  const compacted =
    !running &&
    !worked &&
    text === "" &&
    turn.plans.length === 0 &&
    turn.artifacts.length === 0 &&
    segments.some(({ type }) => type === "compaction");
  const status = running
    ? segments.at(-1)?.type !== "activity"
    : phase !== "detached" &&
      segments.every((segment) => segment.type !== "activity" || segment.steps.length === 0);
  return (
    <div className="assistant-message">
      {segments.map((segment) => (
        <Segment key={segment.id} turn={turn} segment={segment} place={place} />
      ))}
      {turn.plans.map((plan) => (
        <PlanView
          sessionId={place.sessionId}
          key={plan.id}
          plan={plan}
          running={running}
          origin={messageOrigin(place, turn.id, `plan:${plan.id}`)}
        />
      ))}
      {turn.artifacts.length > 0 && (
        <div className="turn-artifacts">
          {turn.artifacts.map((artifact) => (
            <FileCard key={artifact.artifactId} sessionId={place.sessionId} artifact={artifact} />
          ))}
        </div>
      )}
      {status && !compacted && (
        <StepStatus
          running={running}
          startedAt={turn.startedAt}
          result={result}
          {...(compacting && { activity: compactionLabel({ status: "in_progress" }) })}
        />
      )}
      {phase === "failed" && (
        <p className="turn-error" role="alert">
          {result.error ?? "The turn failed"}
        </p>
      )}
      {!running && !compacted && (phase !== "detached" || text !== "") && (
        <MessageFooter
          text={text}
          time={turn.endedAt}
          onQuote={() =>
            answer && citations.citeWhole(messageOrigin(place, turn.id, answer.id).sourceId)
          }
        />
      )}
    </div>
  );
}

type UserMessageProps = {
  prompt: Prompt;
  turnId: string;
  id: string;
  time: string;
  place: Place;
};

function UserMessage({ prompt, turnId, id, time, place }: UserMessageProps) {
  const citations = useCitations();
  const origin = messageOrigin(place, turnId, id);
  const source = useCiteSource(origin);
  return (
    <div className="user-message">
      <div className="user-bubble" {...source}>
        {prompt.parts.map((part, index) => {
          if ("quote" in part) {
            // oxlint-disable-next-line react/no-array-index-key -- Sent parts never reorder and may repeat.
            return <MessageQuote key={index} sessionId={place.sessionId} quote={part.quote} />;
          }
          return (
            part.text.trim() !== "" && (
              // oxlint-disable-next-line react/no-array-index-key -- Sent parts never reorder and may repeat.
              <div key={index} className="user-text">
                {part.text.trim()}
              </div>
            )
          );
        })}
      </div>
      <MessageFooter
        text={proseOf(prompt)}
        time={time}
        onQuote={() => citations.citeWhole(origin.sourceId)}
      />
    </div>
  );
}

const TurnView = memo(function TurnView({ turnId, place }: { turnId: string; place: Place }) {
  const turn = useDaemonState((state) => state.transcripts[place.sessionId]?.turns[turnId]);
  const hidden =
    turn?.phase === "detached" &&
    !turn.prompt &&
    turn.artifacts.length === 0 &&
    turn.plans.length === 0 &&
    turn.segments.every(({ type }) => type === "activity");
  if (!turn || hidden) {
    return null;
  }
  return (
    <article className="turn" data-turn={turnId}>
      {turn.handoff && (
        <HandoffDivider sessionId={place.sessionId} handoff={turn.handoff} time={turn.startedAt} />
      )}
      {turn.prompt && turn.prompt.parts.length > 0 && (
        <UserMessage
          prompt={turn.prompt}
          turnId={turnId}
          id="prompt"
          time={turn.startedAt}
          place={place}
        />
      )}
      <AssistantMessage turn={turn} place={place} />
    </article>
  );
});

function useStickToEnd(
  viewport: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
): () => void {
  const pin = useRef(() => {});
  const follow = useRef(() => {});
  useLayoutEffect(() => {
    const scroller = viewport.current;
    const column = content.current;
    if (!scroller || !column) {
      return;
    }
    let pinned = true;
    let position = scroller.scrollTop;
    const stick = () => {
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
    pin.current = () => {
      pinned = true;
      stick();
    };
    follow.current = stick;
    const observer = new ResizeObserver(stick);
    observer.observe(column);
    observer.observe(scroller);
    scroller.addEventListener("scroll", track, { passive: true });
    stick();
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", track);
    };
  }, [viewport, content]);
  useLayoutEffect(() => follow.current());
  return useCallback(() => pin.current(), []);
}

const dispatchCommands = { steer: "session.steer", queue: "session.queue.add" } as const;

type SessionComposerProps = { session: Session; focused: boolean; onSend: () => void };

function SessionComposer({ session, focused, onSend }: SessionComposerProps) {
  const { id: sessionId } = session;
  const daemon = useDaemon();
  const citations = useCitations();
  const enterWhileRunning = useEnterWhileRunning();
  const composer = useRef<ComposerHandle>(null);
  const draftKey = sessionDraftKey(sessionId);
  const draft = useDaemonState((state) => state.drafts[draftKey]);
  const message = useMemo(() => readMessage(draft), [draft]);
  const running = isRunning(session);
  const branches = useDaemonState((state) => {
    const origin = state.sessions[session.pendingHandoffSession];
    return (
      origin?.host === session.host &&
      origin.target === session.target &&
      origin.acpSessionId !== ""
    );
  });

  useEffect(() => citations.registerComposer(sessionId, composer), [citations, sessionId]);
  const editQuote = useCallback(
    (chip: QuoteChip) => citations.edit(sessionId, chip),
    [citations, sessionId],
  );

  const save = (next: Message) => daemon.saveDraft(draftKey, next.length === 0 ? null : next);
  const submit = async (submitted: Message, dispatch: EnterWhileRunning = enterWhileRunning) => {
    save([]);
    onSend();
    const command = running ? dispatchCommands[dispatch] : "session.prompt";
    if (!(await daemon.attempt(command, { sessionId, ...promptOf(submitted) }))) {
      save(submitted);
    }
  };
  const stop = async () => {
    await daemon.settleDraft(draftKey);
    await daemon.attempt("session.cancel", { sessionId });
  };

  return (
    <>
      {session.pendingHandoffFrom !== "" && !running && (
        <p className="handoff-armed">
          {session.pendingHandoffSession === ""
            ? `Switching from ${session.pendingHandoffFrom} — context will hand off on your next message`
            : branches
              ? "Branches from the main chat on your first message"
              : "Context from the main chat goes with your first message"}
        </p>
      )}
      <QueueStack sessionId={sessionId} />
      <ComposerSurface
        variant="session"
        autoFocus={focused}
        historyKey={draftKey}
        placeholder={`Message ${session.target}…`}
        value={message}
        busy={running}
        composerRef={composer}
        onChange={save}
        onSubmit={(submitted, dispatch) => void submit(submitted, dispatch)}
        onStop={() => void stop()}
        onEditQuote={editQuote}
        controls={
          <>
            <ContextRing usage={session.config.usage} />
            <AgentConfig side="top" scope={{ kind: "session", session }} />
          </>
        }
      />
    </>
  );
}

export type ConversationOrigin = { title: string; onReturn: () => void; onPopOut: () => void };

function ChildHeader({ session, origin }: { session: Session; origin?: ConversationOrigin }) {
  const daemon = useDaemon();
  const now = useNow(30_000);
  const { id: sessionId, readOnly, canCancel, config } = session;
  const title = useDaemonState((state) => sessionTitle(session, state.transcripts[sessionId]));
  return (
    <header className="subagent-header">
      {origin && (
        <>
          <button type="button" className="subagent-back" onClick={origin.onReturn}>
            <ArrowLeft size={14} aria-hidden />
            {origin.title}
          </button>
          <span aria-hidden>/</span>
          <HarnessGlyph target={session.target} />
          <span className="subagent-title truncate">{title}</span>
        </>
      )}
      <div className="subagent-status">
        {readOnly && (
          <>
            <ContextRing usage={config.usage} />
            <AgentSummary session={session} />
            <span className="subagent-state">{statusLabel(session)}</span>
          </>
        )}
        {session.kind === "subagent" && (
          <span className="subagent-elapsed">{formatElapsed(session.createdAt, now)}</span>
        )}
        {readOnly && isRunning(session) && canCancel && (
          <button
            type="button"
            className="button"
            data-click-guard
            data-variant="tertiary"
            onClick={() => void daemon.attempt("session.cancel", { sessionId })}
          >
            Stop
          </button>
        )}
        {origin && (
          <button
            type="button"
            className="icon-button"
            aria-label="Open in a tab"
            onClick={origin.onPopOut}
          >
            <ArrowUpRight size={14} aria-hidden />
          </button>
        )}
      </div>
    </header>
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

type ConversationProps = { session: Session; focused: boolean; origin?: ConversationOrigin };

export function Conversation({ session, focused, origin }: ConversationProps) {
  const daemon = useDaemon();
  const order = useDaemonState((state) => state.transcripts[session.id]?.order ?? noTurns);
  const loaded = useDaemonState((state) => state.transcripts[session.id]?.loaded ?? false);
  const hasEarlier = useDaemonState((state) => state.transcripts[session.id]?.hasEarlier ?? false);
  const connected = useDaemonState((state) => state.connection === "open");
  const subagents = useSpawned(session.id);
  const turns = useDaemonState((state) =>
    subagents.length > 0 ? state.transcripts[session.id]?.turns : undefined,
  );
  const spawned = useMemo(
    () => groupByTurn(subagents, order, turns ?? {}),
    [subagents, order, turns],
  );
  const title = useDaemonState((state) =>
    session.kind === "main" ? "Chat" : sessionTitle(session, state.transcripts[session.id]),
  );
  const writableId = useDaemonState((state) => writableSessionId(state.sessions, session.id));
  const place = useMemo(
    () => ({ sessionId: session.id, title, cwd: session.cwd, writableId }),
    [session.id, title, session.cwd, writableId],
  );
  const viewport = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const pinToEnd = useStickToEnd(viewport, column);
  useStableReading(viewport, order[0]);

  useEffect(() => {
    if (connected && !loaded) {
      void daemon.ensureTranscript(session.id);
    }
  }, [daemon, connected, loaded, session.id]);

  useEffect(() => {
    if (session.unread) {
      void daemon.attempt("session.read", { sessionId: session.id });
    }
  }, [daemon, session.id, session.unread]);

  return (
    <div className="conversation">
      {(origin || session.readOnly) && (
        <ChildHeader session={session} {...(origin && { origin })} />
      )}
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
              <TurnView turnId={turnId} place={place} />
              <SubagentBars mainId={session.id} subagents={spawned.get(turnId)} />
            </Fragment>
          ))}
          {!hasEarlier && <SubagentBars mainId={session.id} subagents={spawned.get(undefined)} />}
        </div>
      </ScrollPane>
      <div className="composer-dock">
        <InteractionDock session={session} />
        {!session.readOnly && (
          <SessionComposer session={session} focused={focused} onSend={pinToEnd} />
        )}
      </div>
    </div>
  );
}
