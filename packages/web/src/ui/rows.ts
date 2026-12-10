// A list row's group and one-line reason. A thread without its own copy is grouped from the
// host's values and never waits; one with a copy waits while it has an open card, an
// `awaiting_approval` turn, an attention cause, or a pending decision.

import type { AttentionCause } from "@chaldea/contracts/generated/AttentionCause";
import type { ProcessState } from "@chaldea/contracts/generated/ProcessState";
import type { TaskState } from "@chaldea/contracts/generated/TaskState";
import type { TurnState } from "@chaldea/contracts/generated/TurnState";

import { type Brief, type CardView, type HostRow, NO_BRIEF, rowView, type State, threadCopy } from "../sync/state";
import { TITLE } from "./attention";
import { parseDecision } from "./decision";
import { cardPreview, visible } from "./preview";

export type Group = "waiting" | "working" | "quiet";

export const GROUPS: readonly Group[] = ["waiting", "working", "quiet"];

export interface RowFacts {
  readonly closed: boolean;
  readonly process: ProcessState;
  readonly turn: TurnState;
  readonly task: TaskState;
  /** Null when the page holds no copy of the thread's stream. */
  readonly copy: {
    readonly cards: readonly CardView[];
    readonly attention: readonly AttentionCause[];
    readonly activeInputs: number;
    readonly brief: Brief;
  } | null;
}

export type Chip = "permission" | "decision" | "attention" | "closed" | null;

export interface RowLine {
  readonly group: Group;
  readonly chip: Chip;
  readonly line: string;
  /** Set when the line is the brief's: the time of its event. */
  readonly at: string | null;
  /** "Answer": bind the terminal's key bar to this card, or open the conversation. */
  readonly answer: { readonly kind: "permission"; readonly approvalId: string } | { readonly kind: "decision" } | null;
}

const label = (s: string) => s.replaceAll("_", " ");

/** Neither seq known (both 0): a snapshot's recent events held neither the report nor a later prompt. */
export function pendingDecision(f: RowFacts): boolean {
  const c = f.copy;
  if (c === null || f.task !== "blocked" || f.turn === "running" || c.activeInputs > 0) return false;
  const { taskSeq, promptSeq } = c.brief;
  return taskSeq > promptSeq || (taskSeq === 0 && promptSeq === 0);
}

export function groupOf(f: RowFacts): RowLine {
  const brief = f.copy?.brief ?? NO_BRIEF;
  const state = `${label(f.process)} · ${label(f.turn)} · task ${label(f.task)}`;
  const told = (group: Group, chip: Chip = null): RowLine =>
    brief.text === ""
      ? { group, chip, line: state, at: null, answer: null }
      : { group, chip, line: brief.text, at: brief.at, answer: null };
  if (f.closed) return told("quiet", "closed");
  const c = f.copy;
  if (c === null) return { group: f.turn === "running" ? "working" : "quiet", chip: null, line: state, at: null, answer: null };
  const card = c.cards[0];
  if (card !== undefined) {
    return {
      group: "waiting",
      chip: "permission",
      line: `${visible(card.toolName)}: ${cardPreview(card.preview)}`,
      at: null,
      answer: { kind: "permission", approvalId: card.approvalId },
    };
  }
  if (f.turn === "awaiting_approval") {
    return { group: "waiting", chip: "permission", line: TITLE.awaiting_approval, at: null, answer: null };
  }
  const cause = c.attention[0];
  if (cause !== undefined) return { group: "waiting", chip: "attention", line: TITLE[cause.kind], at: null, answer: null };
  if (pendingDecision(f)) {
    const d = brief.summary === null ? null : parseDecision(brief.summary);
    return {
      group: "waiting",
      chip: "decision",
      line: d === null || d.question === "" ? "Decision pending" : `${d.id}: ${d.question}`,
      at: null,
      answer: { kind: "decision" },
    };
  }
  return told(f.turn === "running" || c.activeInputs > 0 ? "working" : "quiet");
}

export function rowFacts(s: State, row: HostRow): RowFacts {
  const view = rowView(s, row);
  const copy = threadCopy(s, row.info.thread_id);
  return {
    closed: row.info.closed,
    process: view.process,
    turn: view.turn,
    task: view.task,
    copy:
      copy === null
        ? null
        : { cards: copy.cards, attention: copy.attention, activeInputs: copy.inputs.length, brief: copy.brief },
  };
}
