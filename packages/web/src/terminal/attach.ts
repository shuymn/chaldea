// The terminal view's attach client (docs/design/t2-terminal.md §2.2–§2.4, §6.0; the wire
// contract is docs/design/t1-attach.md §2). One controller per open view: it loads the
// emulator once, then runs attempts. An attempt has a fresh id (a page-wide counter, never
// reused) and records the credential generation; every continuation (the load, the ticket,
// socket handlers, timers) checks that its attempt is still current and otherwise closes what
// it opened and does nothing else. Hide, thread switch, re-pairing, `pagehide` (the view
// unmounts), Redraw, and the socket ending end the attempt; only Redraw starts another (D5),
// so showing a hidden view never takes the launch back from another view.
//
// Every attempt is scoped to the credential generation of the gesture that asked for it (the
// terminal button's open, or Redraw), recorded before the chunk or the WASM loads; a change of
// generation retires it at any phase, so an attempt never attaches under a newer pairing.
//
// Nothing here feeds sync or command state (invariant 1, T2-13): the controller talks to the
// page only through `CredentialView` and its own `ViewState`.

import { validators } from "@chaldea/contracts";
import type { AttachServerMessage } from "@chaldea/contracts/generated/AttachServerMessage";
import type { Ghostty } from "ghostty-web";

import { type Fetch, postTicket, READ_TIMEOUT_MS } from "../http";
import { imeOwnsEnter } from "../ui/keys";
import type { Emulator, Size } from "./ghostty";
import { type LatchState, type Latches, canContinue } from "./latch";
import { type Attached, attachedBytes } from "./snapshot";

/** W1's opening deadline (w1:35): from the socket's creation to `attached`. */
export const ATTACH_OPEN_TIMEOUT_MS = READ_TIMEOUT_MS;
/** Reused from kastty: container resizes are debounced like FitAddon.observeResize. */
export const RESIZE_DEBOUNCE_MS = 100;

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

interface AttachDeps {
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

type Phase = "loading" | "load_failed" | "connecting" | "live" | "ended";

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

/** Before the first attempt, in the controller and the view's fallback alike. */
export const INITIAL_VIEW: ViewState = {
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
  /** The generation of the gesture that started it; null when none was in use. */
  readonly generation: string | null;
  ended: boolean;
  ticket: AbortController | null;
  socket: AttachSocket | null;
  deadline: ReturnType<typeof setTimeout> | null;
  /** The debounced resize of this socket: it never acts on another. */
  resize: ReturnType<typeof setTimeout> | null;
  launch: string | null;
  /** The last `resize` sent on this socket (dedupe is per socket). */
  sent: Size | null;
}

/**
 * The keyboard exit while operating, Ctrl+Shift+Enter exactly (no Alt or Meta): reserved by
 * the view, so it never reaches the CLI (a CLI that binds `ESC[27;6;13~` loses that chord in
 * the view, the accepted tradeoff); it writes nothing and moves focus to the Operate switch.
 */
const isExitKey = (e: KeyboardEvent) => e.key === "Enter" && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;

/**
 * The view's intent, set only by the terminal button's click: whether the view is wanted, and
 * the credential generation that click saw.
 */
export interface DisclosureIntent {
  shown(): boolean;
  generation(): string | null | undefined;
  subscribe(listener: () => void): () => void;
}

interface StartOptions {
  /** The credential generation of the gesture that asked for the view (the terminal button's click). */
  readonly generation: string | null | undefined;
  /** Where the keyboard exit moves focus (the Operate switch). */
  readonly exit: () => void;
  /** The id of the visible keyboard hint, set as the terminal's `aria-describedby`. */
  readonly hint: string;
}

export class AttachController {
  private readonly listeners = new Set<() => void>();
  private readonly encoder = new TextEncoder();
  private view: ViewState = INITIAL_VIEW;
  private attempt: Attempt | null = null;
  private emulator: Emulator | null = null;
  private wrapper: HTMLElement | null = null;
  private exit: () => void = () => {};
  private hint = "";
  private writing = false;
  /** Nothing more starts: the view was disposed or its startup failed. */
  private stopped = false;
  private disposed = false;
  /** What `start` acquired, released by `release()` in reverse. */
  private readonly acquired: (() => void)[] = [];
  /**
   * W2's composing flag and last `compositionend`, the view's own; reset on blur, focus, and
   * view change, together with ghostty-web's own flag.
   */
  private composing = false;
  private lastCompositionEnd: number | null = null;
  /** The attempt current at the pending composition's `compositionstart`; null when none was recorded. */
  private compositionAttempt: Attempt | null = null;
  /** The key code of the latest keydown, and those of refused gestures whose repeats are dropped. */
  private lastKey: string | null = null;
  private readonly refusedKeys = new Set<string>();

  constructor(
    private readonly thread: string,
    private readonly deps: AttachDeps,
  ) {
  }

  readonly subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  readonly getState = (): ViewState => this.view;

  /** Takes `wrapper` (the emulator's parent) and starts the first attempt. */
  start(wrapper: HTMLElement, opts: StartOptions): void {
    if (this.stopped || this.wrapper !== null) return;
    this.wrapper = wrapper;
    this.exit = opts.exit;
    this.hint = opts.hint;
    this.acquired.push(this.deps.credential.subscribe(() => this.credentialChanged()));
    const on = <K extends keyof HTMLElementEventMap>(type: K, f: (e: HTMLElementEventMap[K]) => void) => {
      wrapper.addEventListener(type, f, { capture: true });
      this.acquired.push(() => wrapper.removeEventListener(type, f, { capture: true }));
    };
    // Chaldea's own: both of ghostty-web's paste paths (its textarea's, unmarked, and its
    // input handler's on the mount) are below the wrapper, so a capture listener here takes
    // every paste first and sends it as one `paste` frame, whatever 2004 says (t1 D4).
    on("paste", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (text !== "") this.paste(text);
    });
    on("keydown", (e) => {
      // Read-only, no key reaches the emulator: the browser keeps its own behaviour, Tab
      // moving focus on included.
      if (!this.view.operate) {
        e.stopPropagation();
        return;
      }
      // The exit, only while attached and only when the IME does not own the key (during a
      // composition it stays the IME's and nothing happens here).
      if (isExitKey(e) && this.view.phase === "live" && !this.imeOwns(e)) {
        e.preventDefault();
        e.stopPropagation();
        this.exit();
        return;
      }
      if (!e.repeat) this.refusedKeys.delete(e.code);
      this.lastKey = e.code;
    });
    on("keyup", (e) => {
      this.refusedKeys.delete(e.code);
    });
    on("compositionstart", () => {
      this.composing = true;
      this.compositionAttempt = this.attempt;
    });
    // The one commit rule (docs/design/t2-terminal.md §6.0 "Keyboard"): commit text reaches
    // the PTY only from a composition whose `compositionstart` was recorded under the current,
    // unended attempt. Any other `compositionend` (stale or unpaired) is stopped before
    // ghostty-web, writes nothing, and still records its timestamp for the 50 ms Enter window,
    // after both composing flags reset.
    on("compositionend", (e) => {
      const from = this.compositionAttempt;
      this.compositionAttempt = null;
      if (from === null || from !== this.attempt || from.ended) {
        e.stopPropagation();
        this.resetComposition();
      }
      this.composing = false;
      this.lastCompositionEnd = e.timeStamp;
    });
    on("focusin", () => this.resetComposition());
    on("focusout", () => this.resetComposition());
    this.begin(opts.generation);
  }

  /** Ends the current attempt and attaches again (the only way back after an end, D5). */
  redraw(): void {
    if (this.stopped || this.wrapper === null || this.view.phase === "loading") return;
    this.end(null);
    this.begin(this.deps.credential.generation());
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

  /** The view closed (thread switch, `pagehide`): ends the attempt and frees everything. */
  dispose(): void {
    if (this.disposed) return;
    this.end("closed");
    this.release();
    this.disposed = true;
    this.listeners.clear();
  }

  /** Releases everything `start` acquired, the emulator included; nothing starts again. */
  private release(): void {
    this.stopped = true;
    for (const f of this.acquired.splice(0).reverse()) f();
    this.emulator?.dispose();
    this.emulator = null;
  }

  private resetComposition(): void {
    this.composing = false;
    this.lastCompositionEnd = null;
    this.emulator?.resetComposition();
  }

  /**
   * Consulted by ghostty-web for each keydown it does not leave to an IME; true sends nothing.
   * W2's guard (`ui/keys.ts` `imeOwnsEnter`, §2.1 step 1) over the view's composing state gives an
   * Enter to the IME, and each refused gesture's key repeats are dropped until that key's
   * key-up or fresh keydown.
   */
  private swallowKey(e: KeyboardEvent): boolean {
    if (e.repeat && this.refusedKeys.has(e.code)) return true;
    return this.imeOwns(e);
  }

  /** W2's guard over the view's composing state: the key (an Enter) belongs to the IME. */
  private imeOwns(e: KeyboardEvent): boolean {
    return (
      imeOwnsEnter({
        key: e.key,
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        composingFlag: this.composing,
        timeStamp: e.timeStamp,
        lastCompositionEnd: this.lastCompositionEnd,
      })
    );
  }

  private current(a: Attempt): boolean {
    return !this.stopped && this.attempt === a && !a.ended;
  }

  private begin(generation: string | null | undefined): void {
    attempts += 1;
    const a: Attempt = {
      id: attempts,
      generation: typeof generation === "string" ? generation : null,
      ended: false,
      ticket: null,
      socket: null,
      deadline: null,
      resize: null,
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
    if (a.generation === null) {
      this.end("not paired");
      return;
    }
    if (this.deps.credential.generation() !== a.generation) {
      this.end("the pairing changed");
      return;
    }
    if (this.emulator !== null) {
      this.ticket(a);
      return;
    }
    this.deps.loadGhostty().then(
      (ghostty) => {
        if (!this.current(a) || this.wrapper === null) return;
        try {
          this.emulator = this.deps.createEmulator(this.wrapper, ghostty, (e) => this.swallowKey(e));
          this.emulator.onData((d) => this.typed(d));
          this.emulator.onContainerResize(() => this.resized());
          // The hint names the exit key to whatever in the mount takes focus.
          for (const el of this.wrapper.querySelectorAll(".terminal-mount, .terminal-mount textarea")) {
            el.setAttribute("aria-describedby", this.hint);
          }
        } catch {
          this.fail();
          return;
        }
        this.update({ phase: "connecting" });
        this.ticket(a);
      },
      () => {
        if (this.current(a)) this.fail();
      },
    );
  }

  /**
   * The emulator could not load or start: everything acquired so far is released, no ticket
   * is asked for, and the view offers Reload.
   */
  private fail(): void {
    this.end(null);
    this.release();
    this.update({ phase: "load_failed", operate: false, reason: "the terminal could not load" });
  }

  private ticket(a: Attempt): void {
    const gen = a.generation;
    const token = gen === null ? null : this.deps.credential.token(gen);
    if (gen === null || token === null) {
      this.end("the pairing changed");
      return;
    }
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
        // A failed resize degrades the screen: Operate turns off until the owner turns it on.
        if (!m.ok) this.update({ degraded: true, operate: false });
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
    this.sendResize(a, em.proposeSize() ?? { cols: m.cols, rows: m.rows });
  }

  /** A container resize: debounced on the current attempt's own timer, cleared when it ends. */
  private resized(): void {
    const a = this.attempt;
    if (a === null || !this.current(a)) return;
    if (a.resize !== null) clearTimeout(a.resize);
    a.resize = setTimeout(() => {
      a.resize = null;
      if (!this.current(a) || a.launch === null) return;
      const p = this.emulator?.proposeSize();
      if (p !== undefined) this.sendResize(a, p);
    }, RESIZE_DEBOUNCE_MS);
  }

  /**
   * Read-only views send resizes too (D9): only they, while Operate is off. Each attempt starts
   * with nothing sent, so `attached`'s resize always goes.
   */
  private sendResize(a: Attempt, size: Size): void {
    if (a.sent !== null && a.sent.cols === size.cols && a.sent.rows === size.rows) return;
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
    if (!this.dispatch({ kind: "raw" }, () => this.encoder.encode(data)) && this.lastKey !== null) this.refusedKeys.add(this.lastKey);
  }

  private paste(text: string): void {
    const id = this.deps.pasteId();
    this.dispatch({ kind: "request", req: { cause: "paste", id } }, () => JSON.stringify({ type: "paste", paste_id: id, text }));
  }

  /**
   * The one dispatch check: the attempt current and attached, its generation still in use,
   * the socket open, Operate on, then the latch. True when the write was sent.
   */
  private dispatch(w: Parameters<Latches["admit"]>[2], frame: () => string | Uint8Array<ArrayBuffer>): boolean {
    const a = this.attempt;
    if (a === null || !this.current(a) || a.launch === null || !this.view.operate) return false;
    if (this.deps.credential.generation() !== a.generation) return false;
    const ws = a.socket;
    if (ws?.readyState !== SOCKET_OPEN) return false;
    const admitted = this.deps.latches.admit(this.thread, a.launch, w);
    if (admitted) ws.send(frame());
    this.refresh();
    return admitted;
  }

  private pasteResult(a: Attempt, m: Extract<AttachServerMessage, { type: "paste_result" }>): void {
    if (a.launch === null) return;
    const outcome = m.outcome === "written" ? "written" : m.outcome === "incomplete" || m.outcome === "pending" ? "uncertain" : "zero";
    // A reply the latch does not take (a late one, another paste's) shows nothing.
    if (!this.deps.latches.reply(this.thread, a.launch, m.paste_id, outcome)) return;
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

  /** Any change of the page's credential generation retires the attempt, at any phase. */
  private credentialChanged(): void {
    const a = this.attempt;
    if (a === null || !this.current(a)) return;
    if (this.deps.credential.generation() !== a.generation) this.end("the pairing changed");
  }

  /**
   * Ends the current attempt: closes what it opened, turns Operate off, and keeps the last
   * screen. `reason` null leaves the view to the caller (Redraw starts the next attempt).
   */
  private end(reason: string | null): void {
    const a = this.attempt;
    if (a === null || a.ended) return;
    a.ended = true;
    // An attempt boundary: no composition outlives it (Redraw keeps focus where it was).
    this.resetComposition();
    a.ticket?.abort();
    a.ticket = null;
    if (a.deadline !== null) clearTimeout(a.deadline);
    a.deadline = null;
    if (a.resize !== null) clearTimeout(a.resize);
    a.resize = null;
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
