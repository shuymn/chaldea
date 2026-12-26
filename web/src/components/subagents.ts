import { useMemo } from "react";

import { useDaemonState } from "../client/context";
import { foldSummary, liveActivity } from "../state/format";
import type { Session } from "../state/protocol";
import { isRunning } from "../state/sessions";
import type { Transcript } from "../state/transcript";

export function subagentsOf(
  sessions: Readonly<Record<string, Session>>,
  mainId: string | null,
): readonly Session[] {
  return Object.values(sessions)
    .filter(
      ({ kind, parentId, lifecycle }) =>
        kind === "subagent" && parentId === mainId && lifecycle !== "archived",
    )
    .toSorted((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

export function useSubagents(mainId: string | null): readonly Session[] {
  const sessions = useDaemonState((state) => state.sessions);
  return useMemo(() => subagentsOf(sessions, mainId), [sessions, mainId]);
}

export function groupByTurn(
  subagents: readonly Session[],
  order: readonly string[],
  turns: Transcript["turns"],
): ReadonlyMap<string | undefined, readonly Session[]> {
  return Map.groupBy(subagents, ({ createdAt }) =>
    order.findLast((id) => Date.parse(turns[id]?.startedAt ?? "") <= Date.parse(createdAt)),
  );
}

export function activeSubagents(subagents: readonly Session[]): readonly Session[] {
  return subagents.filter(isRunning);
}

const statusLabels = {
  idle: "Completed",
  working: "Working…",
  approval: "Waiting for approval",
  input: "Waiting for input",
  failed: "Failed",
} as const;

export function statusLabel({ status }: Session): string {
  return statusLabels[status];
}

export function subagentSummary(session: Session, transcript: Transcript | undefined): string {
  const turn = transcript?.turns[transcript.order.at(-1) ?? ""];
  const activity = turn?.segments.findLast((segment) => segment.type === "activity");
  if (session.status === "working" && activity) {
    return liveActivity(activity, session.cwd);
  }
  return session.status === "idle" && turn?.phase === "completed"
    ? foldSummary(turn.result)
    : statusLabel(session);
}
