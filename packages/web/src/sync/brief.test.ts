// The thread copy's `brief`: the newer of the latest task summary and assistant text, the
// seqs of the latest task report and prompt, from the stream's own events; a snapshot seeds
// it from its `recent_events` without applying them to anything else.

import { describe, expect, test } from "vitest";

import { threadId } from "./model/server";
import { MODEL_CONFIG, Sim, TEST_CONFIG } from "./sim";
import { BRIEF_TEXT, threadCopy } from "./state";

const T = threadId(2);
const L = "0193cccc-0000-7000-8000-000000000001";
const A = "0193eeee-0000-7000-8000-000000000001";
const I = "0193dddd-0000-7000-8000-000000000001";

function following(recent = 1): Sim {
  const sim = new Sim(TEST_CONFIG, { ...MODEL_CONFIG, recent });
  sim.server.register(1, false);
  sim.server.register(2, false);
  sim.boot();
  sim.dispatch({ type: "select", thread: T });
  sim.quiesce();
  return sim;
}

const brief = (sim: Sim) => threadCopy(sim.state, T)?.brief;
const head = (sim: Sim) => sim.server.head(`thread:${T}`);

describe("brief", () => {
  test("follows task reports, assistant text and prompts in stream order", () => {
    const sim = following();
    expect(brief(sim)).toEqual({ text: "", at: "", taskSeq: 0, summary: null, promptSeq: 0 });
    sim.server.userMessage(T, "go");
    sim.quiesce();
    const prompt = head(sim);
    expect(brief(sim)).toMatchObject({ text: "", promptSeq: prompt, taskSeq: 0 });
    sim.server.taskSet(T, "blocked", "D-0a1b: Ship it? Options: yes, no.");
    sim.quiesce();
    const task = head(sim) - 1;
    expect(brief(sim)).toMatchObject({ text: "D-0a1b: Ship it? Options: yes, no.", taskSeq: task, promptSeq: prompt });
    sim.server.message(T, 3, "ok");
    sim.quiesce();
    expect(brief(sim)).toMatchObject({ text: "oko", taskSeq: task, summary: "D-0a1b: Ship it? Options: yes, no." });
    sim.server.taskSet(T, "active", null);
    sim.quiesce();
    expect(brief(sim)).toMatchObject({ text: "oko", taskSeq: head(sim) - 1, summary: null });
  });

  test("the text is cut to its limit; the summary is kept whole", () => {
    const sim = following();
    const long = "あ".repeat(BRIEF_TEXT + 50);
    sim.server.taskSet(T, "blocked", long);
    sim.quiesce();
    expect(brief(sim)?.text).toBe("あ".repeat(BRIEF_TEXT));
    expect(brief(sim)?.summary).toBe(long);
  });

  test("a snapshot seeds the brief from its recent events and nothing else from them", () => {
    const sim = new Sim(TEST_CONFIG, { ...MODEL_CONFIG, recent: 20 });
    sim.server.register(1, false);
    sim.server.register(2, false);
    sim.server.status(T, "process", "running");
    sim.server.launchReserved(T, L);
    sim.server.inputCreated(T, I, "a prompt");
    sim.server.inputState(T, I, "cancelled", { kind: "cancelled" });
    sim.server.approvalRequested(T, A, "Bash");
    sim.server.approvalResolved(T, A, "ran");
    sim.server.userMessage(T, "go");
    sim.server.taskSet(T, "blocked", "D-0a1b: Ship it? Options: yes, no.");
    sim.boot();
    sim.dispatch({ type: "select", thread: T });
    sim.quiesce();
    const copy = threadCopy(sim.state, T);
    // Past the replay bound the copy is the snapshot's: a replay would have kept the
    // cancelled input in `done`.
    expect(copy?.brief).toMatchObject({
      text: "D-0a1b: Ship it? Options: yes, no.",
      taskSeq: head(sim) - 1,
      promptSeq: head(sim) - 2,
    });
    expect(copy?.cards).toEqual([]);
    expect(copy?.inputs).toEqual([]);
    expect(copy?.done).toEqual([]);
  });

  /** A thread past the replay bound whose last events are a prompt, a blocked report and a message. */
  function reported(recent: number): Sim {
    const sim = new Sim(TEST_CONFIG, { ...MODEL_CONFIG, recent });
    sim.server.register(1, false);
    sim.server.register(2, false);
    sim.server.inputCreated(T, I, "a prompt");
    sim.server.inputState(T, I, "cancelled", { kind: "cancelled" });
    for (let k = 0; k < 8; k++) sim.server.message(T, 2, `m${k}`);
    sim.server.userMessage(T, "go");
    sim.server.taskSet(T, "blocked", "D-0a1b: Ship it? Options: yes, no.");
    sim.server.message(T, 4, "done");
    return sim;
  }

  test("a snapshot whose recent events come out of order seeds the brief in seq order", () => {
    const sim = reported(20);
    const answer = sim.server.answer.bind(sim.server);
    sim.server.answer = (q) => {
      const a = answer(q);
      if (a.status === 200 && a.body.mode === "snapshot" && a.body.snapshot.stream === "thread") {
        a.body.snapshot.recent_events = [...a.body.snapshot.recent_events].reverse();
      }
      return a;
    };
    sim.boot();
    sim.dispatch({ type: "select", thread: T });
    sim.quiesce();
    expect(brief(sim)).toMatchObject({ text: "done", taskSeq: head(sim) - 2, promptSeq: head(sim) - 3 });
  });

  test("a live stream and a snapshot of the same events give equal briefs", () => {
    const live = new Sim(TEST_CONFIG, { ...MODEL_CONFIG, recent: 20 });
    live.server.register(1, false);
    live.server.register(2, false);
    live.boot();
    live.dispatch({ type: "select", thread: T });
    live.quiesce();
    // One event at a time, so the copy applies each from the stream.
    const steps = [
      () => live.server.inputCreated(T, I, "a prompt"),
      () => live.server.inputState(T, I, "cancelled", { kind: "cancelled" }),
      ...Array.from({ length: 8 }, (_, k) => () => live.server.message(T, 2, `m${k}`)),
      () => live.server.userMessage(T, "go"),
      () => live.server.taskSet(T, "blocked", "D-0a1b: Ship it? Options: yes, no."),
      () => live.server.message(T, 4, "done"),
    ];
    for (const step of steps) {
      step();
      live.quiesce();
    }
    const snap = reported(20);
    snap.boot();
    snap.dispatch({ type: "select", thread: T });
    snap.quiesce();
    // The snapshot's copy: a live replay keeps the cancelled input in `done`.
    expect(threadCopy(live.state, T)?.done).toHaveLength(1);
    expect(threadCopy(snap.state, T)?.done).toEqual([]);
    expect(brief(snap)).toEqual(brief(live));
    expect(brief(live)?.text).toBe("done");
  });
});
