// T2-13 `cards.project` (docs/design/t2-terminal.md §2.6): the thread copy's open approval
// cards come from its own stream only: the snapshot's `open_approvals`, then
// `approval_requested` and `approval_resolved`. The random schedules are converges.test.ts's
// card case; this file pins the two sources and their join.

import { describe, expect, test } from "vitest";

import { threadId } from "./model/server";
import { seeded } from "./ops";
import type { Sim } from "./sim";
import { threadCopy } from "./state";

const T = threadId(1);
const A = (n: number) => `0193dddd-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const L1 = "0193cccc-0000-7000-8000-000000000001";
const L2 = "0193cccc-0000-7000-8000-000000000002";

function watching(): Sim {
  const sim = seeded();
  sim.dispatch({ type: "select", thread: T });
  sim.quiesce();
  return sim;
}

/** Forces the next forward read of the thread to be a snapshot (past the replay bound). */
function viaSnapshot(sim: Sim): void {
  for (let k = 0; k < 7; k++) sim.server.message(T, 3);
  sim.restart();
  sim.quiesce();
}

const cards = (sim: Sim) => threadCopy(sim.state, T)?.cards.map((c) => [c.approvalId, c.launch, c.toolName, c.preview]);

describe("cards.project", () => {
  test("events open and resolve cards, in opening order, with the tool input as text", () => {
    const sim = watching();
    sim.server.launchReserved(T, L1);
    sim.server.approvalRequested(T, A(1), "Bash");
    sim.server.approvalRequested(T, A(2), "Edit");
    sim.quiesce();
    expect(cards(sim)).toEqual([
      [A(1), L1, "Bash", '{"command":"run Bash"}'],
      [A(2), L1, "Edit", '{"command":"run Edit"}'],
    ]);
    sim.server.approvalResolved(T, A(1), "superseded");
    sim.quiesce();
    expect(cards(sim)).toEqual([[A(2), L1, "Edit", '{"command":"run Edit"}']]);
    sim.server.approvalResolved(T, A(2), "ran");
    sim.quiesce();
    expect(cards(sim)).toEqual([]);
  });

  test("a snapshot gives the open cards; later events join them", () => {
    const sim = watching();
    sim.server.launchReserved(T, L1);
    sim.server.approvalRequested(T, A(1), "Bash");
    sim.server.approvalRequested(T, A(2), "Edit");
    sim.server.approvalResolved(T, A(1), "expired");
    viaSnapshot(sim);
    expect(cards(sim)).toEqual([[A(2), L1, "Edit", '{"command":"run Edit"}']]);
    sim.server.launchReserved(T, L2);
    sim.server.approvalRequested(T, A(3), "Bash");
    sim.server.approvalResolved(T, A(2), "superseded");
    sim.quiesce();
    expect(cards(sim)).toEqual([[A(3), L2, "Bash", '{"command":"run Bash"}']]);
  });
});
