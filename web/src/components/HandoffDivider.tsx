import { Collapsible } from "@base-ui/react/collapsible";
import { ArrowRight, ChevronRight } from "lucide-react";

import { formatClock } from "../state/format";
import type { Handoff } from "../state/protocol";
import { HarnessGlyph } from "./HarnessGlyph";

export function HandoffDivider({ handoff, time }: { handoff: Handoff; time: string }) {
  const { fromTarget, fromModel, toTarget, toModel, turns, summary } = handoff;
  return (
    <Collapsible.Root className="handoff">
      <div className="handoff-row">
        <Collapsible.Trigger className="handoff-trigger">
          <HarnessGlyph target={fromTarget} />
          <ArrowRight size={12} aria-hidden />
          <HarnessGlyph target={toTarget} />
          <span className="truncate">
            {fromModel || fromTarget} → {toModel || toTarget} · Context handed off ({turns}{" "}
            {turns === 1 ? "turn" : "turns"})
          </span>
          <ChevronRight size={12} className="chevron" aria-hidden />
        </Collapsible.Trigger>
        <time dateTime={time}>{formatClock(time)}</time>
      </div>
      <Collapsible.Panel className="handoff-summary">{summary}</Collapsible.Panel>
    </Collapsible.Root>
  );
}
