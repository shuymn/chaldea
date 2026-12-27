import { awaitsOperator } from "./interactions";
import type { Status } from "./protocol";
import type { State } from "./reducer";
import { rootOf, sessionTitle, type SessionMap } from "./sessions";

export type AttentionAlert = {
  sessionId: string;
  mainSessionId: string;
  title: string;
  status: Extract<Status, "approval" | "input" | "failed">;
};
export type Attention = { count: number; alert?: AttentionAlert };

export function attentionCount(sessions: SessionMap): number {
  return Object.values(sessions).filter(awaitsOperator).length;
}

export function newAlerts(
  previous: SessionMap,
  { sessions, transcripts }: Pick<State, "sessions" | "transcripts">,
): AttentionAlert[] {
  return Object.values(sessions).flatMap((session) => {
    const { id, status } = session;
    const blocking = status === "approval" || status === "input" || status === "failed";
    return blocking && previous[id]?.status !== status
      ? [
          {
            sessionId: id,
            mainSessionId: rootOf(sessions, id),
            title: sessionTitle(session, transcripts[id]),
            status,
          },
        ]
      : [];
  });
}
