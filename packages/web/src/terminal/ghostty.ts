// The ghostty-web 0.4.0 adapter (docs/design/t2-terminal.md §6.2): the emulator the terminal
// view draws with. Each workaround is marked "reused" (from kastty's adapter) or "Chaldea's
// own". The emulator is never a state source (AGENTS.md invariant 1): it renders the PTY and
// reports what the human typed; attach.ts decides what is sent.

import { FitAddon, Ghostty, type ITerminalOptions, Terminal } from "ghostty-web";
import wasmUrl from "ghostty-web/ghostty-vt.wasm?url";

import { type Fetch, READ_TIMEOUT_MS, REQUEST_POLICY } from "../http";

/** Reused: 0.4.0 reads `scrollback` as a byte capacity, not lines; a fixed 1 MB budget. */
export const SCROLLBACK_BYTES = 1_000_000;
/** Not needed from kastty: a system stack needs no quoting and no web font to load first. */
export const FONT_FAMILY = "ui-monospace, Menlo, monospace";
export const FONT_SIZE = 14;
/** The attach contract's `resize` bounds (t1 §2). */
export const COLS = { min: 2, max: 512 } as const;
export const ROWS = { min: 1, max: 256 } as const;

// WheelEvent.DOM_DELTA_*, spelled out so the module loads outside a browser (tests).
const DOM_DELTA_PIXEL = 0;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

/** The test build's read handle on the mount element (§6.0 "Emulator access for tests"). */
export const READ_HANDLE = Symbol.for("chaldea.terminal");

export interface Size {
  readonly cols: number;
  readonly rows: number;
}

/** The part of ghostty-web's `Terminal` the adapter drives. */
export interface GhosttyTerminal {
  readonly rows: number;
  readonly cols: number;
  open(parent: HTMLElement): void;
  write(data: string | Uint8Array): void;
  reset(): void;
  clearSelection(): void;
  resize(cols: number, rows: number): void;
  focus(): void;
  dispose(): void;
  loadAddon(addon: FitAddon): void;
  onData(listener: (data: string) => void): unknown;
  scrollLines(amount: number): void;
  attachCustomWheelEventHandler(handler: (event: WheelEvent) => boolean): void;
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void;
  /** A DEC private mode (`isAnsi` false). */
  getMode(mode: number, isAnsi?: boolean): boolean;
}

export interface GhosttyFactory {
  createTerminal(options: ITerminalOptions): GhosttyTerminal;
  createFitAddon(): { proposeDimensions(): Size | undefined } & FitAddon;
}

/** The emulator one open view keeps (D8): reset per socket, disposed with the view. */
export interface Emulator {
  write(data: string | Uint8Array): void;
  /** `reset()` with the selection repointed at the new WASM terminal. */
  reset(): void;
  resize(cols: number, rows: number): void;
  /** The size the container fits, clamped to the contract's bounds; never applied locally. */
  proposeSize(): Size | undefined;
  onData(listener: (data: string) => void): void;
  /** `listener` on every container resize (the caller debounces). */
  onContainerResize(listener: () => void): void;
  /** Ends ghostty-web's own composing flag, at the view's focus and view boundaries. */
  resetComposition(): void;
  /** Focus on a deliberate gesture (a tap on the terminal or Operate turning on). */
  focus(): void;
  /** DECCKM (application cursor keys) as the emulator holds it: the key bar's arrows follow it. */
  appCursor(): boolean;
  /** For the test build's handle: the local bytes the last `attached` was replayed as. */
  recordReplay(bytes: string): void;
  dispose(): void;
}

let loading: Promise<Ghostty> | null = null;

/**
 * Chaldea's own: the WASM from the hashed `/assets/` URL (CSP `'wasm-unsafe-eval'`, D6), never
 * `init()`'s `data:` URL or its root-path fallbacks. It is fetched here under W1's request
 * policy (no cookie, no redirect, no referrer; `Ghostty.load` would use a bare `fetch`) and
 * instantiated with the import ghostty-web's own loader gives it.
 */
export async function fetchGhostty(fetchFn: Fetch = (i, init) => fetch(i, init)): Promise<Ghostty> {
  const res = await fetchFn(wasmUrl, { ...REQUEST_POLICY, method: "GET", signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`the emulator's WebAssembly: status ${res.status}`);
  const bytes = await res.arrayBuffer();
  let memory: WebAssembly.Memory | null = null;
  const log = (ptr: number, len: number) => {
    if (memory) console.log("[ghostty-vt]", new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, len)));
  };
  const { instance } = await WebAssembly.instantiate(bytes, { env: { log } });
  memory = instance.exports.memory as WebAssembly.Memory;
  return new Ghostty(instance);
}

/** Once per page: a failure stays failed until the page reloads. */
export function loadGhostty(load: () => Promise<Ghostty> = () => fetchGhostty()): Promise<Ghostty> {
  loading ??= load();
  return loading;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.trunc(n)));

/** A proposal clamped to the attach contract's bounds. */
export function clampSize(s: Size): Size {
  return { cols: clamp(s.cols, COLS.min, COLS.max), rows: clamp(s.rows, ROWS.min, ROWS.max) };
}

/**
 * Reused, extended: the wheel scrolls whole lines (a fractional `viewportY` renders the
 * scrollback boundary off by one). It claims every wheel event, so ghostty-web never turns a
 * wheel on the alternate screen into arrow keys.
 */
function installWheel(terminal: GhosttyTerminal, mount: HTMLElement): void {
  let pixels = 0;
  terminal.attachCustomWheelEventHandler((event) => {
    let lines: number;
    if (event.deltaMode === DOM_DELTA_PIXEL) {
      // Asked every time: ghostty-web may replace the canvas.
      const canvas = mount.querySelector("canvas");
      const lineHeight = canvas && canvas.clientHeight > 0 ? canvas.clientHeight / terminal.rows : 20;
      pixels += event.deltaY;
      lines = Math.trunc(pixels / lineHeight);
      if (lines !== 0) pixels -= lines * lineHeight;
    } else if (event.deltaMode === DOM_DELTA_LINE) {
      lines = Math.round(event.deltaY);
    } else if (event.deltaMode === DOM_DELTA_PAGE) {
      lines = Math.round(event.deltaY * terminal.rows);
    } else {
      lines = Math.round(event.deltaY / 33);
    }
    if (lines !== 0) terminal.scrollLines(lines);
    return true;
  });
}

interface ResetInternals {
  wasmTerm?: unknown;
  selectionManager?: { wasmTerm?: unknown };
}

/**
 * Reused: `reset()` frees the WASM terminal and makes a new one, but the selection manager
 * keeps the freed one; point it at the new one and drop the old selection.
 */
function resetTerminal(terminal: GhosttyTerminal): void {
  terminal.reset();
  const t = terminal as unknown as ResetInternals;
  if (t.selectionManager) t.selectionManager.wasmTerm = t.wasmTerm;
  terminal.clearSelection();
}

type Listener = [string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined];

/**
 * `open()` with two of Chaldea's own fixes; returns what removes the document listeners.
 *
 * - `open()` focuses the element now and again after a timeout. The instance's `focus` is a
 *   no-op during `open()`, so neither call runs and nothing loses focus (a composition in the
 *   composer included).
 * - `open()` adds document listeners that `dispose()` leaves behind: the selection manager's
 *   anonymous `mousedown` (holding it and the renderer), and the terminal's `mouseup`, which
 *   `dispose()` skips because it clears `isOpen` first. Every document listener added during
 *   `open()` is recorded, and the returned function removes them all.
 */
function openWithoutFocus(terminal: GhosttyTerminal, mount: HTMLElement): () => void {
  const doc = mount.ownerDocument;
  const added: Listener[] = [];
  const own = Object.prototype.hasOwnProperty.call(doc, "addEventListener");
  const native = doc.addEventListener;
  doc.addEventListener = function (this: Document, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    if (listener) added.push([type, listener, options]);
    native.call(this, type, listener as EventListenerOrEventListenerObject, options);
  } as typeof native;
  const t = terminal as unknown as { focus: () => void };
  t.focus = () => {};
  const release = () => {
    for (const [type, listener, options] of added.splice(0)) doc.removeEventListener(type, listener, options);
  };
  try {
    terminal.open(mount);
  } catch (e) {
    release();
    throw e;
  } finally {
    delete (t as { focus?: unknown }).focus;
    if (own) doc.addEventListener = native;
    else delete (doc as { addEventListener?: unknown }).addEventListener;
  }
  return release;
}

const defaultFactory: GhosttyFactory = {
  createTerminal: (options) => new Terminal(options) as unknown as GhosttyTerminal,
  createFitAddon: () => new FitAddon(),
};

/**
 * One emulator in a fresh mount element under `wrapper` (reused: 0.4.0 leaves its wheel
 * listener on the element after `dispose()`). `swallowKey` is consulted for every keydown
 * ghostty-web itself does not leave to an IME; true sends nothing (Chaldea's own: W2's guard,
 * whose post-`compositionend` window ghostty-web lacks).
 */
export function createEmulator(
  wrapper: HTMLElement,
  ghostty: Ghostty,
  swallowKey: (event: KeyboardEvent) => boolean,
  factory: GhosttyFactory = defaultFactory,
): Emulator {
  const mount = wrapper.ownerDocument.createElement("div");
  mount.className = "terminal-mount";
  wrapper.replaceChildren(mount);
  const terminal = factory.createTerminal({
    ghostty,
    cols: 80,
    rows: 24,
    fontSize: FONT_SIZE,
    fontFamily: FONT_FAMILY,
    scrollback: SCROLLBACK_BYTES,
    cursorBlink: false,
  });
  // Reused: only proposeDimensions(); fit() would resize the local terminal away from the
  // size the host decides (`size` frames).
  const fit = factory.createFitAddon();
  let releaseDocument = () => {};
  try {
    terminal.loadAddon(fit);
    releaseDocument = openWithoutFocus(terminal, mount);
    installWheel(terminal, mount);
    terminal.attachCustomKeyEventHandler(swallowKey);
  } catch (e) {
    // A failure partway: nothing of this terminal stays behind.
    terminal.dispose();
    releaseDocument();
    mount.remove();
    throw e;
  }
  let replay = "";
  if (__CHALDEA_TEST_BUILD__) {
    // The marker string goes into the emitted JS with the handle: the daemon refuses any
    // asset holding it (crates/daemon/src/http/pwa/dist.rs `TEST_BUILD_MARKER`).
    (mount as unknown as Record<symbol, unknown>)[READ_HANDLE] = Object.assign(() => readScreen(terminal, replay), {
      build: "TEST-BUILD-NOT-FOR-RELEASE",
    });
  }
  let observer: ResizeObserver | undefined;
  return {
    write: (data) => terminal.write(data),
    reset: () => resetTerminal(terminal),
    resize: (cols, rows) => terminal.resize(cols, rows),
    proposeSize: () => {
      const p = fit.proposeDimensions();
      return p === undefined ? undefined : clampSize(p);
    },
    onData: (listener) => {
      terminal.onData(listener);
    },
    onContainerResize: (listener) => {
      observer?.disconnect();
      observer = new ResizeObserver(() => listener());
      observer.observe(wrapper);
    },
    resetComposition: () => {
      const input = (terminal as unknown as { inputHandler?: { isComposing: boolean } }).inputHandler;
      if (input) input.isComposing = false;
    },
    focus: () => terminal.focus(),
    appCursor: () => terminal.getMode(1, false),
    recordReplay: (bytes) => {
      if (__CHALDEA_TEST_BUILD__) replay = bytes;
    },
    dispose: () => {
      observer?.disconnect();
      if (__CHALDEA_TEST_BUILD__) delete (mount as unknown as Record<symbol, unknown>)[READ_HANDLE];
      // Reused: free the bitmap before dispose().
      const canvas = mount.querySelector("canvas");
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      terminal.dispose();
      releaseDocument();
    },
  };
}

/** What the test build's handle returns: copies only, never a live object. */
export interface ScreenRead {
  readonly cols: number;
  readonly rows: number;
  /** Per row, each cell's grapheme (`""` for a wide character's tail), trailing blanks dropped. */
  readonly grid: string[][];
  readonly cursor: { row: number; col: number; visible: boolean };
  readonly modes: {
    bracketed_paste: boolean;
    alt_screen: boolean;
    show_cursor: boolean;
    app_cursor: boolean;
    app_keypad: boolean;
  };
  /**
   * The Kitty flags as the emulator holds them: ghostty-web 0.4.0 has no local query for
   * them (its `ESC[?u` answers nothing), so always null; `replay` shows what was written.
   */
  readonly kittyFlags: number | null;
  readonly replay: string;
  readonly viewportY: number;
  readonly scrollback: number;
}

interface WasmRead {
  getLine(y: number): { codepoint: number; width: number; grapheme_len: number }[] | null;
  getGraphemeString(row: number, col: number): string;
  getCursor(): { x: number; y: number; visible: number | boolean };
  getMode(mode: number, ansi?: boolean): boolean;
  isAlternateScreen(): boolean;
  getScrollbackLength(): number;
}

function readScreen(terminal: GhosttyTerminal, replay: string): ScreenRead {
  const t = terminal as unknown as { wasmTerm: WasmRead; viewportY: number };
  const w = t.wasmTerm;
  const grid: string[][] = [];
  for (let y = 0; y < terminal.rows; y++) {
    const line = w.getLine(y) ?? [];
    // The renderer's grapheme accessor: `getChars()` would drop combining marks.
    const cells = line.map((c, x) =>
      c.width === 0 ? "" : c.grapheme_len > 0 ? w.getGraphemeString(y, x) : c.codepoint === 0 ? " " : String.fromCodePoint(c.codepoint),
    );
    while (cells.length > 0 && cells[cells.length - 1] === " ") cells.pop();
    grid.push(cells);
  }
  const c = w.getCursor();
  return {
    cols: terminal.cols,
    rows: terminal.rows,
    grid,
    cursor: { row: c.y, col: c.x, visible: Boolean(c.visible) },
    modes: {
      bracketed_paste: w.getMode(2004),
      alt_screen: w.isAlternateScreen(),
      show_cursor: w.getMode(25),
      app_cursor: w.getMode(1),
      app_keypad: w.getMode(66),
    },
    kittyFlags: null,
    replay,
    viewportY: t.viewportY,
    scrollback: w.getScrollbackLength(),
  };
}
