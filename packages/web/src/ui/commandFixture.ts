// Test-only: the command reducer against a live sim, with a CommandRunner-shaped facade for
// `bindOps`, and a thread whose launch is running (the retry and dismiss tests share it).

import type { Reply } from "../commands/client";
import { context, refusal, threadLabel } from "../commands/controls";
import { type CmdAction, type CmdEffect, type CmdState, initialCmdState, reduceCommands } from "../commands/reducer";
import type { CmdInput, CommandRunner } from "../commands/runner";
import { threadId } from "../sync/model/server";
import { seeded } from "../sync/ops";
import type { Sim } from "../sync/sim";
import { bindOps } from "./ops";

export const T = threadId(2);
export const L1 = "0193cccc-0000-7000-8000-000000000001";
export const L2 = "0193cccc-0000-7000-8000-000000000002";
export const I1 = "0193dddd-0000-7000-8000-000000000001";
const BUSY = { kind: "not_done", status: 503, code: "busy", retryAfter: 0 } as const;

type Post = Extract<CmdEffect, { type: "post" }>;

export function harness(sim: Sim) {
  let s: CmdState = initialCmdState(0);
  const posts: Post[] = [];
  const run = (a: CmdInput) => {
    const [next, effects] = reduceCommands(s, { ...a, now: 0 } as CmdAction);
    s = next;
    for (const e of effects) if (e.type === "post") posts.push(e);
  };
  run({ type: "context", ctx: context(sim.state) });
  const runner = {
    getState: () => s,
    dispatch: run,
    gesture: (g: { slot: string; name: never; thread: string | null; args: Record<string, unknown>; allowed: (x: typeof sim.state) => boolean }) =>
      run({
        type: "gesture",
        ...g,
        label: g.thread === null ? null : threadLabel(sim.state, g.thread),
        allowed: g.allowed(sim.state),
        why: refusal(sim.state, g.name, g.thread),
        commandId: `c${posts.length}`,
        generation: "gen-1",
      }),
    retry: (slot: string, attempt: number, name: never, allowed: (x: typeof sim.state) => boolean) =>
      run({ type: "retry", slot, attempt, name, allowed: allowed(sim.state), why: refusal(sim.state, name, s.slots[slot]?.thread ?? null, true) }),
  } as unknown as CommandRunner;
  /** Answers the latest POST with `r`, by default 503 `busy`. */
  const reply = (r: Reply = BUSY) => {
    const last = posts.at(-1);
    if (last) run({ type: "reply", attempt: last.attempt, reply: r });
  };
  /** The `k`th POST's args. */
  const args = (k: number) => (JSON.parse(posts[k]!.body) as { args: Record<string, unknown> }).args;
  return { runner, ops: bindOps(runner), posts, reply, args, state: () => s, sync: () => run({ type: "context", ctx: context(sim.state) }) };
}

/** Thread T selected, its launch L1 reserved and running. */
export function running(): Sim {
  const sim = seeded();
  sim.server.status(T, "process", "running");
  sim.server.launchReserved(T, L1);
  sim.dispatch({ type: "select", thread: T });
  sim.quiesce();
  return sim;
}
