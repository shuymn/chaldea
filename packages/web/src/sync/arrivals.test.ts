// `cards.arrivals` (docs/design/t2-terminal.md §2.5): a thread's arrival marks. `requested`
// counts every applied `approval_requested`, also one its own page resolves; `replaced` counts
// every replacement of an existing copy (a snapshot, an epoch switch, an unfollow). Both live
// outside the copy and its stream and never decrease; a contiguous replay advances only
// `requested`.

import { describe, expect, test } from "vitest";

import type { CommandRunner } from "../commands/runner";
import { cardPort } from "../ui/cardPort";
import { threadId } from "./model/server";
import { seeded } from "./ops";
import type { Runner } from "./runner";
import type { Sim } from "./sim";
import { HOST, NO_ARRIVALS, threadCopy, threadStream } from "./state";

const T = threadId(2);
const S = threadStream(T);
const L1 = "0193cccc-0000-7000-8000-000000000001";
const A = (n: number) => `0193dddd-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

const marks = (sim: Sim) => sim.state.arrivals[S] ?? NO_ARRIVALS;

/** The page's `cardPort` over the sim's state, as the key bar reads it. */
const port = (sim: Sim) =>
  cardPort(
    { getState: () => sim.state, subscribe: () => () => {} } as unknown as Runner,
    { getState: () => ({ slots: {} }), subscribe: () => () => {} } as unknown as CommandRunner,
    T,
  );

function watching(): Sim {
  const sim = seeded();
  sim.server.launchReserved(T, L1);
  sim.dispatch({ type: "select", thread: T });
  sim.quiesce();
  expect(threadCopy(sim.state, T)).not.toBeNull();
  return sim;
}

/** Brings the socket back and waits out its backoff until a forward read of `stream` is in flight. */
function readOf(sim: Sim, stream: string): number {
  for (let i = 0; i < 50; i++) {
    sim.connect();
    const id = sim.flight(stream, "forward");
    if (id !== undefined) return id;
    sim.advance(1000);
  }
  throw new Error(`no forward read of ${stream}`);
}

/** Forces the next forward read of the thread past the replay bound: a snapshot. */
function burst(sim: Sim): void {
  for (let k = 0; k < 7; k++) sim.server.message(T, 3);
}

describe("cards.arrivals", () => {
  test("a request its own page resolves advances requested; the contiguous replay replaces nothing", () => {
    const sim = watching();
    const before = marks(sim);
    sim.server.approvalRequested(T, A(1), "Bash");
    sim.server.approvalResolved(T, A(1), "superseded");
    sim.quiesce();
    expect(threadCopy(sim.state, T)?.cards).toEqual([]);
    expect(marks(sim)).toEqual({ requested: before.requested + 1, replaced: before.replaced });
  });

  test("a contiguous reconnect and routine events advance neither mark", () => {
    const sim = watching();
    const before = marks(sim);
    sim.server.message(T, 3);
    sim.restart();
    sim.server.message(T, 3);
    sim.quiesce();
    expect(threadCopy(sim.state, T)?.cursor).toBe(sim.server.head(S));
    expect(marks(sim)).toEqual(before);
  });

  test("a snapshot replacing the copy advances replaced, once per snapshot", () => {
    const sim = watching();
    const before = marks(sim);
    burst(sim);
    sim.restart();
    sim.quiesce();
    expect(marks(sim)).toEqual({ ...before, replaced: before.replaced + 1 });
    burst(sim);
    sim.restart();
    sim.quiesce();
    expect(marks(sim)).toEqual({ ...before, replaced: before.replaced + 2 });
  });

  test("a cursor_ahead snapshot advances replaced", () => {
    const sim = watching();
    const before = marks(sim);
    const cursor = threadCopy(sim.state, T)!.cursor;
    sim.server.message(T, 3);
    for (const id of sim.conns.keys()) while (sim.socketStep(id));
    while (sim.deliverFrame());
    const fwd = sim.flight(S, "forward");
    if (fwd === undefined) throw new Error("no forward read");
    const a = sim.server.answer({ stream: S, afterSeq: cursor + 50, beforeSeq: null, limit: 4, epoch: sim.state.epoch });
    if (a.status !== 200 || a.body.mode !== "snapshot") throw new Error("no snapshot");
    expect(a.body.reason).toBe("cursor_ahead");
    sim.fail(fwd, { kind: "ok", body: a.body });
    sim.deliverId(fwd);
    expect(marks(sim)).toEqual({ ...before, replaced: before.replaced + 1 });
  });

  test("an epoch switch the host reports first drops the copy: replaced advances, and the replay from zero counts its requests", () => {
    const sim = watching();
    const before = marks(sim);
    sim.restart();
    sim.server.swap([2]);
    sim.server.launchReserved(T, L1);
    sim.server.approvalRequested(T, A(1), "Bash");
    sim.server.approvalResolved(T, A(1), "superseded");
    const host = readOf(sim, HOST);
    sim.serve(host);
    sim.deliverId(host);
    expect(sim.state.epoch).toBe("epoch-2");
    expect(sim.state.streams[S]?.copy).toBeNull();
    expect(marks(sim)).toEqual({ requested: before.requested, replaced: before.replaced + 1 });
    // The port reads the marks from the state: a dropped copy does not reset them.
    expect(port(sim).copy()).toMatchObject({ cards: [], ...marks(sim) });
    sim.quiesce();
    expect(threadCopy(sim.state, T)?.cursor).toBe(sim.server.head(S));
    expect(marks(sim)).toEqual({ requested: before.requested + 1, replaced: before.replaced + 1 });
  });

  test("an epoch switch the thread reports first (an epoch_changed snapshot) advances replaced once", () => {
    const sim = watching();
    const before = marks(sim);
    sim.restart();
    sim.server.swap([2]);
    const fwd = readOf(sim, S);
    sim.serve(fwd);
    const d = sim.responses.find((r) => r.id === fwd);
    expect(d?.result.kind === "ok" && d.result.body.mode === "snapshot" && d.result.body.reason).toBe("epoch_changed");
    sim.deliverId(fwd);
    expect(sim.state.epoch).toBe("epoch-2");
    expect(marks(sim)).toEqual({ ...before, replaced: before.replaced + 1 });
  });

  test("an epoch switch before the thread has a copy advances nothing", () => {
    // The first response adopts the page's epoch while the selected thread's stream has no copy.
    const sim = seeded();
    sim.dispatch({ type: "select", thread: T });
    expect(sim.state.epoch).toBeNull();
    expect(sim.state.streams[S]?.copy).toBeNull();
    sim.quiesce();
    expect(sim.state.epoch).toBe("epoch-1");
    expect(threadCopy(sim.state, T)).not.toBeNull();
    expect(marks(sim)).toEqual(NO_ARRIVALS);
  });

  test("an unfollow advances replaced and keeps the marks while the stream is gone", () => {
    const sim = watching();
    sim.server.approvalRequested(T, A(1), "Bash");
    sim.quiesce();
    const before = marks(sim);
    // Another thread selected and this one closed: it leaves the followed set.
    sim.dispatch({ type: "select", thread: threadId(3) });
    sim.server.close(T);
    sim.quiesce();
    expect(sim.state.streams[S]).toBeUndefined();
    expect(marks(sim)).toEqual({ ...before, replaced: before.replaced + 1 });
    sim.dispatch({ type: "select", thread: T });
    sim.quiesce();
    // The new copy's replay from zero applies the request again: the marks only grow.
    expect(marks(sim)).toEqual({ requested: before.requested + 1, replaced: before.replaced + 1 });
  });

  test("a thread's first snapshot, with no copy before it, advances replaced", () => {
    const sim = seeded();
    for (let k = 0; k < 9; k++) sim.server.message(T, 3);
    sim.dispatch({ type: "select", thread: T });
    const fwd = readOf(sim, S);
    sim.serve(fwd);
    const d = sim.responses.find((r) => r.id === fwd);
    expect(d?.result.kind === "ok" && d.result.body.mode === "snapshot" && d.result.body.reason).toBe("too_many_events");
    expect(sim.state.streams[S]?.copy ?? null).toBeNull();
    sim.deliverId(fwd);
    expect(threadCopy(sim.state, T)).not.toBeNull();
    expect(marks(sim)).toEqual({ requested: 0, replaced: 1 });
  });

  test("an unfollow of a thread with no copy (its read answered 404) advances nothing", () => {
    const sim = seeded();
    sim.dispatch({ type: "select", thread: T });
    const fwd = readOf(sim, S);
    sim.fail(fwd, { kind: "status", status: 404, retryAfter: null });
    sim.deliverId(fwd);
    expect(sim.state.streams[S]).toBeUndefined();
    expect(marks(sim)).toEqual(NO_ARRIVALS);
  });
});
