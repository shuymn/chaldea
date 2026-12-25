import type { Session } from "./protocol";
import type { PendingPermission, PendingQuestion, Transcript } from "./transcript";

export type Interaction =
  | { kind: "approval"; permission: PendingPermission }
  | { kind: "question"; question: PendingQuestion };
export type WaitingTarget = { session: Session; interaction: Interaction; count: number };

export function awaitsOperator({ status }: Session): boolean {
  return status === "approval" || status === "input";
}

export function waitingTargets(
  sessions: readonly Session[],
  transcripts: Readonly<Record<string, Transcript>>,
): WaitingTarget[] {
  return sessions.flatMap((session) => {
    const { permissions = [], questions = [] } = transcripts[session.id] ?? {};
    const interactions: Interaction[] = [
      ...permissions.map((permission) => ({ kind: "approval" as const, permission })),
      ...questions.map((question) => ({ kind: "question" as const, question })),
    ];
    const [interaction] = interactions;
    return interaction ? [{ session, interaction, count: interactions.length }] : [];
  });
}

export function needsTargets(waiting: readonly WaitingTarget[], sessionId: string): boolean {
  return waiting.some(({ session, count }) => count > 1 || session.id !== sessionId);
}
