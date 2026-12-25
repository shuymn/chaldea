import { useDaemonState } from "../client/context";
import type { Pane } from "../host/panes";
import { Conversation } from "./Conversation";
import { NewSession } from "./NewSession";

export function ChatPane({ pane }: { pane: Pane }) {
  const session = useDaemonState((state) =>
    pane.sessionId === null ? undefined : state.sessions[pane.sessionId],
  );
  return session ? <Conversation key={session.id} session={session} /> : <NewSession />;
}
