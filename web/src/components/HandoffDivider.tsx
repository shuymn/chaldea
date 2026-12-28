import { ArrowRight } from "lucide-react";

import { useDaemonState } from "../client/context";
import { modelName } from "../state/agent-config";
import type { Handoff } from "../state/protocol";
import { targetInfo } from "../state/reducer";
import { handoffOrigin } from "../state/sessions";
import { ContextDivider } from "./ContextDivider";
import { HarnessGlyph } from "./HarnessGlyph";

function useModelName(sessionId: string, target: string, model: string): string {
  return useDaemonState((state) => {
    const host = state.sessions[sessionId]?.host ?? "";
    return modelName(targetInfo(state, host, target) ?? targetInfo(state, "", target), model);
  });
}

type HandoffDividerProps = { sessionId: string; handoff: Handoff; time: string };

export function HandoffDivider({ sessionId, handoff, time }: HandoffDividerProps) {
  const { fromSession, fromTarget, fromModel, toTarget, toModel, turns, summary, forked } = handoff;
  const from = useModelName(sessionId, fromTarget, fromModel);
  const to = useModelName(sessionId, toTarget, toModel);
  const origin = useDaemonState((state) =>
    fromSession ? handoffOrigin(state.sessions, state.transcripts, sessionId, fromSession) : null,
  );
  if (forked || summary === "") {
    return (
      <ContextDivider time={time}>
        <HarnessGlyph target={toTarget} />
        <span className="truncate">
          {origin !== null ? `Forked from ${origin}` : `${from || fromTarget} → ${to || toTarget}`}
        </span>
      </ContextDivider>
    );
  }
  return (
    <ContextDivider time={time} detail={summary}>
      <HarnessGlyph target={fromTarget} />
      <ArrowRight size={12} aria-hidden />
      <HarnessGlyph target={toTarget} />
      <span className="truncate">
        {origin !== null
          ? `Context from ${origin}`
          : `${from || fromTarget} → ${to || toTarget} · Context handed off`}{" "}
        ({turns} {turns === 1 ? "turn" : "turns"})
      </span>
    </ContextDivider>
  );
}
