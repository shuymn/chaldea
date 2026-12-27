import { compactionLabel, type CompactionSegment } from "../state/transcript";
import { ContextDivider } from "./ContextDivider";

export function CompactionFold({ segment }: { segment: CompactionSegment }) {
  const { status, summary, error, createdAt } = segment;
  const label = <span className="truncate">{compactionLabel(segment)}</span>;
  if (status === "in_progress") {
    return <ContextDivider>{label}</ContextDivider>;
  }
  const details: Record<string, string> = { completed: summary, failed: error };
  return (
    <ContextDivider time={createdAt} detail={details[status] ?? ""}>
      {label}
    </ContextDivider>
  );
}
