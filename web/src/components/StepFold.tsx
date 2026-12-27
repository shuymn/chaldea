import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight } from "lucide-react";
import { memo } from "react";

import { useNow } from "../client/clock";
import { activitySummary, foldSummary, formatDuration, liveActivity } from "../state/format";
import type { TurnResult } from "../state/protocol";
import { isSettled } from "../state/steps";
import type { ActivitySegment } from "../state/transcript";
import { StepItem } from "./StepItem";

function LiveSummary({ startedAt, activity }: { startedAt: string; activity: string }) {
  const now = useNow(1000);
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  const elapsed = seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
  return (
    <>
      <span className="truncate">{activity}</span>
      <span className="fold-elapsed">{elapsed}</span>
    </>
  );
}

type StepStatusProps = {
  running: boolean;
  startedAt: string;
  result: TurnResult;
  activity?: string;
};

export function StepStatus({ running, startedAt, result, activity = "Working…" }: StepStatusProps) {
  return (
    <div className="fold fold-status" data-running={running || undefined}>
      {running ? (
        <LiveSummary startedAt={startedAt} activity={activity} />
      ) : (
        <span className="truncate">{foldSummary(result)}</span>
      )}
    </div>
  );
}

type StepFoldProps = {
  segment: ActivitySegment;
  cwd: string;
  running: boolean;
  trailing: boolean;
  durationMs: number | undefined;
  stopReason: string | undefined;
};

export const StepFold = memo(function StepFold(props: StepFoldProps) {
  const { segment, cwd, stopReason } = props;
  const { steps, startedAt, endedAt } = segment;
  const active = props.trailing || (props.running && !steps.every(isSettled));
  const durationMs = props.durationMs ?? Date.parse(endedAt) - Date.parse(startedAt);
  const summary = active ? (
    <LiveSummary startedAt={startedAt} activity={liveActivity(segment, cwd)} />
  ) : (
    <span className="truncate">{activitySummary(steps, cwd, { durationMs, stopReason })}</span>
  );
  if (steps.length === 0) {
    return (
      <div className="fold fold-status" data-running={active || undefined}>
        {summary}
      </div>
    );
  }
  return (
    <Collapsible.Root key={active ? "running" : "finished"} className="fold">
      <Collapsible.Trigger className="fold-trigger" data-running={active || undefined}>
        {summary}
        <ChevronRight size={12} className="chevron" aria-hidden />
      </Collapsible.Trigger>
      <Collapsible.Panel className="fold-panel" render={<ul />}>
        {steps.map((step, index) => (
          <StepItem
            key={step.id}
            step={step}
            cwd={cwd}
            active={active && (step.type === "tool" || index === steps.length - 1)}
          />
        ))}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
});
