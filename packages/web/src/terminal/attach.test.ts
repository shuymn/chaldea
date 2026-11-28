// The attach client over a fake socket and emulator (docs/design/t2-terminal.md §2.2–§2.4,
// §6.0): `latch.gate` (T2-6), `attach.paste` (T2-8), `attach.replies` (T2-9),
// `attempt.lifecycle` (T2-12), the first resize per socket (T2-7), and the IME guard.

// @vitest-environment jsdom

import type { AttachServerMessage } from "@chaldea/contracts/generated/AttachServerMessage";
import type { Ghostty } from "ghostty-web";
import { afterEach, describe, expect, test, vi } from "vitest";

import { AttachController, type AttachSocket, closeReason, type CredentialView } from "./attach";
import { type Emulator, RESIZE_DEBOUNCE_MS, type Size } from "./ghostty";
import { Latches } from "./latch";

const THREAD = "00000000-0000-4000-8000-000000000001";
const LAUNCH = "00000000-0000-4000-8000-0000000000a1";

class FakeSocket implements AttachSocket {
  binaryType: BinaryType = "blob";
  readyState = 1;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: (string | Uint8Array)[] = [];
  closed = false;
  constructor(readonly url: string) {}
  send(data: string | Uint8Array<ArrayBuffer>): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  msg(m: AttachServerMessage | Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(m) } as MessageEvent);
  }
  bin(s: string): void {
    this.onmessage?.({ data: new TextEncoder().encode(s).buffer } as MessageEvent);
  }
  end(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
  /** The client frames: text frames parsed, binary frames as text. */
  frames(): unknown[] {
    return this.sent.map((d) => (typeof d === "string" ? JSON.parse(d) : { binary: new TextDecoder().decode(d) }));
  }
  inputs(): unknown[] {
    return this.frames().filter((f) => (f as { type?: string }).type !== "resize");
  }
}

class FakeEmulator implements Emulator {
  readonly calls: string[] = [];
  readonly written: string[] = [];
  proposal: Size | undefined = { cols: 100, rows: 30 };
  data: ((s: string) => void) | null = null;
  resizeListener: (() => void) | null = null;
  /** Runs inside `write`, as ghostty-web answers queries synchronously. */
  duringWrite: ((s: string) => void) | null = null;
  disposed = false;
  write(d: string | Uint8Array): void {
    const s = typeof d === "string" ? d : new TextDecoder().decode(d);
    this.written.push(s);
    this.duringWrite?.(s);
  }
  reset(): void {
    this.calls.push("reset");
  }
  resize(cols: number, rows: number): void {
    this.calls.push(`resize ${cols}x${rows}`);
  }
  proposeSize(): Size | undefined {
    return this.proposal;
  }
  onData(l: (s: string) => void): void {
    this.data = l;
  }
  onContainerResize(l: () => void): void {
    this.resizeListener = l;
  }
  focus(): void {
    this.calls.push("focus");
  }
  recordReplay(): void {}
  compositionResets = 0;
  resetComposition(): void {
    this.compositionResets += 1;
  }
  dispose(): void {
    this.disposed = true;
  }
  /** The human typing (or an IME commit). */
  type(s: string): void {
    this.data?.(s);
  }
}

const MODES = { bracketed_paste: true, alt_screen: false, show_cursor: true, app_cursor: false, app_keypad: false, kitty_flags: 0 };

const ATTACHED = (over: Partial<Extract<AttachServerMessage, { type: "attached" }>> = {}): AttachServerMessage => ({
  type: "attached",
  thread_id: THREAD,
  launch_id: LAUNCH,
  cols: 80,
  rows: 24,
  cursor: { row: 1, col: 2, visible: true },
  modes: MODES,
  grid: [["a", "b"]],
  ...over,
});

interface Ticket {
  purpose: string;
  signal: AbortSignal;
  answer: (r: Response) => void;
}

function setup(opts: { load?: () => Promise<Ghostty> } = {}) {
  const tickets: Ticket[] = [];
  const sockets: FakeSocket[] = [];
  const emulators: FakeEmulator[] = [];
  let generation: string | null = "g1";
  const listeners = new Set<() => void>();
  const unauthorized: string[] = [];
  const credential: CredentialView = {
    generation: () => generation,
    token: (g) => (g === generation ? "tok" : null),
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    unauthorized: (g) => unauthorized.push(g),
  };
  const latches = new Latches();
  let pastes = 0;
  const deps = {
    fetch: (_path: string, init: RequestInit) =>
      new Promise<Response>((answer, fail) => {
        init.signal?.addEventListener("abort", () => fail(new DOMException("aborted", "AbortError")));
        tickets.push({ purpose: JSON.parse(String(init.body)).purpose, signal: init.signal!, answer });
      }),
    openSocket: (url: string) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    socketUrl: (p: string) => `ws://h${p}`,
    credential,
    latches,
    loadGhostty: opts.load ?? (() => Promise.resolve({} as Ghostty)),
    createEmulator: () => {
      const e = new FakeEmulator();
      emulators.push(e);
      return e;
    },
    pasteId: () => `p${++pastes}`,
  };
  const wrapper = document.createElement("div");
  document.body.append(wrapper);
  const ctl = new AttachController(THREAD, deps);
  const exits: number[] = [];
  /** The open gesture: scoped to the generation in use now, unless told otherwise. */
  const start = (scope: string | null | undefined = generation) =>
    ctl.start(wrapper, { generation: scope, exit: () => exits.push(1), hint: "hint" });
  const flush = () => new Promise((ok) => setTimeout(ok, 0));
  const grant = async (i = tickets.length - 1) => {
    tickets[i]!.answer(new Response(JSON.stringify({ ticket: `tk${i}`, expires_in: 30 }), { status: 200 }));
    await flush();
  };
  /** Start, load, ticket, socket, `attached`: the attempt is live. */
  const live = async (attached = ATTACHED()) => {
    start();
    await flush();
    await grant();
    sockets.at(-1)!.msg(attached);
    return sockets.at(-1)!;
  };
  /** A paste on ghostty-web's textarea, or (`div`) on its mount, where its input handler listens. */
  const paste = (text: string, on: "textarea" | "div" = "textarea") => {
    const e = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(e, "clipboardData", { value: { getData: () => text } });
    const target = document.createElement(on);
    wrapper.append(target);
    const reached = vi.fn();
    target.addEventListener("paste", reached);
    target.dispatchEvent(e);
    target.remove();
    return { prevented: e.defaultPrevented, reachedTarget: reached.mock.calls.length > 0 };
  };
  const setGeneration = (g: string | null) => {
    generation = g;
    for (const l of listeners) l();
  };
  const listenerCount = () => listeners.size;
  return { ctl, deps, tickets, sockets, emulators, latches, wrapper, flush, grant, live, paste, setGeneration, unauthorized, start, exits, listenerCount };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("attach.initial", () => {
  test("attached resizes, resets, replays, then sends one resize: the proposal", async () => {
    const t = setup();
    const ws = await t.live();
    const em = t.emulators[0]!;
    expect(t.tickets[0]!.purpose).toBe(`attach:${THREAD}`);
    expect(ws.url).toBe(`ws://h/api/attach/${THREAD}?ticket=tk0`);
    expect(ws.binaryType).toBe("arraybuffer");
    expect(em.calls.slice(0, 2)).toEqual(["resize 80x24", "reset"]);
    expect(em.written[0]).toBe("\x1b[1;1Hab\x1b[2;3H\x1b[?2004h");
    expect(ws.frames()).toEqual([{ type: "resize", cols: 100, rows: 30 }]);
    expect(t.ctl.getState()).toMatchObject({ phase: "live", launch: LAUNCH, operate: false, degraded: false });
  });

  test("with no proposal (a zero-size element) the first resize is attached's size", async () => {
    const t = setup();
    t.start();
    await t.flush();
    t.emulators[0]!.proposal = undefined;
    await t.grant();
    t.sockets[0]!.msg(ATTACHED());
    expect(t.sockets[0]!.frames()).toEqual([{ type: "resize", cols: 80, rows: 24 }]);
  });

  test("later resizes are debounced and deduplicated per socket; a Redraw at the same size still sends one", async () => {
    const t = setup();
    const ws = await t.live();
    const em = t.emulators[0]!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    em.resizeListener!();
    await vi.advanceTimersByTimeAsync(RESIZE_DEBOUNCE_MS);
    expect(ws.frames()).toHaveLength(1);
    em.proposal = { cols: 90, rows: 30 };
    em.resizeListener!();
    await vi.advanceTimersByTimeAsync(RESIZE_DEBOUNCE_MS - 1);
    expect(ws.frames()).toHaveLength(1);
    em.resizeListener!();
    await vi.advanceTimersByTimeAsync(RESIZE_DEBOUNCE_MS);
    expect(ws.frames()).toEqual([
      { type: "resize", cols: 100, rows: 30 },
      { type: "resize", cols: 90, rows: 30 },
    ]);
    // A resize pending at a Redraw is the old socket's: it never acts on the new one.
    em.proposal = { cols: 70, rows: 30 };
    em.resizeListener!();
    t.ctl.redraw();
    t.tickets[1]!.answer(new Response(JSON.stringify({ ticket: "tk1", expires_in: 30 }), { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);
    em.proposal = { cols: 90, rows: 30 };
    t.sockets[1]!.msg(ATTACHED());
    // Changed after the new socket's first resize, before the old timer's deadline: were that
    // timer still live, it would send this size on the new socket.
    em.proposal = { cols: 60, rows: 30 };
    await vi.advanceTimersByTimeAsync(RESIZE_DEBOUNCE_MS * 2);
    expect(t.sockets[1]!.frames()).toEqual([{ type: "resize", cols: 90, rows: 30 }]);
    expect(ws.frames()).toHaveLength(2);
    // One emulator per open view (D8), reset per socket.
    expect(t.emulators).toHaveLength(1);
    expect(em.calls.filter((c) => c === "reset")).toHaveLength(2);
  });

  test("size frames resize the emulator, ok false included, which degrades the view; grid null too", async () => {
    const t = setup();
    const ws = await t.live();
    ws.msg({ type: "size", cols: 70, rows: 20, ok: false });
    expect(t.emulators[0]!.calls.at(-1)).toBe("resize 70x20");
    expect(t.ctl.getState()).toMatchObject({ degraded: true, operate: false });
    const u = setup();
    await u.live(ATTACHED({ grid: null }));
    expect(u.ctl.getState().degraded).toBe(true);
    expect(u.emulators[0]!.written[0]).toBe("\x1b[2;3H\x1b[?2004h");
  });

  test("binary output is written after the snapshot", async () => {
    const t = setup();
    const ws = await t.live();
    ws.bin("hello");
    expect(t.emulators[0]!.written.at(-1)).toBe("hello");
  });
});

describe("latch.gate", () => {
  test("while Operate is off, no input origin sends a write; only resize frames go", async () => {
    const t = setup();
    const ws = await t.live();
    t.emulators[0]!.type("x");
    t.emulators[0]!.type("日本語");
    expect(t.paste("pasted").prevented).toBe(true);
    expect(ws.inputs()).toEqual([]);
    expect(t.latches.state(THREAD, LAUNCH)).toEqual({ kind: "open" });
    t.ctl.setOperate(true);
    t.emulators[0]!.type("x");
    expect(ws.inputs()).toEqual([{ binary: "x" }]);
    expect(t.emulators[0]!.calls.at(-1)).toBe("focus");
  });

  test("Operate cannot turn on before attached, and turns off when the attempt ends", async () => {
    const t = setup();
    t.start();
    await t.flush();
    t.ctl.setOperate(true);
    expect(t.ctl.getState().operate).toBe(false);
    await t.grant();
    t.sockets[0]!.msg(ATTACHED());
    t.ctl.setOperate(true);
    expect(t.ctl.getState().operate).toBe(true);
    t.sockets[0]!.end(4003);
    expect(t.ctl.getState()).toMatchObject({ phase: "ended", operate: false, reason: "another view took over" });
    t.ctl.setOperate(true);
    t.emulators[0]!.type("x");
    expect(t.ctl.getState().operate).toBe(false);
    expect(t.sockets[0]!.inputs()).toEqual([]);
  });

  test("a new socket starts with Operate off", async () => {
    const t = setup();
    await t.live();
    t.ctl.setOperate(true);
    t.ctl.redraw();
    expect(t.ctl.getState().operate).toBe(false);
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    expect(t.ctl.getState().operate).toBe(false);
  });

  test("a write is refused once the credential generation is no longer the attempt's", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.setGeneration("g2");
    t.emulators[0]!.type("x");
    expect(ws.inputs()).toEqual([]);
  });
});

describe("attach.paste", () => {
  test("a paste is one paste frame whatever 2004 says, and ghostty-web never sees it", async () => {
    for (const bracketed of [true, false]) {
      const t = setup();
      const ws = await t.live(ATTACHED({ modes: { ...MODES, bracketed_paste: bracketed } }));
      t.ctl.setOperate(true);
      const r = t.paste("two\nlines");
      expect(r).toEqual({ prevented: true, reachedTarget: false });
      expect(ws.inputs()).toEqual([{ type: "paste", paste_id: "p1", text: "two\nlines" }]);
      expect(t.ctl.getState().latch).toEqual({ kind: "busy", req: { cause: "paste", id: "p1" } });
      ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 9, reason: null });
      expect(t.ctl.getState().latch).toEqual({ kind: "open" });
    }
  });

  test("paste outcomes: zero-byte ones reopen and show their reason; incomplete and pending hold", async () => {
    const cases = [
      { outcome: "rejected", reason: "bracketed_paste_off", bytes: 0, latch: "open", notice: "Paste rejected: bracketed_paste_off." },
      { outcome: "not_written", reason: "busy", bytes: 0, latch: "open", notice: "Paste not written: busy." },
      { outcome: "incomplete", reason: "incomplete", bytes: 4, latch: "held", notice: "Paste incomplete: 4 bytes written." },
      { outcome: "pending", reason: null, bytes: null, latch: "held", notice: "Paste outcome unknown: it may still be written." },
    ] as const;
    for (const c of cases) {
      const t = setup();
      const ws = await t.live();
      t.ctl.setOperate(true);
      t.paste("x");
      ws.msg({ type: "paste_result", paste_id: "p1", outcome: c.outcome, bytes_written: c.bytes, reason: c.reason });
      expect(t.ctl.getState().latch.kind, c.outcome).toBe(c.latch);
      expect(t.ctl.getState().notice).toBe(c.notice);
    }
  });

  test("paste_then_enter: Enter during a paste is refused and holds; written keeps it held until Continue", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.paste("hello ");
    t.emulators[0]!.type("\r");
    expect(t.ctl.getState().latch).toMatchObject({ kind: "held", replied: false });
    // An early Continue does nothing.
    t.ctl.continueWrites();
    expect(t.ctl.getState()).toMatchObject({ canContinue: false, latch: { kind: "held" } });
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 6, reason: null });
    expect(t.ctl.getState()).toMatchObject({ canContinue: true, latch: { kind: "held", replied: true } });
    t.emulators[0]!.type("\r");
    expect(ws.inputs()).toEqual([{ type: "paste", paste_id: "p1", text: "hello " }]);
    t.ctl.continueWrites();
    // Continue writes nothing; a fresh Enter is admitted.
    expect(ws.inputs()).toHaveLength(1);
    expect(t.ctl.getState().latch).toEqual({ kind: "open" });
    t.emulators[0]!.type("\r");
    expect(ws.inputs()).toEqual([{ type: "paste", paste_id: "p1", text: "hello " }, { binary: "\r" }]);
  });

  test("split_typing: keys typed before and after written are all refused until Continue", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.paste("hello ");
    for (const k of "wo") t.emulators[0]!.type(k);
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 6, reason: null });
    for (const k of "rld\r") t.emulators[0]!.type(k);
    expect(ws.inputs()).toEqual([{ type: "paste", paste_id: "p1", text: "hello " }]);
  });

  test("a late paste_result for an earlier paste changes nothing for a newer one", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.paste("a");
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 1, reason: null });
    t.paste("b");
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 1, reason: null });
    expect(t.ctl.getState().latch).toEqual({ kind: "busy", req: { cause: "paste", id: "p2" } });
  });

  test("an empty clipboard sends nothing", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.paste("");
    expect(ws.inputs()).toEqual([]);
  });
});

describe("attach.replies", () => {
  test("data the emulator emits while writing (DSR, DA replies) sends no frame", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    const em = t.emulators[0]!;
    em.duringWrite = (s) => {
      if (s.includes("\x1b[6n")) em.type("\x1b[1;1R");
      if (s.includes("\x1b[c")) em.type("\x1b[?62c");
    };
    ws.bin("\x1b[6n\x1b[cDSR-DONE");
    expect(ws.inputs()).toEqual([]);
    // Typed input outside a write still goes.
    em.type("y");
    expect(ws.inputs()).toEqual([{ binary: "y" }]);
  });

  test("the replayed snapshot's replies are dropped too", async () => {
    const t = setup();
    t.start();
    await t.flush();
    const em = t.emulators[0]!;
    em.duringWrite = () => em.type("\x1b[1;1R");
    await t.grant();
    t.sockets[0]!.msg(ATTACHED());
    expect(t.sockets[0]!.inputs()).toEqual([]);
  });
});

describe("attempt.lifecycle", () => {
  test("late_ticket: a ticket answered after the view closed opens nothing", async () => {
    const t = setup();
    t.start();
    await t.flush();
    t.ctl.dispose();
    expect(t.tickets[0]!.signal.aborted).toBe(true);
    expect(t.sockets).toHaveLength(0);
    expect(t.emulators[0]!.disposed).toBe(true);
  });

  test("a ticket answered after a Redraw opens only the new attempt's socket", async () => {
    const t = setup();
    t.start();
    await t.flush();
    t.ctl.redraw();
    expect(t.tickets).toHaveLength(2);
    expect(t.tickets[0]!.signal.aborted).toBe(true);
    await t.grant(1);
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.url).toContain("ticket=tk1");
  });

  test("redraw_new_id: an old socket's close or frame after a Redraw changes nothing", async () => {
    const t = setup();
    const old = await t.live();
    const first = t.ctl.getState().attempt;
    const onclose = old.onclose;
    const onmessage = old.onmessage;
    t.ctl.redraw();
    expect(old.closed).toBe(true);
    const second = t.ctl.getState().attempt;
    expect(second).toBeGreaterThan(first);
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    onclose?.({ code: 4003 } as CloseEvent);
    onmessage?.({ data: JSON.stringify({ type: "ended", launch_id: LAUNCH, reason: "eof" }) } as MessageEvent);
    expect(t.ctl.getState()).toMatchObject({ attempt: second, phase: "live", reason: null });
  });

  test("attempt ids are never reused, across views", async () => {
    const a = setup();
    await a.live();
    const b = setup();
    await b.live();
    expect(b.ctl.getState().attempt).toBeGreaterThan(a.ctl.getState().attempt);
  });

  test("credential_change: a new generation or none ends the attempt", async () => {
    for (const next of ["g2", null]) {
      const t = setup();
      const ws = await t.live();
      t.setGeneration(next);
      expect(ws.closed).toBe(true);
      expect(t.ctl.getState()).toMatchObject({ phase: "ended", reason: "the pairing changed", operate: false });
    }
  });

  test("a credential change while the ticket is out aborts it", async () => {
    const t = setup();
    t.start();
    await t.flush();
    t.setGeneration("g2");
    expect(t.tickets[0]!.signal.aborted).toBe(true);
    expect(t.ctl.getState().phase).toBe("ended");
  });

  test("ticket 401 and close 1008 run the compare-and-delete with the attempt's generation, no retry", async () => {
    const t = setup();
    t.start();
    await t.flush();
    t.tickets[0]!.answer(new Response("{}", { status: 401 }));
    await t.flush();
    expect(t.unauthorized).toEqual(["g1"]);
    expect(t.tickets).toHaveLength(1);
    expect(t.ctl.getState()).toMatchObject({ phase: "ended", reason: "the pairing was refused" });

    const u = setup();
    const ws = await u.live();
    ws.end(1008);
    expect(u.unauthorized).toEqual(["g1"]);
    expect(u.tickets).toHaveLength(1);
  });

  test("ticket 403 needs the owner pairing; transport is connection lost", async () => {
    const t = setup();
    t.start();
    await t.flush();
    t.tickets[0]!.answer(new Response("{}", { status: 403 }));
    await t.flush();
    expect(t.ctl.getState().reason).toBe("needs the owner pairing");
    expect(t.sockets).toHaveLength(0);
  });

  test("the opening deadline ends a socket that never sends attached", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const t = setup();
    t.start();
    await vi.advanceTimersByTimeAsync(0);
    t.tickets[0]!.answer(new Response(JSON.stringify({ ticket: "tk", expires_in: 30 }), { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sockets[0]!.closed).toBe(true);
    expect(t.ctl.getState()).toMatchObject({ phase: "ended", reason: "connection lost" });
  });

  test("an invalid frame, a frame before attached, or a second attached is a protocol error", async () => {
    for (const bad of [{ type: "nope" }, "binary", "twice"] as const) {
      const t = setup();
      t.start();
      await t.flush();
      await t.grant();
      const ws = t.sockets[0]!;
      if (bad === "binary") ws.bin("x");
      else if (bad === "twice") {
        ws.msg(ATTACHED());
        ws.msg(ATTACHED());
      } else ws.msg(bad);
      expect(t.ctl.getState().reason, JSON.stringify(bad)).toBe("protocol error");
      expect(ws.closed).toBe(true);
    }
  });

  test("close codes are explained and leave the last screen", async () => {
    expect([4000, 4001, 4002, 4003, 4004, 1001, 1006, 1003, 1007, 1009].map(closeReason)).toEqual([
      "no live launch",
      "launch ended",
      "fell behind",
      "another view took over",
      "daemon busy",
      "daemon shutting down",
      "connection lost",
      "protocol error",
      "protocol error",
      "protocol error",
    ]);
    const t = setup();
    const ws = await t.live();
    ws.msg({ type: "ended", launch_id: LAUNCH, reason: "eof" });
    expect(ws.closed).toBe(true);
    expect(t.ctl.getState()).toMatchObject({ phase: "ended", reason: "launch ended" });
    expect(t.emulators[0]!.disposed).toBe(false);
  });

  test("a load failure asks for no ticket and offers Reload", async () => {
    const t = setup({ load: () => Promise.reject(new Error("wasm")) });
    t.start();
    await t.flush();
    expect(t.tickets).toHaveLength(0);
    expect(t.ctl.getState().phase).toBe("load_failed");
    t.ctl.redraw();
    expect(t.tickets).toHaveLength(0);
  });

  test("an emulator that fails to start asks for no ticket", async () => {
    const t = setup();
    t.deps.createEmulator = () => {
      throw new Error("no canvas");
    };
    t.start();
    await t.flush();
    expect(t.ctl.getState().phase).toBe("load_failed");
    expect(t.tickets).toHaveLength(0);
  });

  test("a socket that cannot be created, or a ticket lost in transport, ends the attempt", async () => {
    const t = setup();
    t.deps.openSocket = () => {
      throw new Error("blocked");
    };
    t.start();
    await t.flush();
    await t.grant();
    expect(t.ctl.getState()).toMatchObject({ phase: "ended", reason: "connection lost" });
    const u = setup();
    u.start();
    await u.flush();
    u.tickets[0]!.answer(Promise.reject(new TypeError("down")) as never);
    await u.flush();
    expect(u.ctl.getState()).toMatchObject({ phase: "ended", reason: "connection lost" });
    expect(u.sockets).toHaveLength(0);
  });

  test("a load that finishes after the view closed creates no emulator", async () => {
    let resolve: (g: Ghostty) => void = () => {};
    const t = setup({ load: () => new Promise((ok) => (resolve = ok)) });
    t.start();
    t.ctl.dispose();
    resolve({} as Ghostty);
    await t.flush();
    expect(t.emulators).toHaveLength(0);
    expect(t.tickets).toHaveLength(0);
  });

  test("dispose closes the socket and the emulator and stops listening", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.dispose();
    expect(ws.closed).toBe(true);
    expect(t.emulators[0]!.disposed).toBe(true);
    expect(t.paste("x")).toEqual({ prevented: false, reachedTarget: true });
  });

  test("lost_reply_redraw: a Redraw with a paste outstanding starts the new attempt held", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.paste("x");
    t.ctl.redraw();
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    t.ctl.setOperate(true);
    t.emulators[0]!.type("y");
    expect(t.sockets[1]!.inputs()).toEqual([]);
    expect(t.ctl.getState()).toMatchObject({ latch: { kind: "held", why: "interrupted" }, canContinue: true });
    t.ctl.continueWrites();
    t.emulators[0]!.type("y");
    expect(t.sockets[1]!.inputs()).toEqual([{ binary: "y" }]);
    expect(ws.inputs()).toEqual([{ type: "paste", paste_id: "p1", text: "x" }]);
  });

  test("Continue needs a live screen of the launch: not while disconnected", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.paste("x");
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "pending", bytes_written: null, reason: null });
    expect(t.ctl.getState().canContinue).toBe(true);
    ws.end(1006);
    expect(t.ctl.getState()).toMatchObject({ phase: "ended", canContinue: false, latch: { kind: "held" } });
    t.ctl.continueWrites();
    expect(t.latches.state(THREAD, LAUNCH).kind).toBe("held");
  });
});

describe("the IME guard", () => {
  const enter = (over: Partial<KeyboardEventInit> & { keyCode?: number; timeStamp?: number } = {}) => {
    const e = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", ...over });
    if (over.keyCode !== undefined) Object.defineProperty(e, "keyCode", { value: over.keyCode });
    if (over.timeStamp !== undefined) Object.defineProperty(e, "timeStamp", { value: over.timeStamp });
    return e;
  };

  async function guard() {
    let swallow: (e: KeyboardEvent) => boolean = () => false;
    const t = setup();
    t.deps.createEmulator = ((_w: HTMLElement, _g: Ghostty, s: (e: KeyboardEvent) => boolean) => {
      swallow = s;
      const e = new FakeEmulator();
      t.emulators.push(e);
      return e;
    }) as never;
    t.start();
    await t.flush();
    return { t, swallow: (e: KeyboardEvent) => swallow(e) };
  }

  test("each signal alone gives the Enter to the IME; a plain Enter goes", async () => {
    const { t, swallow } = await guard();
    expect(swallow(enter({ isComposing: true }))).toBe(true);
    expect(swallow(enter({ keyCode: 229 }))).toBe(true);
    t.wrapper.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(swallow(enter({ keyCode: 13 }))).toBe(true);
    const end = new CompositionEvent("compositionend");
    Object.defineProperty(end, "timeStamp", { value: 1000 });
    t.wrapper.dispatchEvent(end);
    // The post-compositionend window, which ghostty-web's own guard lacks.
    expect(swallow(enter({ keyCode: 13, timeStamp: 1030 }))).toBe(true);
    expect(swallow(enter({ keyCode: 13, timeStamp: 1100 }))).toBe(false);
    expect(swallow(new KeyboardEvent("keydown", { key: "a" }))).toBe(false);
  });

  test("focus and blur reset the composing state", async () => {
    const { t, swallow } = await guard();
    t.wrapper.dispatchEvent(new CompositionEvent("compositionstart"));
    t.wrapper.dispatchEvent(new FocusEvent("focusout"));
    expect(swallow(enter({ keyCode: 13 }))).toBe(false);
    const end = new CompositionEvent("compositionend");
    Object.defineProperty(end, "timeStamp", { value: 1000 });
    t.wrapper.dispatchEvent(end);
    t.wrapper.dispatchEvent(new FocusEvent("focusin"));
    expect(swallow(enter({ keyCode: 13, timeStamp: 1010 }))).toBe(false);
  });
});

/** A live, operating view whose emulator exposes the key hook ghostty-web would call. */
async function operatingWithKeys() {
  let swallow: (e: KeyboardEvent) => boolean = () => false;
  const t = setup();
  t.deps.createEmulator = ((_w: HTMLElement, _g: Ghostty, s: (e: KeyboardEvent) => boolean) => {
    swallow = s;
    const e = new FakeEmulator();
    t.emulators.push(e);
    return e;
  }) as never;
  const ws = await t.live();
  t.ctl.setOperate(true);
  const em = t.emulators[0]!;
  const target = document.createElement("div");
  t.wrapper.append(target);
  /** One keydown as the browser delivers it: through the wrapper, then ghostty-web's hook and encoding. */
  const keydown = (init: KeyboardEventInit & { code: string; bytes: string }) => {
    const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    let reached = false;
    target.addEventListener("keydown", () => (reached = true), { once: true });
    target.dispatchEvent(e);
    if (reached && !swallow(e)) em.type(init.bytes);
    return reached;
  };
  const keyup = (code: string) => target.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, code }));
  return { t, ws, em, keydown, keyup, target };
}

describe("review r1", () => {
  test("a failed resize while operating turns Operate off; nothing is written until it is on again", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    ws.msg({ type: "size", cols: 50, rows: 10, ok: false });
    expect(t.ctl.getState()).toMatchObject({ degraded: true, operate: false });
    expect(t.emulators[0]!.calls.at(-1)).toBe("resize 50x10");
    t.emulators[0]!.type("x");
    expect(ws.inputs()).toEqual([]);
    t.ctl.setOperate(true);
    t.emulators[0]!.type("y");
    expect(ws.inputs()).toEqual([{ binary: "y" }]);
  });

  test("an open gesture under an older generation starts nothing", async () => {
    const t = setup();
    t.setGeneration("g2");
    t.start("g1");
    await t.flush();
    expect(t.tickets).toHaveLength(0);
    expect(t.ctl.getState()).toMatchObject({ phase: "ended", reason: "the pairing changed" });
    // A Redraw is a fresh gesture, scoped to the generation in use then.
    t.ctl.redraw();
    await t.flush();
    expect(t.tickets).toHaveLength(1);
  });

  test("a generation change while the WASM loads retires the attempt: no ticket after the load", async () => {
    let resolve: (g: Ghostty) => void = () => {};
    const t = setup({ load: () => new Promise((ok) => (resolve = ok)) });
    t.start();
    t.setGeneration("g2");
    expect(t.ctl.getState()).toMatchObject({ phase: "ended", reason: "the pairing changed" });
    resolve({} as Ghostty);
    await t.flush();
    expect(t.tickets).toHaveLength(0);
  });

  test("socket loss settles a held, unreplied paste as uncertain: Continue after the Redraw", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.paste("x");
    t.emulators[0]!.type("\r");
    expect(t.ctl.getState().latch).toMatchObject({ kind: "held", why: "refused", replied: false });
    ws.end(1006);
    t.ctl.redraw();
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    expect(t.ctl.getState()).toMatchObject({
      latch: { kind: "held", why: "refused", req: { id: "p1" }, replied: true, uncertain: true },
      canContinue: true,
    });
  });

  test("a stale paste reply changes neither the newer paste nor the notice", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.paste("a");
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "rejected", bytes_written: 0, reason: "bracketed_paste_off" });
    expect(t.ctl.getState().notice).toBe("Paste rejected: bracketed_paste_off.");
    t.paste("b");
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 1, reason: null });
    expect(t.ctl.getState()).toMatchObject({
      notice: "Paste rejected: bracketed_paste_off.",
      latch: { kind: "busy", req: { id: "p2" } },
    });
  });

  test("a refused gesture's key repeats send nothing after Continue, until key-up or a fresh keydown", async () => {
    const { t, ws, keydown, keyup } = await operatingWithKeys();
    t.paste("x");
    keydown({ key: "Enter", code: "Enter", bytes: "\r" });
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 1, reason: null });
    t.ctl.continueWrites();
    expect(t.ctl.getState().latch).toEqual({ kind: "open" });
    keydown({ key: "Enter", code: "Enter", repeat: true, bytes: "\r" });
    keydown({ key: "Enter", code: "Enter", repeat: true, bytes: "\r" });
    expect(ws.inputs()).toHaveLength(1);
    keyup("Enter");
    keydown({ key: "Enter", code: "Enter", repeat: true, bytes: "\r" });
    expect(ws.inputs()).toHaveLength(2);
    // A fresh keydown of the refused key ends the suppression too.
    t.paste("y");
    keydown({ key: "a", code: "KeyA", bytes: "a" });
    ws.msg({ type: "paste_result", paste_id: "p2", outcome: "written", bytes_written: 1, reason: null });
    t.ctl.continueWrites();
    keydown({ key: "a", code: "KeyA", bytes: "a" });
    keydown({ key: "a", code: "KeyA", repeat: true, bytes: "a" });
    expect(ws.inputs().slice(3)).toEqual([{ binary: "a" }, { binary: "a" }]);
  });

  test("read-only, no key reaches the emulator (native Tab); the exact exit chord leaves while operating, outside a composition", async () => {
    const t = setup();
    const ws = await t.live();
    const target = document.createElement("div");
    t.wrapper.append(target);
    const reaches = (init: KeyboardEventInit) => {
      let reached = false;
      target.addEventListener("keydown", () => (reached = true), { once: true });
      const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(e);
      return { reached, prevented: e.defaultPrevented };
    };
    const chord = { key: "Enter", code: "Enter", ctrlKey: true, shiftKey: true };
    expect(reaches({ key: "Tab", code: "Tab" })).toEqual({ reached: false, prevented: false });
    // Read-only, the chord is the page's like any key.
    expect(reaches(chord)).toEqual({ reached: false, prevented: false });
    t.ctl.setOperate(true);
    expect(reaches({ key: "Tab", code: "Tab" })).toEqual({ reached: true, prevented: false });
    // Another modifier makes it another key.
    expect(reaches({ ...chord, altKey: true })).toEqual({ reached: true, prevented: false });
    expect(reaches({ ...chord, metaKey: true })).toEqual({ reached: true, prevented: false });
    // During a composition it stays the IME's: nothing happens here.
    t.wrapper.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(reaches(chord)).toEqual({ reached: true, prevented: false });
    t.wrapper.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
    expect(t.exits).toHaveLength(0);
    // Outside the composition window, the exact chord exits.
    await new Promise((ok) => setTimeout(ok, 60));
    expect(reaches(chord)).toEqual({ reached: false, prevented: true });
    expect(t.exits).toHaveLength(1);
    expect(ws.inputs()).toEqual([]);
  });

  test("focus boundaries reset ghostty-web's composing flag too", async () => {
    const t = setup();
    await t.live();
    t.wrapper.dispatchEvent(new FocusEvent("focusin"));
    t.wrapper.dispatchEvent(new FocusEvent("focusout"));
    expect(t.emulators[0]!.compositionResets).toBe(2);
  });

  test("a throw while starting the emulator releases everything acquired so far", async () => {
    const t = setup();
    let em: FakeEmulator | null = null;
    t.deps.createEmulator = (() => {
      em = new FakeEmulator();
      em.onContainerResize = () => {
        throw new Error("no ResizeObserver");
      };
      return em;
    }) as never;
    t.start();
    expect(t.listenerCount()).toBe(1);
    await t.flush();
    expect(t.ctl.getState().phase).toBe("load_failed");
    expect(em!.disposed).toBe(true);
    expect(t.listenerCount()).toBe(0);
    expect(t.paste("x")).toEqual({ prevented: false, reachedTarget: true });
    expect(t.tickets).toHaveLength(0);
  });

  test("a rejected load releases the wrapper listeners and the credential subscription", async () => {
    const t = setup({ load: () => Promise.reject(new Error("wasm")) });
    t.start();
    await t.flush();
    expect(t.listenerCount()).toBe(0);
    expect(t.paste("x")).toEqual({ prevented: false, reachedTarget: true });
  });

  test("a ticket that succeeds after its attempt ended opens nothing", async () => {
    const t = setup();
    // A fetch that ignores the abort and answers anyway.
    const late: ((r: Response) => void)[] = [];
    t.deps.fetch = () => new Promise<Response>((ok) => late.push(ok));
    t.start();
    await t.flush();
    t.ctl.redraw();
    late[0]!(new Response(JSON.stringify({ ticket: "old", expires_in: 30 }), { status: 200 }));
    await t.flush();
    expect(t.sockets).toHaveLength(0);
    t.ctl.dispose();
    late[1]!(new Response(JSON.stringify({ ticket: "new", expires_in: 30 }), { status: 200 }));
    await t.flush();
    expect(t.sockets).toHaveLength(0);
  });

  test("a paste on the mount (ghostty-web's input handler) is taken like one on its textarea", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    expect(t.paste("on the mount", "div")).toEqual({ prevented: true, reachedTarget: false });
    expect(ws.inputs()).toEqual([{ type: "paste", paste_id: "p1", text: "on the mount" }]);
  });

  test("output calls no state-facing callback", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    ws.bin("output");
    ws.msg({ type: "size", cols: 70, rows: 20, ok: true });
    t.paste("x");
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 1, reason: null });
    ws.msg({ type: "input_dropped", bytes: 3, reason: "busy" });
    expect(t.unauthorized).toEqual([]);
  });
});

describe("review r2", () => {
  test("two refused keys: each one's repeats stay refused until its own key-up", async () => {
    const { t, ws, keydown, keyup } = await operatingWithKeys();
    t.paste("x");
    keydown({ key: "Enter", code: "Enter", bytes: "\r" });
    keydown({ key: "a", code: "KeyA", bytes: "a" });
    ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 1, reason: null });
    t.ctl.continueWrites();
    keydown({ key: "Enter", code: "Enter", repeat: true, bytes: "\r" });
    keydown({ key: "a", code: "KeyA", repeat: true, bytes: "a" });
    expect(ws.inputs()).toHaveLength(1);
    keyup("KeyA");
    keydown({ key: "Enter", code: "Enter", repeat: true, bytes: "\r" });
    keydown({ key: "a", code: "KeyA", repeat: true, bytes: "a" });
    expect(ws.inputs().slice(1)).toEqual([{ binary: "a" }]);
    keyup("Enter");
    keydown({ key: "Enter", code: "Enter", repeat: true, bytes: "\r" });
    expect(ws.inputs().slice(1)).toEqual([{ binary: "a" }, { binary: "\r" }]);
  });

  test("a Redraw resets both composing flags, with no focus event", async () => {
    const { t, keydown, em } = await operatingWithKeys();
    t.wrapper.dispatchEvent(new CompositionEvent("compositionstart"));
    const resets = em.compositionResets;
    t.ctl.redraw();
    expect(em.compositionResets).toBe(resets + 1);
    await t.grant();
    const ws2 = t.sockets.at(-1)!;
    ws2.msg(ATTACHED());
    t.ctl.setOperate(true);
    keydown({ key: "Enter", code: "Enter", bytes: "\r" });
    expect(ws2.inputs()).toEqual([{ binary: "\r" }]);
  });

  test("a composition begun before a Redraw commits nothing on the new attempt; a fresh one commits once", async () => {
    const { t, em, target } = await operatingWithKeys();
    // ghostty-web's own commit path: a nonempty compositionend on its mount sends the text.
    target.addEventListener("compositionend", (e) => {
      if (e.data !== "") em.type(e.data);
    });
    target.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    t.ctl.redraw();
    await t.grant();
    const ws2 = t.sockets.at(-1)!;
    ws2.msg(ATTACHED());
    t.ctl.setOperate(true);
    target.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }));
    expect(ws2.inputs()).toEqual([]);
    target.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    target.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "変換" }));
    expect(ws2.inputs()).toEqual([{ binary: "変換" }]);
  });
});
