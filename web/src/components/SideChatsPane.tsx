import type { PaneProps } from "../host/panes";
import { useWorkbenchController } from "../host/workbench";
import type { TabOf } from "../state/workbench";
import { sideChatSummary, unsettled, useSideChats } from "./children";
import { RailList } from "./RailList";

export function SideChatsPane(props: PaneProps<TabOf<"side-chats">>) {
  const sideChats = useSideChats(useWorkbenchController().mainId);
  const active = unsettled(sideChats);
  return (
    <RailList
      {...props}
      managed
      title="Side chats"
      active={{
        label: "Active side chats",
        sessions: active,
        empty: <p className="menu-empty">No active side chats</p>,
      }}
      shelf={{
        title: "Settled",
        preference: "sideChats.settled",
        sessions: sideChats.filter((session) => !active.includes(session)),
      }}
      summarize={sideChatSummary}
    />
  );
}
