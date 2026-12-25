import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight } from "lucide-react";

import { foldSummary, formatDuration } from "../state/format";
import type { ToolContent, TurnResult } from "../state/protocol";
import type { Step } from "../state/transcript";
import { useNow } from "./useNow";

function outputText(content: ToolContent[] | null | undefined): string {
  return (content ?? [])
    .map((item) => (item.type === "diff" ? item.path : item.content?.text))
    .filter(Boolean)
    .join("\n");
}

function StepDetail({ step }: { step: Step }) {
  if (step.type === "thought") {
    return <li className="step step-thought">{step.text}</li>;
  }
  const output = outputText(step.content);
  return (
    <li className="step">
      <div className="step-title" data-status={step.status}>
        {step.title || step.kind || "Tool"}
      </div>
      {output !== "" && <pre className="step-output">{output}</pre>}
    </li>
  );
}

function LiveSummary({ startedAt, activity }: { startedAt: string; activity: string }) {
  const now = useNow(1000);
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  const elapsed = seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
  return (
    <>
      <span className="truncate">{activity || "Working…"}</span>
      <span className="fold-elapsed">{elapsed}</span>
    </>
  );
}

type StepFoldProps = {
  running: boolean;
  startedAt: string;
  activity: string;
  steps: Step[];
  result: TurnResult;
};

export function StepFold({ running, startedAt, activity, steps, result }: StepFoldProps) {
  return (
    <Collapsible.Root key={running ? "running" : "finished"} className="fold">
      <Collapsible.Trigger className="fold-trigger" disabled={steps.length === 0}>
        {running ? (
          <LiveSummary startedAt={startedAt} activity={activity} />
        ) : (
          <span className="truncate">{foldSummary(result)}</span>
        )}
        {steps.length > 0 && <ChevronRight size={12} className="chevron" aria-hidden />}
      </Collapsible.Trigger>
      <Collapsible.Panel className="fold-panel" render={<ul />}>
        {steps.map((step) => (
          <StepDetail key={step.id} step={step} />
        ))}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
