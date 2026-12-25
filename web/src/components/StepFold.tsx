import { Collapsible } from "@base-ui/react/collapsible";
import { Check, ChevronRight, Circle, CircleDot } from "lucide-react";
import { memo } from "react";

import { useNow } from "../client/clock";
import { activitySummary, foldSummary, formatDuration, liveActivity } from "../state/format";
import type { PlanEntry, TurnResult } from "../state/protocol";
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

type StepStatusProps = { running: boolean; startedAt: string; result: TurnResult };

export function StepStatus({ running, startedAt, result }: StepStatusProps) {
  return (
    <div className="fold fold-status" data-running={running || undefined}>
      {running ? (
        <LiveSummary startedAt={startedAt} activity="Working…" />
      ) : (
        <span className="truncate">{foldSummary(result)}</span>
      )}
    </div>
  );
}

const planIcons: Record<string, typeof Circle> = { completed: Check, in_progress: CircleDot };

function PlanItem({ entry }: { entry: PlanEntry }) {
  const Icon = planIcons[entry.status] ?? Circle;
  return (
    <li className="plan-item" data-status={entry.status}>
      <Icon size={12} aria-hidden />
      <span className="truncate">{entry.content}</span>
    </li>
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
  const { steps, plan, startedAt, endedAt } = segment;
  const active = props.trailing || (props.running && !steps.every(isSettled));
  const durationMs = props.durationMs ?? Date.parse(endedAt) - Date.parse(startedAt);
  return (
    <Collapsible.Root key={active ? "running" : "finished"} className="fold">
      <Collapsible.Trigger className="fold-trigger" data-running={active || undefined}>
        {active ? (
          <LiveSummary startedAt={startedAt} activity={liveActivity(segment, cwd)} />
        ) : (
          <span className="truncate">
            {activitySummary(steps, cwd, { durationMs, stopReason })}
          </span>
        )}
        <ChevronRight size={12} className="chevron" aria-hidden />
      </Collapsible.Trigger>
      <Collapsible.Panel className="fold-panel" render={<ul />}>
        {plan.map((entry) => (
          <PlanItem key={entry.content} entry={entry} />
        ))}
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
