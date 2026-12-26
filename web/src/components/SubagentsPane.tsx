import type { PaneProps } from "../host/panes";
import { useWorkbenchController } from "../host/workbench";
import type { TabOf } from "../state/workbench";
import { activeSubagents, subagentSummary, useSubagents } from "./children";
import { RailList } from "./RailList";

export function SubagentsPane(props: PaneProps<TabOf<"subagents">>) {
  const subagents = useSubagents(useWorkbenchController().mainId);
  const active = activeSubagents(subagents);
  return (
    <RailList
      {...props}
      title="Subagents"
      active={{
        label: "Active subagents",
        sessions: active,
        empty: <p className="menu-empty">No active subagents</p>,
      }}
      shelf={{
        title: "Completed",
        preference: "subagents.completed",
        sessions: subagents.filter((session) => !active.includes(session)),
      }}
      summarize={subagentSummary}
    />
  );
}
