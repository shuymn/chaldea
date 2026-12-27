import { useMemo } from "react";

import { useDaemonState } from "../client/context";
import { agentName } from "../state/agent-config";
import { foldSummary, liveActivity } from "../state/format";
import type { Session } from "../state/protocol";
import { descendantsOf, isRunning, type SessionMap } from "../state/sessions";
import type { Transcript } from "../state/transcript";

type ChildrenOf = (sessions: SessionMap, mainId: string | null) => readonly Session[];

const childrenOf =
  (wanted: "side" | "subagent"): ChildrenOf =>
  (sessions, mainId) =>
    descendantsOf(sessions, mainId)
      .filter(({ kind, lifecycle }) => kind === wanted && lifecycle !== "archived")
      .toSorted((a, b) => (a.createdAt < b.createdAt ? -1 : 1));

export const subagentsOf = childrenOf("subagent");
export const sideChatsOf = childrenOf("side");

export const spawnedBy: ChildrenOf = (sessions, parentId) =>
  subagentsOf(sessions, parentId).filter((subagent) => subagent.parentId === parentId);

function useChildren(select: ChildrenOf, mainId: string | null): readonly Session[] {
  const sessions = useDaemonState((state) => state.sessions);
  return useMemo(() => select(sessions, mainId), [select, sessions, mainId]);
}

export const useSubagents = (mainId: string | null) => useChildren(subagentsOf, mainId);
export const useSpawned = (parentId: string) => useChildren(spawnedBy, parentId);
export const useSideChats = (mainId: string | null) => useChildren(sideChatsOf, mainId);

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

export function unsettled(sideChats: readonly Session[]): readonly Session[] {
  return sideChats.filter(({ lifecycle }) => lifecycle === "active");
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

const lastTurn = (transcript: Transcript | undefined) =>
  transcript?.turns[transcript.order.at(-1) ?? ""];

function currentActivity(session: Session, transcript: Transcript | undefined): string | undefined {
  const activity = lastTurn(transcript)?.segments.findLast(({ type }) => type === "activity");
  return session.status === "working" && activity?.type === "activity"
    ? liveActivity(activity, session.cwd)
    : undefined;
}

export function sideChatSummary(session: Session, transcript: Transcript | undefined): string {
  return currentActivity(session, transcript) ?? agentName(session);
}

export function subagentSummary(session: Session, transcript: Transcript | undefined): string {
  const current = currentActivity(session, transcript);
  if (current !== undefined) {
    return current;
  }
  const turn = lastTurn(transcript);
  return session.status === "idle" && turn?.phase === "completed"
    ? foldSummary(turn.result)
    : statusLabel(session);
}
