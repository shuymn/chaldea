// C1 `rows.group`: each combination of closed, card, attention, decision, turn and inputs
// lands in one group with one line; the conflicting combinations pick the earlier rule.

import { describe, expect, test } from "vitest";

import { type Brief, type CardView, NO_BRIEF } from "../sync/state";
import { groupOf, type RowFacts } from "./rows";

const card: CardView = { approvalId: "a1", launch: "l1", toolName: "Bash", preview: "rm -rf target/tmp" };
const decision: Brief = {
  text: "D-9c2e: 画面の下書きを承認しますか？ Options: approve, revise.",
  at: "2026-12-11T00:00:00Z",
  taskSeq: 9,
  summary: "D-9c2e: 画面の下書きを承認しますか？ Options: approve, revise.",
  promptSeq: 4,
};
const later: Brief = { ...decision, text: "a later message", at: "2026-12-11T00:01:00Z" };

const base: RowFacts = {
  closed: false,
  process: "running",
  turn: "idle",
  task: "active",
  copy: { cards: [], attention: [], activeInputs: 0, brief: NO_BRIEF },
};

function facts(f: Partial<Omit<RowFacts, "copy">> & { copy?: Partial<NonNullable<RowFacts["copy"]>> | null }): RowFacts {
  const { copy, ...rest } = f;
  return { ...base, ...rest, copy: copy === null ? null : { ...base.copy!, ...copy } };
}

const PENDING = { task: "blocked", copy: { brief: decision } } as const;

describe("rows.group", () => {
  const cases: [string, RowFacts, { group: string; chip: string | null; line: string; answer: string | null }][] = [
    ["closed beats an open card", facts({ closed: true, copy: { cards: [card] } }), { group: "quiet", chip: "closed", line: "running · idle · task active", answer: null }],
    ["closed shows its brief", facts({ closed: true, copy: { brief: later } }), { group: "quiet", chip: "closed", line: "a later message", answer: null }],
    ["no copy, running: working from the host's values", facts({ turn: "running", copy: null }), { group: "working", chip: null, line: "running · running · task active", answer: null }],
    ["no copy never waits, whatever the host says", facts({ turn: "awaiting_approval", task: "blocked", copy: null }), { group: "quiet", chip: null, line: "running · awaiting approval · task blocked", answer: null }],
    ["an open card beats attention and a decision", facts({ ...PENDING, copy: { cards: [card], attention: [{ kind: "startup_stall" }], brief: decision } }), { group: "waiting", chip: "permission", line: "Bash: rm -rf target/tmp", answer: "permission" }],
    ["an open card beats a running turn", facts({ turn: "running", copy: { cards: [card], activeInputs: 1 } }), { group: "waiting", chip: "permission", line: "Bash: rm -rf target/tmp", answer: "permission" }],
    ["awaiting_approval without a card", facts({ turn: "awaiting_approval", copy: { attention: [{ kind: "startup_stall" }] } }), { group: "waiting", chip: "permission", line: "Awaiting an approval in the CLI", answer: null }],
    ["attention beats a running turn and a decision", facts({ ...PENDING, copy: { attention: [{ kind: "resume_blocked" }], brief: decision } }), { group: "waiting", chip: "attention", line: "Resume is blocked", answer: null }],
    ["a pending decision shows its question, not a later message", facts({ ...PENDING, copy: { brief: later } }), { group: "waiting", chip: "decision", line: "D-9c2e: 画面の下書きを承認しますか？", answer: "decision" }],
    ["a pending decision that does not parse", facts({ ...PENDING, copy: { brief: { ...decision, summary: "Should I ship?" } } }), { group: "waiting", chip: "decision", line: "Decision pending", answer: "decision" }],
    ["a blocked report without a summary is still pending", facts({ ...PENDING, copy: { brief: { ...decision, summary: null } } }), { group: "waiting", chip: "decision", line: "Decision pending", answer: "decision" }],
    ["a prompt after the report: not pending", facts({ task: "blocked", copy: { brief: { ...decision, promptSeq: 10 } } }), { group: "quiet", chip: null, line: decision.text, answer: null }],
    ["a running turn: not pending", facts({ task: "blocked", turn: "running", copy: { brief: decision } }), { group: "working", chip: null, line: decision.text, answer: null }],
    ["an active input: not pending", facts({ task: "blocked", copy: { brief: decision, activeInputs: 1 } }), { group: "working", chip: null, line: decision.text, answer: null }],
    ["a report not blocked: not pending", facts({ task: "completed", copy: { brief: decision } }), { group: "quiet", chip: null, line: decision.text, answer: null }],
    ["blocked with neither report nor prompt known: pending", facts({ task: "blocked" }), { group: "waiting", chip: "decision", line: "Decision pending", answer: "decision" }],
    ["blocked with only a prompt known: not pending", facts({ task: "blocked", copy: { brief: { ...NO_BRIEF, promptSeq: 7 } } }), { group: "quiet", chip: null, line: "running · idle · task blocked", answer: null }],
    ["blocked and running with neither known: working", facts({ task: "blocked", turn: "running" }), { group: "working", chip: null, line: "running · running · task blocked", answer: null }],
    ["a running turn: working", facts({ turn: "running", copy: { brief: later } }), { group: "working", chip: null, line: "a later message", answer: null }],
    ["an active input: working", facts({ copy: { activeInputs: 2 } }), { group: "working", chip: null, line: "running · idle · task active", answer: null }],
    ["the rest: quiet", facts({ process: "exited", turn: "unknown" }), { group: "quiet", chip: null, line: "exited · unknown · task active", answer: null }],
  ];
  test.each(cases)("%s", (_, f, want) => {
    const got = groupOf(f);
    expect({ group: got.group, chip: got.chip, line: got.line, answer: got.answer?.kind ?? null }).toEqual(want);
  });

  test("a permission row's Answer names its first open card; a brief line carries its time", () => {
    const two = groupOf(facts({ copy: { cards: [card, { ...card, approvalId: "a2" }] } }));
    expect(two.answer).toEqual({ kind: "permission", approvalId: "a1" });
    expect(groupOf(facts({ copy: { brief: later } })).at).toBe(later.at);
  });
});
