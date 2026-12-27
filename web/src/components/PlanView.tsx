import { Collapsible } from "@base-ui/react/collapsible";
import { Check, ChevronRight, Circle, CircleDot } from "lucide-react";

import type { CiteOrigin } from "../cite/citations";
import type { PlanEntry } from "../state/protocol";
import { planProgress, type Plan } from "../state/transcript";
import { AnswerMarkdown } from "./AnswerMarkdown";

const planIcons: Record<string, typeof Circle> = { completed: Check, in_progress: CircleDot };
const planStatuses: Record<string, string> = { completed: "Completed", in_progress: "In progress" };

function PlanItem({ entry: { content, status } }: { entry: PlanEntry }) {
  const Icon = planIcons[status] ?? Circle;
  return (
    <li className="plan-item" data-status={status}>
      <Icon size={14} role="img" aria-label={planStatuses[status] ?? "Pending"} />
      <span>{content}</span>
    </li>
  );
}

type PlanViewProps = { plan: Plan; running: boolean; origin: CiteOrigin; sessionId: string };

export function PlanView({ plan, running, origin, sessionId }: PlanViewProps) {
  const { entries, markdown } = plan;
  const progress = planProgress(plan);
  return (
    <Collapsible.Root
      key={running ? "running" : "finished"}
      className="fold plan"
      defaultOpen={running}
    >
      <Collapsible.Trigger className="fold-trigger">
        <span>Plan</span>
        {progress !== "" && <span className="fold-elapsed">{progress}</span>}
        <ChevronRight size={12} className="chevron" aria-hidden />
      </Collapsible.Trigger>
      <Collapsible.Panel className="fold-panel">
        {markdown === "" ? (
          <ul className="plan-items" aria-label="Plan">
            {entries.map((entry, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- Every update replaces the whole list and entries may repeat.
              <PlanItem key={index} entry={entry} />
            ))}
          </ul>
        ) : (
          <AnswerMarkdown text={markdown} writing={false} origin={origin} sessionId={sessionId} />
        )}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
