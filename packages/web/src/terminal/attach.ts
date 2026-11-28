// The terminal view's attach client (docs/design/t2-terminal.md §2.2–§2.4, §6.0; the wire
// contract is docs/design/t1-attach.md §2). One controller per open view: it loads the
// emulator once, then runs attempts. An attempt has a fresh id (a page-wide counter, never
// reused) and records the credential generation; every continuation (the load, the ticket,
// socket handlers, timers) checks that its attempt is still current and otherwise closes what
// it opened and does nothing else. Hide, thread switch, re-pairing, `pagehide` (the view
// unmounts), Redraw, and the socket ending end the attempt; only Redraw starts another (D5),
// so showing a hidden view never takes the launch back from another view.
//
// Nothing here feeds sync or command state (invariant 1, T2-13): the controller talks to the
// page only through `CredentialView` and its own `ViewState`.

import { validators } from "@chaldea/contracts";
import type { AttachServerMessage } from "@chaldea/contracts/generated/AttachServerMessage";
import type { Ghostty } from "ghostty-web";

import { type Fetch, postTicket, READ_TIMEOUT_MS } from "../http";
import { decide } from "../ui/keys";
import type { Emulator, Size } from "./ghostty";
import { type LatchState, type Latches, canContinue } from "./latch";
import { type Attached, attachedBytes } from "./snapshot";

/** W1's opening deadline (w1:35): from the socket's creation to `attached`. */
export const ATTACH_OPEN_TIMEOUT_MS = READ_TIMEOUT_MS;

const SOCKET_OPEN = 1;

/** The part of the browser WebSocket the client uses. */
export interface AttachSocket {
  binaryType: BinaryType;
  readonly readyState: number;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(): void;
}

/** The page's credential as the terminal sees it: no reducer, only W1's generation rules. */
export interface CredentialView {
  /** The credential in use: its generation, or null when none is (undefined before the first read). */
  generation(): string | null | undefined;
  /** The token of `generation` while it is the one in use. */
  token(generation: string): string | null;
  /** Calls `listener` after every change of the page's state; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** A 401 or 1008 for `generation`: W1's compare-and-delete (w1:23). */
  unauthorized(generation: string): void;
}

export interface AttachDeps {
  readonly fetch: Fetch;
  readonly openSocket: (url: string) => AttachSocket;
  readonly socketUrl: (path: string) => string;
  readonly credential: CredentialView;
  readonly latches: Latches;
  readonly loadGhostty: () => Promise<Ghostty>;
  /** Makes the view's emulator inside `wrapper`; `swallowKey` is the IME guard. */
  readonly createEmulator: (wrapper: HTMLElement, ghostty: Ghostty, swallowKey: (e: KeyboardEvent) => boolean) => Emulator;
  readonly pasteId: () => string;
}

export type Phase = "loading" | "load_failed" | "connecting" | "live" | "ended";

export interface ViewState {
  readonly attempt: number;
  readonly phase: Phase;
  /** The attached launch, once `attached` arrived. */
  readonly launch: string | null;
  readonly operate: boolean;
  /** `grid: null` or a failed resize: the screen may be incomplete until a Redraw. */
  readonly degraded: boolean;
  /** Why the attempt ended ("Disconnected · last screen" shows it). */
  readonly reason: string | null;
  /** The latest paste outcome or dropped input. */
  readonly notice: string | null;
  readonly latch: LatchState;
  /** Continue is offered: the latch is held with its reply in, and the screen is live. */
  readonly canContinue: boolean;
}

/** The close codes the view explains (§6.0 "Close codes shown"). */
export function closeReason(code: number): string {
  switch (code) {
    case 4000:
      return "no live launch";
    case 4001:
      return "launch ended";
    case 4002:
      return "fell behind";
    case 4003:
      return "another view took over";
    case 4004:
      return "daemon busy";
    case 1001:
      return "daemon shutting down";
    case 1003:
    case 1007:
    case 1009:
      return "protocol error";
    case 1008:
      return "the pairing was revoked";
    default:
      return "connection lost";
  }
}

let attempts = 0;

interface Attempt {
  readonly id: number;
  generation: string | null;
  ended: boolean;
  ticket: AbortController | null;
  socket: AttachSocket | null;
  deadline: ReturnType<typeof setTimeout> | null;
  launch: string | null;
  /** The last `resize` sent on this socket (dedupe is per socket). */
  sent: Size | null;
}

export class AttachController {
  private readonly listeners = new Set<() => void>();
  private readonly encoder = new TextEncoder();
  private view: ViewState;
  private attempt: Attempt | null = null;
  private emulator: Emulator | null = null;
  private wrapper: HTMLElement | null = null;
  private writing = false;
  private disposed = false;
  private readonly unsubscribe: () => void;
  private readonly unlisten: (() => void)[] = [];
  /** W2's composing flag and last `compositionend`, the view's own; reset on blur, focus, and view change. */
  private composing = false;
  private lastCompositionEnd: number | null = null;

  constructor(
    private readonly thread: string,
    private readonly deps: AttachDeps,
  ) {
    this.view = {
      attempt: 0,
      phase: "loading",
      launch: null,
      operate: false,
      degraded: false,
      reason: null,
      notice: null,
      latch: { kind: "open" },
      canContinue: false,
    };
    this.unsubscribe = deps.credential.subscribe(() => this.credentialChanged());
  }

  readonly subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  readonly getState = (): ViewState => this.view;

  /** Takes `wrapper` (the emulator's parent) and starts the first attempt. */
  start(wrapper: HTMLElement): void {
    if (this.disposed || this.wrapper !== null) return;
    this.wrapper = wrapper;
    const on = <K extends keyof HTMLElementEventMap>(type: K, f: (e: HTMLElementEventMap[K]) => void, capture = true) => {
      wrapper.addEventListener(type, f, { capture });
      this.unlisten.push(() => wrapper.removeEventListener(type, f, { capture }));
    };
    // Chaldea's own: both of ghostty-web's paste paths (its textarea's, unmarked, and its
    // input handler's) are below the wrapper, so a capture listener here takes every paste
    // first and sends it as one `paste` frame, whatever 2004 says (t1 D4).
    on("paste", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (text !== "") this.paste(text);
    });
    on("compositionstart", () => {
      this.composing = true;
    });
    on("compositionend", (e) => {
      this.composing = false;
      this.lastCompositionEnd = e.timeStamp;
    });
    const reset = () => {
      this.composing = false;
      this.lastCompositionEnd = null;
    };
    on("focusin", reset);
    on("focusout", reset);
    this.begin();
  }

  /** Ends the current attempt and attaches again (the only way back after an end, D5). */
  redraw(): void {
    if (this.disposed || this.wrapper === null || this.view.phase === "load_failed" || this.view.phase === "loading") return;
    this.end(null);
    this.begin();
  }

  /** The view was hidden: the attempt ends, the last screen stays; showing it does not reattach. */
  hide(): void {
    this.end("hidden");
  }

  /** The Operate switch. Turning it on focuses the terminal. */
  setOperate(on: boolean): void {
    const a = this.attempt;
    if (on && (a === null || a.ended || a.launch === null)) return;
    this.update({ operate: on });
    if (on) this.emulator?.focus();
  }

  /** The owner's Continue: back to `open`, zero bytes written. */
  continueWrites(): void {
    const a = this.attempt;
    if (a === null || a.ended || a.launch === null) return;
    if (this.deps.latches.continue(this.thread, a.launch)) this.refresh();
  }

  /** The view closed (hide, thread switch, `pagehide`): ends the attempt and frees the emulator. */
  dispose(): void {
    if (this.disposed) return;
    this.end("closed");
    this.disposed = true;
    this.unsubscribe();
    for (const f of this.unlisten) f();
    this.unlisten.length = 0;
    this.emulator?.dispose();
    this.emulator = null;
    this.listeners.clear();
  }

  /**
   * W2's guard (`ui/keys.ts` `decide`, §2.1 step 1) over the view's own composing state: an
   * Enter it gives the IME sends nothing.
   */
  private imeEnter(e: KeyboardEvent): boolean {
    return (
      decide({
        key: e.key,
        repeat: e.repeat,
        shift: e.shiftKey,
        ctrlOrMeta: e.ctrlKey || e.metaKey,
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        composingFlag: this.composing,
        timeStamp: e.timeStamp,
        lastCompositionEnd: this.lastCompositionEnd,
        finePointer: true,
      }) === "ime"
    );
  }

  private current(a: Attempt): boolean {
    return !this.disposed && this.attempt === a && !a.ended;
  }

  private begin(): void {
    attempts += 1;
    const a: Attempt = {
      id: attempts,
      generation: null,
      ended: false,
      ticket: null,
      socket: null,
      deadline: null,
      launch: null,
      sent: null,
    };
    this.attempt = a;
    this.update({
      attempt: a.id,
      phase: this.emulator === null ? "loading" : "connecting",
      launch: null,
      operate: false,
      degraded: false,
      reason: null,
      notice: null,
    });
    if (this.emulator !== null) {
      this.ticket(a);
      return;
    }
    this.deps.loadGhostty().then(
      (ghostty) => {
        if (!this.current(a) || this.wrapper === null) return;
        try {
          this.emulator = this.deps.createEmulator(this.wrapper, ghostty, (e) => this.imeEnter(e));
        } catch {
          this.fail(a, "load_failed");
          return;
        }
        this.emulator.onData((d) => this.typed(d));
        this.emulator.onContainerResize(() => this.resized());
        this.update({ phase: "connecting" });
        this.ticket(a);
      },
      () => {
        if (this.current(a)) this.fail(a, "load_failed");
      },
    );
  }

  /** The emulator could not load: no ticket is asked for; the view offers Reload. */
  private fail(a: Attempt, phase: "load_failed"): void {
    a.ended = true;
    this.update({ phase, reason: "the terminal could not load" });
  }

  private ticket(a: Attempt): void {
    const gen = this.deps.credential.generation();
    const token = typeof gen === "string" ? this.deps.credential.token(gen) : null;
    if (typeof gen !== "string" || token === null) {
      this.end("not paired");
      return;
    }
    a.generation = gen;
    const ac = new AbortController();
    a.ticket = ac;
    void postTicket(this.deps.fetch, token, `attach:${this.thread}`, ac.signal).then((r) => {
      if (!this.current(a)) return;
      a.ticket = null;
      if (r.kind === "ok") {
        this.connect(a, r.ticket);
      } else if (r.kind === "status" && r.status === 401) {
        this.deps.credential.unauthorized(gen);
        this.end("the pairing was refused");
      } else if (r.kind === "status" && r.status === 403) {
        this.end("needs the owner pairing");
      } else {
        this.end(r.kind === "status" ? "the ticket was refused" : "connection lost");
      }
    });
  }

  private connect(a: Attempt, ticket: string): void {
    let ws: AttachSocket;
    try {
      ws = this.deps.openSocket(
        this.deps.socketUrl(`/api/attach/${encodeURIComponent(this.thread)}?ticket=${encodeURIComponent(ticket)}`),
      );
    } catch {
      this.end("connection lost");
      return;
    }
    a.socket = ws;
    // No `Blob` reads that could reorder against text frames.
    ws.binaryType = "arraybuffer";
    a.deadline = setTimeout(() => {
      a.deadline = null;
      if (this.current(a)) this.end("connection lost");
    }, ATTACH_OPEN_TIMEOUT_MS);
    ws.onmessage = (ev) => {
      if (this.current(a)) this.frame(a, ev.data);
    };
    ws.onclose = (ev) => {
      if (!this.current(a)) return;
      if (ev.code === 1008 && a.generation !== null) this.deps.credential.unauthorized(a.generation);
      this.end(closeReason(ev.code));
    };
  }

  private frame(a: Attempt, data: unknown): void {
    if (typeof data !== "string") {
      // `binaryType` is "arraybuffer": a binary frame is PTY output, only after `attached`.
      if (a.launch === null || Object.prototype.toString.call(data) !== "[object ArrayBuffer]") {
        this.end("protocol error");
        return;
      }
      this.write(new Uint8Array(data as ArrayBuffer));
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      msg = undefined;
    }
    if (!validators.AttachServerMessage(msg)) {
      this.end("protocol error");
      return;
    }
    this.message(a, msg);
  }

  private message(a: Attempt, m: AttachServerMessage): void {
    const em = this.emulator;
    if (em === null) return;
    if (m.type !== "attached" && a.launch === null) {
      this.end("protocol error");
      return;
    }
    switch (m.type) {
      case "attached":
        if (a.launch !== null || m.thread_id !== this.thread) {
          this.end("protocol error");
          return;
        }
        this.apply(a, em, m);
        return;
      case "size":
        em.resize(m.cols, m.rows);
        if (!m.ok) this.update({ degraded: true });
        return;
      case "paste_result":
        this.pasteResult(a, m);
        return;
      case "input_dropped":
        this.update({ notice: `Input not written (${m.bytes} bytes): ${m.reason}` });
        return;
      case "ended":
        this.end("launch ended");
        return;
    }
  }

  private apply(a: Attempt, em: Emulator, m: Attached): void {
    if (a.deadline !== null) clearTimeout(a.deadline);
    a.deadline = null;
    a.launch = m.launch_id;
    em.resize(m.cols, m.rows);
    em.reset();
    const bytes = attachedBytes(m);
    em.recordReplay(bytes);
    this.write(bytes);
    this.update({ phase: "live", launch: m.launch_id, degraded: m.grid === null });
    // Always one resize per socket once applied: the fit proposal, else `attached`'s size
    // (t1 D3's forced redraw).
    this.sendResize(a, em.proposeSize() ?? { cols: m.cols, rows: m.rows }, true);
  }

  private resized(): void {
    const a = this.attempt;
    if (a === null || !this.current(a) || a.launch === null) return;
    const p = this.emulator?.proposeSize();
    if (p !== undefined) this.sendResize(a, p, false);
  }

  /** Read-only views send resizes too (D9): only they, while Operate is off. */
  private sendResize(a: Attempt, size: Size, first: boolean): void {
    if (!first && a.sent !== null && a.sent.cols === size.cols && a.sent.rows === size.rows) return;
    if (a.socket?.readyState !== SOCKET_OPEN) return;
    a.sent = size;
    a.socket.send(JSON.stringify({ type: "resize", cols: size.cols, rows: size.rows }));
  }

  /** Output and replayed snapshot bytes; data the emulator emits meanwhile is a query reply. */
  private write(data: string | Uint8Array): void {
    this.writing = true;
    try {
      this.emulator?.write(data);
    } finally {
      this.writing = false;
    }
  }

  /** Data from the emulator: typed keys and IME commits. */
  private typed(data: string): void {
    // Query replies (DSR, DA) are emitted inside write(): the daemon's VT is the one responder.
    if (this.writing) return;
    this.dispatch({ kind: "raw" }, () => this.encoder.encode(data));
  }

  private paste(text: string): void {
    const id = this.deps.pasteId();
    this.dispatch({ kind: "request", req: { cause: "paste", id } }, () => JSON.stringify({ type: "paste", paste_id: id, text }));
  }

  /**
   * The one dispatch check: the attempt current and attached, its generation still in use,
   * the socket open, Operate on, then the latch.
   */
  private dispatch(w: Parameters<Latches["admit"]>[2], frame: () => string | Uint8Array<ArrayBuffer>): void {
    const a = this.attempt;
    if (a === null || !this.current(a) || a.launch === null || !this.view.operate) return;
    if (this.deps.credential.generation() !== a.generation) return;
    const ws = a.socket;
    if (ws?.readyState !== SOCKET_OPEN) return;
    const admitted = this.deps.latches.admit(this.thread, a.launch, w);
    if (admitted) ws.send(frame());
    this.refresh();
  }

  private pasteResult(a: Attempt, m: Extract<AttachServerMessage, { type: "paste_result" }>): void {
    if (a.launch === null) return;
    const outcome = m.outcome === "written" ? "written" : m.outcome === "incomplete" || m.outcome === "pending" ? "uncertain" : "zero";
    this.deps.latches.reply(this.thread, a.launch, m.paste_id, outcome);
    const notice =
      m.outcome === "written"
        ? "Pasted."
        : m.outcome === "incomplete"
          ? `Paste incomplete: ${m.bytes_written ?? 0} bytes written.`
          : m.outcome === "pending"
            ? "Paste outcome unknown: it may still be written."
            : `Paste ${m.outcome === "rejected" ? "rejected" : "not written"}: ${m.reason ?? "unknown reason"}.`;
    this.update({ notice });
  }

  private credentialChanged(): void {
    const a = this.attempt;
    if (a === null || !this.current(a) || a.generation === null) return;
    if (this.deps.credential.generation() !== a.generation) this.end("the pairing changed");
  }

  /**
   * Ends the current attempt: closes what it opened, turns Operate off, and keeps the last
   * screen. `reason` null is a Redraw, which starts the next attempt at once.
   */
  private end(reason: string | null): void {
    const a = this.attempt;
    if (a === null || a.ended) return;
    a.ended = true;
    a.ticket?.abort();
    a.ticket = null;
    if (a.deadline !== null) clearTimeout(a.deadline);
    a.deadline = null;
    if (a.socket !== null) {
      a.socket.onmessage = null;
      a.socket.onclose = null;
      a.socket.close();
      a.socket = null;
    }
    if (a.launch !== null) this.deps.latches.interrupt(this.thread, a.launch);
    if (reason !== null) this.update({ phase: "ended", operate: false, reason });
  }

  private refresh(): void {
    this.update({});
  }

  private update(patch: Partial<ViewState>): void {
    if (this.disposed) return;
    const next = { ...this.view, ...patch };
    const launch = next.launch;
    const latch = launch === null ? ({ kind: "open" } as const) : this.deps.latches.state(this.thread, launch);
    this.view = { ...next, latch, canContinue: next.phase === "live" && canContinue(latch) };
    for (const l of this.listeners) l();
  }
}
