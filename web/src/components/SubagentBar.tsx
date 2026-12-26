import { ChevronRight } from "lucide-react";

import { useNow } from "../client/clock";
import { useDaemonState } from "../client/context";
import { useDrag } from "../host/drag";
import { useWorkbenchController } from "../host/workbench";
import { formatElapsed } from "../state/format";
import type { Session } from "../state/protocol";
import { isRunning, sessionTitle } from "../state/sessions";
import { useOpenBeside } from "./FileCard";
import { subagentDrag } from "./drag-items";
import { HarnessGlyph } from "./HarnessGlyph";
import { subagentSummary } from "./subagents";

export function SubagentBar({ mainId, subagent }: { mainId: string; subagent: Session }) {
  const openBeside = useOpenBeside(mainId);
  const now = useNow(30_000);
  const title = useDaemonState((state) => sessionTitle(subagent, state.transcripts[subagent.id]));
  const summary = useDaemonState((state) =>
    subagentSummary(subagent, state.transcripts[subagent.id]),
  );
  const controller = useWorkbenchController();
  const drag = useDrag().source(() => subagentDrag(controller, subagent, title));
  return (
    <button
      type="button"
      className="subagent-bar"
      data-running={isRunning(subagent) || undefined}
      onClick={() => openBeside({ kind: "subagents", openSessionId: subagent.id })}
      {...drag}
    >
      <HarnessGlyph target={subagent.target} />
      <span className="subagent-title truncate">{title}</span>
      <span className="subagent-summary truncate">{summary}</span>
      <span className="subagent-elapsed">{formatElapsed(subagent.createdAt, now)}</span>
      <ChevronRight size={12} aria-hidden />
    </button>
  );
}
