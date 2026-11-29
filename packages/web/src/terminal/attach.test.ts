// The attach client over a fake socket and emulator (docs/design/t2-terminal.md §2.2–§2.4,
// §6.0): `latch.gate` (T2-6), `attach.paste` (T2-8), `attach.replies` (T2-9),
// `attempt.lifecycle` (T2-12), the first resize per socket (T2-7), the IME guard, and the key
// bar (T2-11): `keybar.encode`, `keybar.card`, `keybar.arrival`.

// @vitest-environment jsdom

import type { AttachServerMessage } from "@chaldea/contracts/generated/AttachServerMessage";
import type { KeyToken } from "@chaldea/contracts/generated/KeyToken";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Ghostty } from "ghostty-web";
import { createElement } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  AttachController,
  type AttachSocket,
  CHOOSE_ENDED,
  CHOOSE_OPENED,
  CHOOSE_REATTACHED,
  CHOOSE_RESYNCED,
  closeReason,
  type CredentialView,
  RESIZE_DEBOUNCE_MS,
} from "./attach";
import type { Emulator, Size } from "./ghostty";
import {
  ActivationGuard,
  type Card,
  type CardCommand,
  type CardCopy,
  CardMemory,
  type CardPort,
  keyBytes,
  MAX_STAGED,
} from "./keys";
import { KeyBar } from "./KeyBar";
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
  /** DECCKM as the emulator holds it. */
  decckm = false;
  appCursor(): boolean {
    return this.decckm;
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

/** The page's side of card mode, by hand: W2's slot per command id and the copy's cards. */
class FakePort implements CardPort {
  state: CardCopy = { current: true, cards: [], requested: 0, replaced: 0 };
  readonly cmds = new Map<string, CardCommand>();
  readonly sent: { id: string; launch: string; keys: readonly KeyToken[]; approval: string }[] = [];
  readonly retried: string[] = [];
  readonly forgotten: string[] = [];
  /** W2 refuses the next gesture (a busy slot): no command is made. */
  refuse = false;
  private ids = 0;
  private readonly listeners = new Set<() => void>();
  copy = () => this.state;
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  listenerCount = () => this.listeners.size;
  newId = () => `c${++this.ids}`;
  /** W2's per-thread `key` slot: the last command it accepted. */
  private slotted: { id: string; launch: string; approval: string } | null = null;
  slot = () => {
    const s = this.slotted;
    const c = s === null ? undefined : this.cmds.get(s.id);
    return s === null || c === undefined ? null : { ...c, ...s, phase: this.phases.get(s.id) ?? "sent" };
  };
  /** W2's phase of each command (`sent` unless set). */
  private readonly phases = new Map<string, string>();
  setPhase(id: string, phase: string): void {
    this.phases.set(id, phase);
    this.emit();
  }
  send = (id: string, launch: string, keys: readonly KeyToken[], approval: string) => {
    this.sent.push({ id, launch, keys, approval });
    if (this.refuse) return;
    this.slotted = { id, launch, approval };
    this.cmds.set(id, { outcome: "inflight", retryable: false, unknown: false, text: "Card key: sending…" });
    this.emit();
  };
  outcome = (id: string) => this.cmds.get(id)?.outcome ?? null;
  retry = (id: string) => {
    this.retried.push(id);
    this.cmds.set(id, { outcome: "inflight", retryable: false, unknown: false, text: "Card key: sending…" });
    this.emit();
  };
  forget = (id: string) => {
    this.forgotten.push(id);
  };
  reply(id: string, c: Partial<CardCommand> & Pick<CardCommand, "outcome">): void {
    this.cmds.set(id, { retryable: false, unknown: false, text: `Card key: ${c.outcome}`, ...c });
    this.emit();
  }
  setCards(cards: Card[], current = true): void {
    this.state = { ...this.state, current, cards };
    this.emit();
  }
  /** Advances the thread's arrival marks (§2.5), as the sync copy does. */
  mark(field: "requested" | "replaced"): void {
    this.state = { ...this.state, [field]: this.state[field] + 1 };
    this.emit();
  }
  private emit(): void {
    for (const l of this.listeners) l();
  }
}

function setup(opts: { load?: () => Promise<Ghostty>; port?: FakePort; memory?: CardMemory; latches?: Latches } = {}) {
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
  const latches = opts.latches ?? new Latches();
  const port = opts.port ?? new FakePort();
  const memory = opts.memory ?? new CardMemory();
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
    cards: { port, memory },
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
  return { ctl, deps, tickets, sockets, emulators, latches, wrapper, flush, grant, live, paste, setGeneration, unauthorized, start, exits, listenerCount, port, memory };
}

afterEach(() => {
  cleanup();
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

  test("a paste on the mount (ghostty-web's input handler) is taken like one on its textarea", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    expect(t.paste("on the mount", "div")).toEqual({ prevented: true, reachedTarget: false });
    expect(ws.inputs()).toEqual([{ type: "paste", paste_id: "p1", text: "on the mount" }]);
  });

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

  test("focus boundaries reset ghostty-web's composing flag too", async () => {
    const t = setup();
    await t.live();
    t.wrapper.dispatchEvent(new FocusEvent("focusin"));
    t.wrapper.dispatchEvent(new FocusEvent("focusout"));
    expect(t.emulators[0]!.compositionResets).toBe(2);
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

// ---- the key bar (docs/design/t2-terminal.md §2.5, §6.0 "Card mode", T2-11) ---------------

const TOKENS: [KeyToken, string, string][] = [
  ["enter", "\r", "\r"],
  ["escape", "\x1b", "\x1b"],
  ["tab", "\t", "\t"],
  ["backspace", "\x7f", "\x7f"],
  ["ctrl_c", "\x03", "\x03"],
  ["up", "\x1b[A", "\x1bOA"],
  ["down", "\x1b[B", "\x1bOB"],
  ["right", "\x1b[C", "\x1bOC"],
  ["left", "\x1b[D", "\x1bOD"],
  [{ char: "1" }, "1", "1"],
];

const CARD = (n = 1, launch = LAUNCH): Card => ({
  approvalId: `a${n}`,
  launch,
  toolName: "Bash",
  preview: `{"command":"echo ${n}"}`,
});

/** A live, operating view whose thread has `cards` open, the first of them picked. */
async function carded(cards: Card[] = [CARD()], o: Parameters<typeof setup>[0] = {}) {
  const t = setup(o);
  t.port.setCards(cards);
  const ws = await t.live();
  t.ctl.setOperate(true);
  const first = cards.find((c) => c.launch === LAUNCH);
  if (first !== undefined) t.ctl.pickCard(first.approvalId);
  return { ...t, ws };
}

describe("keybar.encode", () => {
  test("each token's bytes, arrows by DECCKM", () => {
    for (const [t, normal, app] of TOKENS) {
      expect(keyBytes(t, false), JSON.stringify(t)).toBe(normal);
      expect(keyBytes(t, true), JSON.stringify(t)).toBe(app);
    }
  });

  test("plain mode writes each token's bytes over attach, arrows by the emulator's DECCKM", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    const em = t.emulators[0]!;
    for (const decckm of [false, true]) {
      em.decckm = decckm;
      for (const [tok] of TOKENS) t.ctl.barKey(tok, 0);
    }
    expect(ws.inputs()).toEqual(
      [...TOKENS.map(([, n]) => n), ...TOKENS.map(([, , a]) => a)].map((b) => ({ binary: b })),
    );
    expect(t.port.sent).toEqual([]);
    expect(t.ctl.getState().bar.mode).toBe("plain");
  });

  test("while Operate is off, or the attempt ended, the bar writes nothing", async () => {
    const t = setup();
    const ws = await t.live();
    for (const [tok] of TOKENS) t.ctl.barKey(tok, 0);
    expect(t.ctl.getState().bar.enabled).toBe(false);
    t.ctl.setOperate(true);
    t.ctl.hide();
    for (const [tok] of TOKENS) t.ctl.barKey(tok, 0);
    expect(ws.inputs()).toEqual([]);
  });

  test("the bar's Enter is the IME's during a composition and within its window; other keys are not", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.wrapper.dispatchEvent(new CompositionEvent("compositionstart"));
    t.ctl.barKey("enter", 10);
    t.ctl.barKey("tab", 10);
    const ce = new CompositionEvent("compositionend", { data: "" });
    t.wrapper.dispatchEvent(ce);
    const end = ce.timeStamp;
    t.ctl.barKey("enter", end + 10);
    expect(ws.inputs()).toEqual([{ binary: "\t" }]);
    t.ctl.barKey("enter", end + 100);
    expect(ws.inputs()).toEqual([{ binary: "\t" }, { binary: "\r" }]);
  });

  test("a plain bar key passes the one latch: refused while a paste is in flight, then held", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.paste("p");
    t.ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([{ type: "paste", paste_id: "p1", text: "p" }]);
    expect(t.latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held", why: "refused" });
  });
});

describe("keybar.card", () => {
  test("arrows stage; one deciding key sends one key request with the staged arrows, no attach byte", async () => {
    const t = await carded();
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", bound: CARD(), decide: true });
    t.ctl.barKey("down", 0);
    t.ctl.barKey("down", 0);
    expect(t.ctl.getState().bar.staged).toEqual(["down", "down"]);
    expect(t.port.sent).toEqual([]);
    t.ctl.barKey({ char: "1" }, 0);
    expect(t.port.sent).toEqual([{ id: "c1", launch: LAUNCH, keys: ["down", "down", { char: "1" }], approval: "a1" }]);
    expect(t.ws.inputs()).toEqual([]);
    expect(t.latches.state(THREAD, LAUNCH)).toEqual({ kind: "busy", req: { cause: "card", id: "c1" } });
    expect(t.ctl.getState().bar.staged).toEqual([]);
    // In flight: deciding keys are disabled, and a tap sends nothing more.
    expect(t.ctl.getState().bar.decide).toBe(false);
    t.ctl.barKey("enter", 0);
    expect(t.port.sent).toHaveLength(1);
  });

  test("staged arrows survive routine sync (a stale/current round trip, another card arriving) on the same card", async () => {
    const t = await carded([CARD(1)]);
    t.ctl.barKey("down", 0);
    t.port.setCards([CARD(1)], false);
    t.port.setCards([CARD(1)], true);
    t.port.setCards([CARD(1), CARD(2)]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", staged: ["down"] });
    t.ctl.barKey("enter", 0);
    expect(t.port.sent.map((x) => x.keys)).toEqual([["down", "enter"]]);
  });

  test("at most 31 arrows stage; Clear drops them", async () => {
    const t = await carded();
    for (let i = 0; i < MAX_STAGED + 3; i++) t.ctl.barKey("up", 0);
    expect(t.ctl.getState().bar.staged).toHaveLength(31);
    t.ctl.clearStaged();
    expect(t.ctl.getState().bar.staged).toEqual([]);
  });

  test("staged arrows clear on a card, Operate, or socket change", async () => {
    const t = await carded([CARD(1), CARD(2)]);
    t.ctl.barKey("down", 0);
    t.ctl.pickCard("a2");
    expect(t.ctl.getState().bar).toMatchObject({ bound: CARD(2), staged: [] });
    t.ctl.barKey("down", 0);
    t.ctl.setOperate(false);
    t.ctl.setOperate(true);
    expect(t.ctl.getState().bar.staged).toEqual([]);
    t.ctl.barKey("down", 0);
    // The bound card closes: the bar asks for a choice, nothing staged.
    t.port.setCards([CARD(1)]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", bound: null, staged: [] });
    t.ctl.pickCard("a1");
    t.ctl.barKey("down", 0);
    t.ctl.redraw();
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    t.ctl.setOperate(true);
    expect(t.ctl.getState().bar.staged).toEqual([]);
  });

  test("written: the latch opens, and deciding keys stay disabled until the stream closes the card", async () => {
    const t = await carded();
    t.ctl.barKey("enter", 0);
    t.port.reply("c1", { outcome: "written" });
    expect(t.latches.state(THREAD, LAUNCH)).toEqual({ kind: "open" });
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", decide: false });
    t.ctl.barKey({ char: "2" }, 0);
    expect(t.port.sent).toHaveLength(1);
    // No automatic raw fallback either.
    expect(t.ws.inputs()).toEqual([]);
    // Superseded (the stream closed it): no card is bound, and a later card is a fresh one.
    t.port.setCards([]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", bound: null, cause: CHOOSE_ENDED });
    t.port.setCards([CARD(2)]);
    t.ctl.pickCard("a2");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", bound: CARD(2), decide: true });
  });

  test("an uncertain reply holds the latch and keeps deciding keys disabled", async () => {
    const t = await carded();
    t.ctl.barKey("enter", 0);
    t.port.reply("c1", { outcome: "uncertain", unknown: true });
    expect(t.latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held", why: "uncertain", req: { cause: "card", id: "c1" } });
    expect(t.ctl.getState().bar).toMatchObject({ decide: false, forget: true });
    t.ctl.forgetCard();
    expect(t.port.forgotten).toEqual(["c1"]);
    expect(t.ctl.continueWrites).toBeDefined();
    t.ctl.continueWrites();
    expect(t.latches.state(THREAD, LAUNCH)).toEqual({ kind: "open" });
    expect(t.ctl.getState().bar.decide).toBe(false);
  });

  test("a zero-byte reply (key_not_written) opens the latch and the deciding keys again", async () => {
    const t = await carded();
    t.ctl.barKey("enter", 0);
    t.port.reply("c1", { outcome: "zero" });
    expect(t.latches.state(THREAD, LAUNCH)).toEqual({ kind: "open" });
    expect(t.ctl.getState().bar.decide).toBe(true);
  });

  test("W2 refusing the gesture sends nothing and leaves the latch open", async () => {
    const t = await carded();
    t.port.refuse = true;
    t.ctl.barKey("enter", 0);
    expect(t.latches.state(THREAD, LAUNCH)).toEqual({ kind: "open" });
    expect(t.ctl.getState().bar.decide).toBe(true);
  });

  test("a card tap while a paste is in flight is refused and holds the latch; no request", async () => {
    const t = await carded();
    t.paste("p");
    t.ctl.barKey("enter", 0);
    expect(t.port.sent).toEqual([]);
    expect(t.latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held", why: "refused", req: { cause: "paste" } });
  });

  test("while Operate is off, no card key or Retry sends", async () => {
    const t = await carded();
    t.ctl.barKey("enter", 0);
    t.port.reply("c1", { outcome: "zero", retryable: true });
    expect(t.ctl.getState().bar.retry).toBe(true);
    t.ctl.setOperate(false);
    expect(t.ctl.getState().bar.retry).toBe(false);
    t.ctl.retryCard();
    t.ctl.barKey("enter", 0);
    expect([t.port.sent.length, t.port.retried]).toEqual([1, []]);
  });

  test("Retry of a not-done request: from open, the same command; a changed card, launch, or attempt disables it", async () => {
    const t = await carded([CARD(1), CARD(2)]);
    t.ctl.barKey("enter", 0);
    t.port.reply("c1", { outcome: "zero", retryable: true });
    expect(t.ctl.getState().bar.retry).toBe(true);
    t.ctl.retryCard();
    expect(t.port.retried).toEqual(["c1"]);
    expect(t.latches.state(THREAD, LAUNCH)).toEqual({ kind: "busy", req: { cause: "card", id: "c1" } });
    t.port.reply("c1", { outcome: "zero", retryable: true });
    // Another card bound: disabled.
    t.ctl.pickCard("a2");
    expect(t.ctl.getState().bar.retry).toBe(false);
    t.ctl.retryCard();
    expect(t.port.retried).toEqual(["c1"]);
    t.ctl.pickCard("a1");
    expect(t.ctl.getState().bar.retry).toBe(true);
    // Not from held.
    t.paste("p");
    t.ctl.barKey("tab", 0);
    expect(t.ctl.getState().bar.retry).toBe(false);
    t.ws.msg({ type: "paste_result", paste_id: "p1", outcome: "written", bytes_written: 1, reason: null });
    t.ctl.continueWrites();
    expect(t.ctl.getState().bar.retry).toBe(true);
    // A new attempt: disabled.
    t.ctl.redraw();
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    t.ctl.setOperate(true);
    t.ctl.pickCard("a1");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", retry: false });
    t.ctl.retryCard();
    expect(t.port.retried).toEqual(["c1"]);
  });

  test("a card of another launch, or none: plain mode", async () => {
    const t = await carded([CARD(1, "other-launch")]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "plain", bound: null });
    t.ctl.barKey("enter", 0);
    expect(t.ws.inputs()).toEqual([{ binary: "\r" }]);
    expect(t.port.sent).toEqual([]);
  });

  test("a stale copy disables the key row and keeps the binding", async () => {
    const t = await carded();
    t.port.setCards([CARD()], false);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", current: false, bound: CARD() });
    for (const [tok] of TOKENS) t.ctl.barKey(tok, 0);
    expect([t.port.sent, t.ws.inputs()]).toEqual([[], []]);
    t.port.setCards([CARD()], true);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", current: true });
    t.ctl.barKey("enter", 0);
    expect(t.port.sent).toHaveLength(1);
  });

  test("Use raw terminal keys writes nothing, clears staged keys and Retry; the next tap is plain bytes", async () => {
    const t = await carded();
    t.ctl.barKey("enter", 0);
    t.port.reply("c1", { outcome: "zero", retryable: true });
    t.ctl.barKey("down", 0);
    t.ctl.useRawKeys();
    expect(t.ctl.getState().bar).toMatchObject({ mode: "unbound", staged: [], retry: false });
    expect(t.ws.inputs()).toEqual([]);
    t.ctl.barKey("down", 0);
    t.ctl.barKey("enter", 0);
    expect(t.ws.inputs()).toEqual([{ binary: "\x1b[B" }, { binary: "\r" }]);
    expect(t.port.sent).toHaveLength(1);
  });

  test("a reply after the attempt ended settles the held latch; a later view catches up", async () => {
    const latches = new Latches();
    const memory = new CardMemory();
    const port = new FakePort();
    const t = await carded([CARD()], { latches, memory, port });
    t.ctl.barKey("enter", 0);
    t.ctl.redraw();
    expect(latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held", why: "interrupted", replied: false });
    t.ctl.dispose();
    expect(port.listenerCount()).toBe(0);
    // The reply arrives while no view is mounted.
    port.reply("c1", { outcome: "written" });
    expect(latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held", replied: false });
    const u = setup({ latches, memory, port });
    expect(latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held", replied: true, uncertain: false });
    await u.live();
    u.ctl.setOperate(true);
    expect(u.ctl.getState()).toMatchObject({ canContinue: true, bar: { mode: "choose", cause: CHOOSE_OPENED } });
    u.ctl.pickCard("a1");
    expect(u.ctl.getState().bar).toMatchObject({ mode: "card", decide: false });
  });
});

describe("keybar.modes", () => {
  test("a card arriving while plain stops the bar in choose: every key sends nothing until a pick", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.port.setCards([CARD(1)]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", bound: null, cause: CHOOSE_OPENED });
    for (const [tok] of TOKENS) t.ctl.barKey(tok, 0);
    expect([t.port.sent, ws.inputs()]).toEqual([[], []]);
    t.ctl.pickCard("a1");
    t.ctl.barKey({ char: "1" }, 0);
    expect(t.port.sent.map((x) => x.approval)).toEqual(["a1"]);
    expect(ws.inputs()).toEqual([]);
  });

  test("the bound card closing, and the last card closing, leave the bar in choose", async () => {
    const t = await carded([CARD(1), CARD(2)]);
    t.port.setCards([CARD(2)]);
    // Another card is open, so the cause names that one.
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", bound: null, cause: CHOOSE_OPENED });
    t.ctl.pickCard("a2");
    t.port.setCards([]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cards: [], cause: CHOOSE_ENDED });
    for (const [tok] of TOKENS) t.ctl.barKey(tok, 0);
    expect([t.port.sent, t.ws.inputs()]).toEqual([[], []]);
    // While choosing, each change is announced.
    t.port.setCards([CARD(3)]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_OPENED });
    t.port.setCards([]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_ENDED });
    // With no card open, raw keys return the bar to plain.
    t.ctl.useRawKeys();
    expect(t.ctl.getState().bar).toMatchObject({ mode: "plain", cause: null });
    t.ctl.barKey("enter", 0);
    expect(t.ws.inputs()).toEqual([{ binary: "\r" }]);
  });

  test("the cause follows the state, whatever order the bound card's end and the next card arrive in", async () => {
    // One batch (A resolved and B requested in one copy change), A first, or B first.
    for (const steps of [[[CARD(2)]], [[], [CARD(2)]], [[CARD(1), CARD(2)], [CARD(2)]]]) {
      const t = await carded([CARD(1)]);
      for (const cards of steps) t.port.setCards(cards);
      expect.soft(t.ctl.getState().bar, JSON.stringify(steps.map((c) => c.map((x) => x.approvalId)))).toMatchObject({
        mode: "choose",
        cause: CHOOSE_OPENED,
      });
      t.ctl.dispose();
    }
  });

  test("a raw choice ends when a new card opens, and goes plain when the last card closes", async () => {
    const t = await carded([CARD(1)]);
    t.ctl.useRawKeys();
    expect(t.ctl.getState().bar.mode).toBe("unbound");
    // An unchanged card set keeps it.
    t.port.setCards([CARD(1)]);
    expect(t.ctl.getState().bar.mode).toBe("unbound");
    t.port.setCards([CARD(1), CARD(2)]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_OPENED });
    t.ctl.useRawKeys();
    t.port.setCards([]);
    expect(t.ctl.getState().bar.mode).toBe("plain");
  });

  test("a launch or attempt change enters choose, also with no card left; a plain bar with no card stays plain", async () => {
    const t = await carded([CARD(1)]);
    t.ctl.redraw();
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_REATTACHED });
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    t.ctl.setOperate(true);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_OPENED });
    t.port.setCards([]);
    t.ctl.useRawKeys();
    t.ctl.redraw();
    await t.grant();
    t.sockets[2]!.msg(ATTACHED());
    expect(t.ctl.getState().bar.mode).toBe("plain");
    // Unbound on one attempt does not carry to the next.
    t.port.setCards([CARD(3)]);
    t.ctl.useRawKeys();
    t.ctl.redraw();
    await t.grant();
    t.sockets[3]!.msg(ATTACHED());
    expect(t.ctl.getState().bar.mode).toBe("choose");
  });

  test("picking writes zero bytes; a held latch stays held; a re-pick keeps the may-have-written lockout", async () => {
    const t = await carded([CARD(1), CARD(2)]);
    t.ctl.barKey("enter", 0);
    t.port.reply("c1", { outcome: "written" });
    t.paste("p");
    t.ctl.barKey("tab", 0);
    expect(t.latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held" });
    const inputs = t.ws.inputs().length;
    t.ctl.pickCard("a2");
    t.ctl.pickCard("a1");
    t.ctl.useRawKeys();
    t.ctl.pickCard("a1");
    expect(t.latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held" });
    expect([t.ws.inputs().length, t.port.sent.length]).toEqual([inputs, 1]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", decide: false });
    // A card that is not open is not picked.
    t.ctl.pickCard("a9");
    expect(t.ctl.getState().bar.bound).toEqual(CARD(1));
  });
});

describe("keybar.answer", () => {
  test("Answer in terminal binds on the attempt that opens the view, once it is live", async () => {
    const t = setup();
    t.port.setCards([CARD(1), CARD(2)]);
    t.ctl.answerCard("a2");
    await t.live();
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", bound: CARD(2) });
    // Used once: a later attempt chooses again.
    t.ctl.redraw();
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    expect(t.ctl.getState().bar.mode).toBe("choose");
  });

  test("on a live view it binds at once; a card no longer open gives choose", async () => {
    const t = await carded([CARD(1), CARD(2)]);
    t.ctl.useRawKeys();
    t.ctl.answerCard("a2");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", bound: CARD(2) });
    t.ctl.answerCard("a9");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", bound: null, cause: CHOOSE_OPENED });
    // With no card open, the cause says it ended.
    t.port.setCards([]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_ENDED });
  });

  test("on a disconnected view it is dropped, not kept for the next Redraw", async () => {
    const t = setup();
    t.port.setCards([CARD(1)]);
    const ws = await t.live();
    ws.end(1006);
    t.ctl.answerCard("a1");
    t.ctl.redraw();
    await t.grant();
    t.sockets.at(-1)!.msg(ATTACHED());
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", bound: null });
  });

  test("dropped when its attempt ends before it is live", async () => {
    const t = setup();
    t.port.setCards([CARD(1)]);
    t.start();
    await new Promise((ok) => setTimeout(ok, 0));
    expect(t.ctl.getState().phase).toBe("connecting");
    t.ctl.answerCard("a1");
    t.ctl.redraw();
    await t.grant();
    t.sockets.at(-1)!.msg(ATTACHED());
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", bound: null });
  });
});

describe("keybar.generation", () => {
  test("it advances on each mode, binding, open-set, launch, attempt, Operate, stale, Continue, and slot change, and only then", async () => {
    const t = await carded([CARD(1), CARD(2)]);
    const gen = () => t.ctl.getState().bar.generation;
    const steps: [string, () => unknown][] = [
      ["binding", () => t.ctl.pickCard("a2")],
      ["mode", () => t.ctl.useRawKeys()],
      ["open set", () => t.port.setCards([CARD(1), CARD(2), CARD(3)])],
      ["binding again", () => t.ctl.pickCard("a3")],
      ["stale", () => t.port.setCards([CARD(1), CARD(2), CARD(3)], false)],
      ["current", () => t.port.setCards([CARD(1), CARD(2), CARD(3)], true)],
      ["Operate", () => t.ctl.setOperate(false)],
      ["Operate on", () => t.ctl.setOperate(true)],
      ["slot", () => t.ctl.barKey("enter", 0)],
      ["slot reply", () => t.port.reply("c1", { outcome: "uncertain", unknown: true })],
      ["Continue", () => t.ctl.continueWrites()],
    ];
    for (const [what, step] of steps) {
      const before = gen();
      step();
      expect(gen(), what).toBeGreaterThan(before);
    }
    // A W2 phase change alone (not_done → released keeps the outcome, the text, and Retry).
    t.port.reply("c1", { outcome: "zero", retryable: true });
    t.port.setPhase("c1", "not_done");
    const phased = gen();
    t.port.setPhase("c1", "released");
    expect(gen(), "slot phase").toBeGreaterThan(phased);
    // The same set in another order, staging, and Clear are not changes.
    const before = gen();
    t.port.setCards([CARD(3), CARD(2), CARD(1)]);
    t.ctl.barKey("down", 0);
    t.ctl.clearStaged();
    expect(gen()).toBe(before);
    t.ctl.redraw();
    expect(gen()).toBeGreaterThan(before);
  });
});

describe("keybar.guard", () => {
  test("a click on a control never pressed acts", () => {
    const g = new ActivationGuard();
    expect(g.click("1", 5)).toBe(true);
  });

  test("a press acts only under the generation it began under, and its click consumes it", () => {
    const g = new ActivationGuard();
    g.start("1", 5, "p1");
    expect(g.click("1", 5)).toBe(true);
    // Consumed: the next click has no start.
    expect(g.click("1", 6)).toBe(true);
    g.start("1", 5);
    expect(g.click("1", 6)).toBe(false);
  });

  test("a click consumes only its own control's press", () => {
    const g = new ActivationGuard();
    g.start("1", 1, "p1");
    expect(g.click("2", 2)).toBe(true);
    expect(g.click("1", 2)).toBe(false);
  });

  test("a cancelled press drops its control's next click; a fresh press replaces it", () => {
    const g = new ActivationGuard();
    g.start("1", 1, "p1");
    g.start("2", 1, "p2");
    g.cancel("p1");
    expect(g.click("1", 1)).toBe(false);
    expect(g.click("2", 1)).toBe(true);
    g.start("1", 1);
    g.start("2", 1);
    g.cancel();
    expect([g.click("1", 1), g.click("2", 1), g.click("3", 1)]).toEqual([false, false, true]);
    g.start("1", 2);
    g.cancel();
    g.start("1", 3);
    expect(g.click("1", 3)).toBe(true);
  });
});

describe("keybar.slot", () => {
  test("an unknown card request keeps W2's Forget through a refused gesture and in a later view", async () => {
    const latches = new Latches();
    const memory = new CardMemory();
    const port = new FakePort();
    const t = await carded([CARD(1)], { latches, memory, port });
    t.ctl.barKey("enter", 0);
    port.reply("c1", { outcome: "uncertain", unknown: true });
    port.setCards([CARD(2)]);
    t.ctl.pickCard("a2");
    t.ctl.continueWrites();
    t.ctl.barKey("down", 0);
    // W2 refuses B's request: its slot still holds A's unknown command.
    port.refuse = true;
    t.ctl.barKey("enter", 0);
    expect(port.sent.map((x) => x.id)).toEqual(["c1", "c2"]);
    expect(t.ctl.getState().bar).toMatchObject({ staged: ["down"], forget: true, decide: true });
    expect(latches.state(THREAD, LAUNCH)).toEqual({ kind: "open" });
    t.ctl.dispose();
    // Another view of the thread (a thread switch and back) still offers it.
    const u = setup({ latches, memory, port });
    await u.live();
    u.ctl.setOperate(true);
    expect(u.ctl.getState().bar.forget).toBe(true);
    u.ctl.forgetCard();
    expect(port.forgotten).toEqual(["c1"]);
  });
});

describe("keybar.refused", () => {
  test("a second deciding tap on the in-flight card is refused through the latch: held, no second POST", async () => {
    const t = await carded();
    t.ctl.barKey("enter", 0);
    t.ctl.barKey({ char: "1" }, 0);
    expect(t.port.sent).toHaveLength(1);
    expect(t.latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held", why: "refused", req: { cause: "card", id: "c1" } });
    // Its `written` reply makes Continue available; it never reopens the latch by itself.
    t.port.reply("c1", { outcome: "written" });
    expect(t.latches.state(THREAD, LAUNCH)).toMatchObject({ kind: "held", replied: true });
    expect(t.ctl.getState().canContinue).toBe(true);
    // After the reply, a deciding tap on the attempted card changes nothing.
    t.ctl.continueWrites();
    t.ctl.barKey("enter", 0);
    expect([t.port.sent.length, t.latches.state(THREAD, LAUNCH).kind]).toEqual([1, "open"]);
  });
});

describe("keybar.staged", () => {
  test("a failed resize or a disconnect that turns Operate off drops the staged arrows", async () => {
    const t = await carded();
    t.ctl.barKey("down", 0);
    t.ws.msg({ type: "size", cols: 80, rows: 24, ok: false });
    // Dropped by the failed resize itself, before Operate is turned on again.
    expect(t.ctl.getState().bar.staged).toEqual([]);
    t.ctl.setOperate(true);
    expect(t.ctl.getState().bar.staged).toEqual([]);
    t.ctl.barKey("down", 0);
    t.ws.end(1006);
    expect(t.ctl.getState().bar.staged).toEqual([]);
    t.ctl.redraw();
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    t.ctl.setOperate(true);
    expect(t.ctl.getState().bar.staged).toEqual([]);
  });
});

// `keybar.arrival` (docs/design/t2-terminal.md §2.5): the copy's arrival marks stop a raw bar even when the open set
// never shows the card; the baseline is the records at the controller's construction.
describe("keybar.arrival", () => {
  test("history before construction leaves a fresh bar plain, also across a Redraw with the marks unchanged", async () => {
    const port = new FakePort();
    port.mark("requested");
    port.mark("replaced");
    const t = setup({ port });
    await t.live();
    t.ctl.setOperate(true);
    expect(t.ctl.getState().bar.mode).toBe("plain");
    t.ctl.redraw();
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    expect(t.ctl.getState().bar.mode).toBe("plain");
  });

  test("an arrival before attached stops the bar, and its cause survives the attach", async () => {
    const t = setup();
    t.start();
    await t.flush();
    // The ticket is out: no launch yet.
    t.port.mark("requested");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_ENDED });
    await t.grant();
    t.sockets[0]!.msg(ATTACHED());
    t.ctl.setOperate(true);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_ENDED });
    t.ctl.barKey("enter", 0);
    expect(t.sockets[0]!.inputs()).toEqual([]);
  });

  test("a replacement gives the resync cause; raw keys chosen once, a fresh press writes and later sync keeps plain", async () => {
    const t = setup();
    const ws = await t.live();
    t.ctl.setOperate(true);
    t.port.mark("replaced");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_RESYNCED, cards: [] });
    t.ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([]);
    t.ctl.useRawKeys();
    expect(ws.inputs()).toEqual([]);
    expect(t.ctl.getState().bar.mode).toBe("plain");
    t.ctl.barKey("enter", 0);
    expect(ws.inputs()).toEqual([{ binary: "\r" }]);
    t.port.setCards([], false);
    t.port.setCards([]);
    expect(t.ctl.getState().bar.mode).toBe("plain");
  });

  test("a card open at construction that closes before attached, with none shown instead, enters choose", async () => {
    const port = new FakePort();
    port.setCards([CARD(1)]);
    const t = setup({ port });
    t.start();
    await t.flush();
    t.port.setCards([]);
    await t.grant();
    t.sockets[0]!.msg(ATTACHED());
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_ENDED });
  });

  test("a card open at construction for an earlier launch, gone before the attach of the next, leaves the bar plain", async () => {
    const port = new FakePort();
    port.setCards([CARD(1, "00000000-0000-4000-8000-0000000000a0")]);
    const t = setup({ port });
    t.start();
    await t.flush();
    // A contiguous replay: the old launch exits, its card expires, the next launch is reserved.
    t.port.setCards([]);
    await t.grant();
    t.sockets[0]!.msg(ATTACHED());
    t.ctl.setOperate(true);
    expect(t.ctl.getState().bar.mode).toBe("plain");
    t.ctl.barKey("enter", 0);
    expect(t.sockets[0]!.inputs()).toEqual([{ binary: "\r" }]);
  });

  test("a card open at construction that a replacement drops before the attach keeps the resync cause through it", async () => {
    const port = new FakePort();
    port.setCards([CARD(1)]);
    const t = setup({ port });
    t.start();
    await t.flush();
    t.port.state = { ...t.port.state, replaced: t.port.state.replaced + 1 };
    t.port.setCards([]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_RESYNCED });
    // The attach adds no evidence of a close.
    await t.grant();
    t.sockets[0]!.msg(ATTACHED());
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_RESYNCED });
  });

  test("a replacement before attached keeps its cause through the attach", async () => {
    const t = setup();
    t.start();
    await t.flush();
    t.port.mark("replaced");
    await t.grant();
    t.sockets[0]!.msg(ATTACHED());
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_RESYNCED });
  });

  test("an arrival while the attempt has ended keeps its cause through the Redraw", async () => {
    const t = setup();
    const ws = await t.live();
    ws.end(1006);
    expect(t.ctl.getState().phase).toBe("ended");
    t.port.mark("requested");
    t.ctl.redraw();
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_ENDED });
  });

  test("a replacement dropping the open card in one update announces the resync, not the card's end", async () => {
    const t = setup();
    t.port.setCards([CARD(1)]);
    await t.live();
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_OPENED });
    t.port.state = { ...t.port.state, replaced: t.port.state.replaced + 1 };
    t.port.setCards([]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cards: [], cause: CHOOSE_RESYNCED });
  });

  test("a replacement keeping the card, then the card's own close, then a Redraw: the card ended", async () => {
    const t = setup();
    t.port.setCards([CARD(1)]);
    await t.live();
    t.port.mark("replaced");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_OPENED });
    t.port.setCards([]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_ENDED });
    t.ctl.redraw();
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_ENDED });
  });

  test("a card the attach shows keeps the retained cause underneath: a Redraw with the copy unchanged shows it again", async () => {
    const port = new FakePort();
    port.setCards([CARD(1)]);
    const t = setup({ port });
    t.start();
    await t.flush();
    // A snapshot that keeps the card, before the attach.
    t.port.mark("replaced");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cause: CHOOSE_RESYNCED });
    await t.grant();
    t.sockets[0]!.msg(ATTACHED());
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cards: [CARD(1)], cause: CHOOSE_OPENED });
    t.ctl.redraw();
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cards: [], cause: CHOOSE_RESYNCED });
    await t.grant();
    t.sockets[1]!.msg(ATTACHED());
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cards: [CARD(1)], cause: CHOOSE_OPENED });
  });

  test("raw to choose on a marks-only notification advances the generation, freshness and open set fixed", async () => {
    const t = await carded([CARD(1)]);
    t.ctl.useRawKeys();
    const g = t.ctl.getState().bar.generation;
    t.port.mark("requested");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", current: true, cards: [CARD(1)], cause: CHOOSE_OPENED });
    expect(t.ctl.getState().bar.generation).toBeGreaterThan(g);
  });

  test("choose with no card open: a hidden arrival advances the generation", async () => {
    const t = await carded([CARD(1)]);
    t.port.setCards([]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cards: [] });
    const g = t.ctl.getState().bar.generation;
    t.port.mark("requested");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", current: true, cards: [] });
    expect(t.ctl.getState().bar.generation).toBeGreaterThan(g);
  });

  test("card mode: the marks alone keep the binding, staged arrows, and generation; raw keys later stay raw", async () => {
    const t = await carded([CARD(1)]);
    t.ctl.barKey("down", 0);
    const g = t.ctl.getState().bar.generation;
    t.port.mark("requested");
    t.port.mark("replaced");
    expect(t.ctl.getState().bar).toMatchObject({ mode: "card", bound: CARD(1), staged: ["down"], generation: g });
    // The bar observed the marks in card mode: they do not stop the raw choice made after.
    t.ctl.useRawKeys();
    t.port.setCards([CARD(1)]);
    expect(t.ctl.getState().bar.mode).toBe("unbound");
  });

  test("card mode: a replacement that drops the bound card enters choose and clears the staged arrows", async () => {
    const t = await carded([CARD(1)]);
    t.ctl.barKey("down", 0);
    t.port.state = { ...t.port.state, cards: [], replaced: t.port.state.replaced + 1 };
    t.port.setCards([]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", bound: null, staged: [], cause: CHOOSE_RESYNCED });
  });

  test("through the key bar: Use raw terminal keys held across a marks-only change does nothing; a fresh click acts", async () => {
    const t = await carded([CARD(1)]);
    t.port.setCards([]);
    t.port.setCards([CARD(2)]);
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", cards: [CARD(2)] });
    const bar = () => createElement(KeyBar, { bar: t.ctl.getState().bar, ctl: t.ctl, id: "k" });
    const view = render(bar());
    const rerender = () => view.rerender(bar());
    const raw = screen.getByRole("button", { name: "Use raw terminal keys" });
    fireEvent.pointerDown(raw, { pointerId: 1 });
    t.port.mark("requested");
    rerender();
    expect(t.ctl.getState().bar).toMatchObject({ mode: "choose", current: true, cards: [CARD(2)] });
    fireEvent.pointerUp(window, { pointerId: 1 });
    fireEvent.click(raw);
    rerender();
    expect(t.ctl.getState().bar.mode).toBe("choose");
    fireEvent.pointerDown(raw, { pointerId: 2 });
    fireEvent.pointerUp(window, { pointerId: 2 });
    fireEvent.click(raw);
    expect(t.ctl.getState().bar.mode).toBe("unbound");
    view.unmount();
  });
});
