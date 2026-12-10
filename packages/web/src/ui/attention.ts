// One thread's attention entries for its live strip (docs/design/w2-composer.md §2.4,
// docs/design/t2-terminal.md §2.6): its open approval cards first, then its causes and, with no
// open card, the `awaiting_approval` turn state, from the thread's own copy only (F1), never a host
// "last known" value. They follow the copy: `status_changed`, snapshots, and unfollowing
// (which drops the copy).

import type { AttentionCause } from "@chaldea/contracts/generated/AttentionCause";

import { type CardView, type State, threadCopy } from "../sync/state";

export type Entry =
  /** `input`: the input a cause names, when it names one. */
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

export function threadEntries(s: State, thread: string): Entry[] {
  const copy = threadCopy(s, thread);
  if (copy === null) return [];
  const out: Entry[] = copy.cards.map((card) => ({ kind: "card", card }));
  for (const cause of copy.attention) out.push({ kind: cause.kind, input: "input_id" in cause ? cause.input_id : null });
  if (copy.turn === "awaiting_approval" && copy.cards.length === 0) out.push({ kind: "awaiting_approval", input: null });
  return out;
}
