// @vitest-environment jsdom
// `keybar.raw_arrival` (docs/design/t2-terminal.md §2.5, C1 L-13): a raw choice ends when a
// new card opens on the attached launch, also when that card is requested and superseded in
// one daemon commit (a `PermissionRequest` taken in below the turn watermark), so the copy's
// open set reads the same before and after. The sync copy, the page's `cardPort`, and the
// attach controller are the real ones; only the socket, the emulator, and W2's command
// runner are fakes. Listeners run after every reducer step, as the page's `Runner` runs them.

import type { AttachServerMessage } from "@chaldea/contracts/generated/AttachServerMessage";
import type { Ghostty } from "ghostty-web";
import { afterEach, describe, expect, test } from "vitest";

import type { CommandRunner } from "../commands/runner";
import type { Action } from "../sync/effects";
import { threadId } from "../sync/model/server";
import { seeded } from "../sync/ops";
import type { Runner } from "../sync/runner";
import type { Sim } from "../sync/sim";
import { HOST, threadCopy, threadStream } from "../sync/state";
import { AttachController, type AttachSocket, CHOOSE_OPENED, CHOOSE_RESYNCED } from "../terminal/attach";
import type { Emulator } from "../terminal/ghostty";
import { CardMemory } from "../terminal/keys";
import { Latches } from "../terminal/latch";
import { cardPort } from "./cardPort";

const T = threadId(2);
const L1 = "0193cccc-0000-7000-8000-000000000001";
const A1 = "0193eeee-0000-7000-8000-000000000001";
const A2 = "0193eeee-0000-7000-8000-000000000002";

class FakeSocket implements AttachSocket {
  binaryType: BinaryType = "blob";
  readyState = 1;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: (string | Uint8Array)[] = [];
  send(data: string | Uint8Array<ArrayBuffer>): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  msg(m: AttachServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(m) } as MessageEvent);
  }
  /** The client frames other than resize. */
  inputs(): unknown[] {
    return this.sent
      .map((d) => (typeof d === "string" ? JSON.parse(d) : { binary: new TextDecoder().decode(d) }))
      .filter((f) => (f as { type?: string }).type !== "resize");
  }
}

const emulator = (): Emulator => ({
  write: () => {},
  reset: () => {},
  resize: () => {},
  proposeSize: () => ({ cols: 100, rows: 30 }),
  onData: () => {},
  onContainerResize: () => {},
  focus: () => {},
  appCursor: () => false,
  recordReplay: () => {},
  resetComposition: () => {},
  dispose: () => {},
});

afterEach(() => {
  document.body.replaceChildren();
});

/**
 * The seeded sim with `T` running on `L1`, its dispatch wrapped so listeners run after every
 * reducer step as the page's `Runner` runs them, and the responses it took recorded.
 */
function notifying() {
  const sim = seeded();
  const listeners = new Set<() => void>();
  const responses: Extract<Action, { type: "response" }>[] = [];
  const step = sim.dispatch.bind(sim);
  sim.dispatch = (a) => {
    const effects = step(a);
    if (a.type === "response") responses.push(a as Extract<Action, { type: "response" }>);
    for (const l of listeners) l();
    return effects;
  };
  sim.server.status(T, "process", "running");
  sim.server.launchReserved(T, L1);
  return { sim, listeners, responses };
}

/** A controller over the page's `cardPort` for `sim`, live and operating on `L1`. */
async function attachedView(sim: Sim, listeners: Set<() => void>) {
  const sync = {
    getState: () => sim.state,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  } as unknown as Runner;
  const commands = { getState: () => ({ slots: {} }), subscribe: () => () => {} } as unknown as CommandRunner;
  const port = cardPort(sync, commands, T);

  const sockets: FakeSocket[] = [];
  const ctl = new AttachController(T, {
    fetch: () => Promise.resolve(new Response(JSON.stringify({ ticket: "tk", expires_in: 30 }), { status: 200 })),
    openSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    socketUrl: (p) => `ws://h${p}`,
    credential: { generation: () => "g1", token: () => "tok", subscribe: () => () => {}, unauthorized: () => {} },
    latches: new Latches(),
    loadGhostty: () => Promise.resolve({} as Ghostty),
    createEmulator: emulator,
    pasteId: () => "p1",
    cards: { port, memory: new CardMemory() },
  });
  const wrapper = document.createElement("div");
  document.body.append(wrapper);
  ctl.start(wrapper, { generation: "g1", exit: () => {}, hint: "hint" });
  await new Promise((ok) => setTimeout(ok, 0));
  const ws = sockets.at(-1)!;
  ws.msg({
    type: "attached",
    thread_id: T,
    launch_id: L1,
    cols: 80,
    rows: 24,
    cursor: { row: 1, col: 1, visible: true },
    modes: { bracketed_paste: true, alt_screen: false, show_cursor: true, app_cursor: false, app_keypad: false, kitty_flags: 0 },
    grid: [],
  });
  ctl.setOperate(true);
  return { port, ctl, ws };
}

/** A live, operating view of `T` on `L1`, over the real sync copy, with `A1` open if `open`. */
async function viewing(open: boolean) {
  const { sim, listeners, responses } = notifying();
  sim.dispatch({ type: "select", thread: T });
  if (open) sim.server.approvalRequested(T, A1, "Bash");
  sim.quiesce();
  const { port, ctl, ws } = await attachedView(sim, listeners);
  expect(port.copy()).toMatchObject({ current: true, cards: open ? [{ approvalId: A1, launch: L1 }] : [] });
  const attempt = ctl.getState().attempt;

  /** Runs `write` on the server, then syncs: the one forward response of the thread it caused. */
  const synced = (write: () => void) => {
    const fetches = sim.log.length;
    responses.length = 0;
    write();
    sim.quiesce();
    const forward = new Set(
      sim.log
        .slice(fetches)
        .flatMap((e) => (e.type === "fetch" && e.req.stream === threadStream(T) && e.req.dir === "forward" ? [e.req.id] : [])),
    );
    const pages = responses.filter((r) => forward.has(r.id));
    expect(pages).toHaveLength(1);
    const result = pages[0]!.result;
    if (result.kind !== "ok") throw new Error("no answer");
    return result.body;
  };
  /** The attempt is the same live, operating one, and the copy current with its open cards. */
  const unchanged = () => {
    expect(port.copy()).toMatchObject({ current: true });
    expect(port.copy().cards.map((c) => c.approvalId)).toEqual(open ? [A1] : []);
    expect(ctl.getState()).toMatchObject({ attempt, phase: "live", launch: L1, operate: true });
  };

  /**
   * B is requested and superseded in one commit, and one forward replay response of the
   * thread carries the pair, in order.
   */
  const closedAtOpen = () => {
    const before = threadCopy(sim.state, T)!.cursor;
    const body = synced(() => {
      sim.server.approvalRequested(T, A2, "Edit");
      sim.server.approvalResolved(T, A2, "superseded");
    });
    expect(body.mode).toBe("replay");
    const events = body.mode === "replay" ? body.events : [];
    expect(events.map((e) => [e.seq, e.kind])).toEqual([
      [before + 1, "approval_requested"],
      [before + 2, "approval_resolved"],
    ]);
    expect(events[0]!.payload).toMatchObject({ approval_id: A2, launch_id: L1 });
    expect(events[1]!.payload).toMatchObject({ approval_id: A2, outcome: "superseded" });
    expect(threadCopy(sim.state, T)!.cursor).toBe(before + 2);
    unchanged();
  };
  return { sim, ctl, ws, synced, unchanged, closedAtOpen };
}

describe("keybar.raw_arrival", () => {
  test("a card requested and superseded in one commit ends a raw choice: the bar enters choose and Enter sends nothing", async () => {
    const { ctl, ws, closedAtOpen } = await viewing(true);
    expect(ctl.getState().bar.mode).toBe("choose");
    ctl.useRawKeys();
    expect(ctl.getState().bar.mode).toBe("unbound");
    closedAtOpen();
    expect(ctl.getState().bar.mode).toBe("choose");
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([]);
    // Positive control: raw keys chosen again, a fresh Enter writes.
    ctl.useRawKeys();
    expect(ctl.getState().bar.mode).toBe("unbound");
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([{ binary: "\r" }]);
    ctl.dispose();
  });

  test("with no card open, such a card stops a plain bar too: choose, and Enter sends nothing", async () => {
    const { ctl, ws, closedAtOpen } = await viewing(false);
    expect(ctl.getState().bar.mode).toBe("plain");
    closedAtOpen();
    expect(ctl.getState().bar.mode).toBe("choose");
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([]);
    // Positive control: raw keys chosen (plain, no card open), a fresh Enter writes.
    ctl.useRawKeys();
    expect(ctl.getState().bar.mode).toBe("plain");
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([{ binary: "\r" }]);
    ctl.dispose();
  });

  test("a snapshot replacing the copy stops a raw bar (an open card shows its own cause); raw keys once, then a fresh press writes", async () => {
    const { sim, ctl, ws, synced, unchanged } = await viewing(true);
    ctl.useRawKeys();
    expect(ctl.getState().bar.mode).toBe("unbound");
    const body = synced(() => {
      for (let k = 0; k < 7; k++) sim.server.message(T, 3);
    });
    expect(body.mode === "snapshot" && body.reason).toBe("too_many_events");
    unchanged();
    expect(ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_OPENED });
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([]);
    ctl.useRawKeys();
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([{ binary: "\r" }]);
    ctl.dispose();
  });

  test("with no card open, a snapshot announces the resync", async () => {
    const { sim, ctl, ws, synced, unchanged } = await viewing(false);
    const body = synced(() => {
      for (let k = 0; k < 7; k++) sim.server.message(T, 3);
    });
    expect(body.mode === "snapshot" && body.reason).toBe("too_many_events");
    unchanged();
    expect(ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_RESYNCED, cards: [] });
    ctl.useRawKeys();
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([{ binary: "\r" }]);
    ctl.dispose();
  });

  test("routine sync keeps plain and unbound: messages and a contiguous reconnect", async () => {
    for (const open of [false, true]) {
      const { sim, ctl, synced, unchanged } = await viewing(open);
      if (open) ctl.useRawKeys();
      const mode = open ? "unbound" : "plain";
      expect(ctl.getState().bar.mode).toBe(mode);
      expect(synced(() => sim.server.message(T, 3)).mode).toBe("replay");
      sim.restart();
      expect(synced(() => sim.server.message(T, 3)).mode).toBe("replay");
      unchanged();
      expect(ctl.getState().bar.mode).toBe(mode);
      ctl.dispose();
    }
  });

  test("unbound goes plain when the last card closes with no new request", async () => {
    const { sim, ctl, ws, synced } = await viewing(true);
    ctl.useRawKeys();
    expect(synced(() => sim.server.approvalResolved(T, A1, "ran")).mode).toBe("replay");
    expect(ctl.getState().bar).toMatchObject({ mode: "plain", cards: [] });
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([{ binary: "\r" }]);
    ctl.dispose();
  });

  /** B requested and superseded, then enough output that the next read is a snapshot. */
  const hidden = (sim: Sim) => {
    sim.server.approvalRequested(T, A2, "Edit");
    sim.server.approvalResolved(T, A2, "superseded");
    for (let k = 0; k < 7; k++) sim.server.message(T, 3);
  };

  test("the view opened before the thread has a copy: a first snapshot hiding a card stops the bar", async () => {
    const { sim, listeners, responses } = notifying();
    sim.dispatch({ type: "select", thread: T });
    expect(threadCopy(sim.state, T)).toBeNull();
    const { ctl, ws } = await attachedView(sim, listeners);
    expect(ctl.getState().bar.mode).toBe("plain");
    hidden(sim);
    sim.quiesce();
    const forward = responses.filter((r) => r.result.kind === "ok" && r.result.body.stream_id === threadStream(T));
    // The thread's first answer is a snapshot past the hidden card.
    const first = forward[0]?.result;
    expect(first?.kind === "ok" && first.body.mode === "snapshot" && first.body.reason).toBe("too_many_events");
    expect(threadCopy(sim.state, T)?.cards).toEqual([]);
    expect(ctl.getState().bar).toMatchObject({ mode: "choose", current: true, cause: CHOOSE_RESYNCED });
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([]);
    ctl.useRawKeys();
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([{ binary: "\r" }]);
    ctl.dispose();
  });

  test("the view opened after an epoch switch dropped the copy: the new epoch's first snapshot hiding a card stops the bar", async () => {
    const { sim, listeners } = notifying();
    sim.dispatch({ type: "select", thread: T });
    sim.quiesce();
    sim.restart();
    sim.server.swap([2]);
    sim.server.status(T, "process", "running");
    sim.server.launchReserved(T, L1);
    // The host reports the new epoch first: the thread's copy is dropped.
    for (let i = 0; i < 50 && sim.flight(HOST, "forward") === undefined; i++) {
      sim.connect();
      if (sim.flight(HOST, "forward") === undefined) sim.advance(1000);
    }
    const host = sim.flight(HOST, "forward");
    if (host === undefined) throw new Error("no host read");
    sim.serve(host);
    sim.deliverId(host);
    expect(sim.state.streams[threadStream(T)]?.copy).toBeNull();
    const { ctl, ws } = await attachedView(sim, listeners);
    expect(ctl.getState().bar.mode).toBe("plain");
    hidden(sim);
    sim.quiesce();
    expect(threadCopy(sim.state, T)?.cards).toEqual([]);
    expect(ctl.getState().bar).toMatchObject({ mode: "choose", current: true, cause: CHOOSE_RESYNCED });
    ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([]);
    ctl.dispose();
  });
});
