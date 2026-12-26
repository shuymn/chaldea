import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight } from "lucide-react";

import { compactionLabel, type CompactionSegment } from "../state/transcript";

export function CompactionFold({ segment }: { segment: CompactionSegment }) {
  const { status, summary, error } = segment;
  const detail = status === "failed" ? error : summary;
  const label = compactionLabel(segment);
  if (detail === "" || status === "in_progress") {
    return (
      <div className="fold fold-status" role="status">
        {label}
      </div>
    );
  }
  return (
    <Collapsible.Root className="fold">
      <Collapsible.Trigger className="fold-trigger">
        <span>{label}</span>
        <ChevronRight size={12} className="chevron" aria-hidden />
      </Collapsible.Trigger>
      <Collapsible.Panel className="handoff-summary">{detail}</Collapsible.Panel>
    </Collapsible.Root>
  );
}
