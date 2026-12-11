import type { AttentionCause } from "@chaldea/contracts/generated/AttentionCause";

import type { CardView, ThreadCopy } from "../sync/state";

export type Entry =
  | { readonly kind: AttentionCause["kind"] | "awaiting_approval"; readonly input: string | null }
  /** One open card: "Answer" binds the key bar to it. */
  | { readonly kind: "card"; readonly card: CardView };

export const TITLE: Record<Entry["kind"], string> = {
  session_start_timeout: "The CLI did not start its session in time",
  startup_stall: "The CLI stalled while starting",
  input_unconfirmed: "An input may or may not have reached the CLI",
  input_gate_timeout: "A queued input waited too long for readiness",
  resume_blocked: "Resume is blocked",
  awaiting_approval: "Awaiting an approval in the CLI",
  card: "Permission",
};

export function threadEntries(copy: ThreadCopy | null): Entry[] {
  if (copy === null) return [];
  const out: Entry[] = copy.cards.map((card) => ({ kind: "card", card }));
  for (const cause of copy.attention) out.push({ kind: cause.kind, input: "input_id" in cause ? cause.input_id : null });
  if (copy.turn === "awaiting_approval" && copy.cards.length === 0) out.push({ kind: "awaiting_approval", input: null });
  return out;
}
