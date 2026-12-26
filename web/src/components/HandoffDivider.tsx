import { Collapsible } from "@base-ui/react/collapsible";
import { ArrowRight, ChevronRight } from "lucide-react";

import { useDaemonState } from "../client/context";
import { modelName } from "../state/agent-config";
import { formatClock } from "../state/format";
import type { Handoff } from "../state/protocol";
import { targetInfo } from "../state/reducer";
import { HarnessGlyph } from "./HarnessGlyph";

function useModelName(sessionId: string, target: string, model: string): string {
  return useDaemonState((state) => {
    const host = state.sessions[sessionId]?.host ?? "";
    return modelName(targetInfo(state, host, target) ?? targetInfo(state, "", target), model);
  });
}

type HandoffDividerProps = { sessionId: string; handoff: Handoff; time: string };

export function HandoffDivider({ sessionId, handoff, time }: HandoffDividerProps) {
  const { fromSession, fromTarget, fromModel, toTarget, toModel, turns, summary } = handoff;
  const from = useModelName(sessionId, fromTarget, fromModel);
  const to = useModelName(sessionId, toTarget, toModel);
  return (
    <Collapsible.Root className="handoff">
      <div className="handoff-row">
        <Collapsible.Trigger className="handoff-trigger">
          <HarnessGlyph target={fromTarget} />
          <ArrowRight size={12} aria-hidden />
          <HarnessGlyph target={toTarget} />
          <span className="truncate">
            {fromSession
              ? "Context from the main chat"
              : `${from || fromTarget} → ${to || toTarget} · Context handed off`}{" "}
            ({turns} {turns === 1 ? "turn" : "turns"})
          </span>
          <ChevronRight size={12} className="chevron" aria-hidden />
        </Collapsible.Trigger>
        <time dateTime={time}>{formatClock(time)}</time>
      </div>
      <Collapsible.Panel className="handoff-summary">{summary}</Collapsible.Panel>
    </Collapsible.Root>
  );
}
