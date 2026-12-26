import type { PaneProps } from "../host/panes";
import { useWorkbenchController } from "../host/workbench";
import type { TabOf } from "../state/workbench";
import { sideChatSummary, unsettled, useSideChats } from "./children";
import { RailList } from "./RailList";

export function SideChatsPane(props: PaneProps<TabOf<"side-chats">>) {
  const controller = useWorkbenchController();
  const sideChats = useSideChats(controller.mainId);
  const active = unsettled(sideChats);
  return (
    <RailList
      {...props}
      managed
      title="Side chats"
      active={{
        label: "Active side chats",
        sessions: active,
        empty: (
          <>
            <p className="menu-empty">No active side chats</p>
            <button
              type="button"
              className="ghost-trigger rail-create"
              onClick={() => void controller.newSideChat()}
            >
              New side chat
            </button>
          </>
        ),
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
