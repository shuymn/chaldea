import { useDaemonState } from "../client/context";
import type { PaneProps } from "../host/panes";
import type { TabOf } from "../state/workbench";
import { Conversation } from "./Conversation";
import { NewSession } from "./NewSession";

export function ChatPane({ tab: { sessionId }, focused }: PaneProps<TabOf<"chat">>) {
  const session = useDaemonState((state) =>
    sessionId === null ? undefined : state.sessions[sessionId],
  );
  return session ? (
    <Conversation key={session.id} session={session} focused={focused} />
  ) : (
    <NewSession focused={focused} />
  );
}
