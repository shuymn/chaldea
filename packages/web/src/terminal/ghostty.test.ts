// The ghostty-web 0.4.0 adapter's workarounds (docs/design/t2-terminal.md §6.2), modelled on
// kastty's adapter tests, over a fake terminal; and `attach.initial` against the real WASM
// core (`fetchGhostty` over a fake fetch in Node, `createTerminal` without a DOM): replaying
// `attached` gives the emulator the daemon's cells, cursor, and modes.

// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { Ghostty, type ITerminalOptions } from "ghostty-web";
import { describe, expect, test, vi } from "vitest";

import { REQUEST_POLICY } from "../http";
import { AttachController } from "./attach";
import {
  clampSize,
  createEmulator,
  fetchGhostty,
  FONT_FAMILY,
  type GhosttyFactory,
  type GhosttyTerminal,
  loadGhostty,
  READ_HANDLE,
  SCROLLBACK_BYTES,
  type ScreenRead,
} from "./ghostty";
import { Latches } from "./latch";
import { type Attached, attachedBytes } from "./snapshot";

function setup(proposal: { cols: number; rows: number } | null = { cols: 132, rows: 43 }) {
  const calls: string[] = [];
  let created: ITerminalOptions | undefined;
  let wheel: ((e: WheelEvent) => boolean) | undefined;
  let key: ((e: KeyboardEvent) => boolean) | undefined;
  const first = {};
  const fakeWasm = {
    getLine: () => [],
    getGraphemeString: () => "",
    getCursor: () => ({ x: 0, y: 0, visible: 1 }),
    getMode: () => false,
    isAlternateScreen: () => false,
    getScrollbackLength: () => 0,
  };
  // A class, as in ghostty-web: `focus` lives on the prototype.
  class FakeTerminal implements GhosttyTerminal {
    wasmTerm: object = { ...fakeWasm, first };
    selectionManager = { wasmTerm: first as object };
    viewportY = 0;
    rows = 24;
    cols = 80;
    canvas: HTMLCanvasElement | null = null;
    open(parent: HTMLElement) {
      calls.push("open");
      // ghostty-web 0.4.0's open() ends with focus(), which focuses now and after a timeout.
      this.focus();
      this.canvas = document.createElement("canvas");
      parent.append(this.canvas);
    }
    write() {
      calls.push("write");
    }
    reset() {
      calls.push("reset");
      this.wasmTerm = { ...fakeWasm };
    }
    clearSelection() {
      calls.push(`clearSelection on ${this.selectionManager.wasmTerm === this.wasmTerm ? "live" : "freed"} terminal`);
    }
    resize(c: number, r: number) {
      calls.push(`resize ${c}x${r}`);
    }
    focus() {
      calls.push("focus");
    }
    dispose() {
      calls.push("dispose");
      // The bitmap is already freed when dispose() runs.
      if (this.canvas) calls.push(`canvas at dispose ${this.canvas.width}x${this.canvas.height}`);
    }
    loadAddon() {
      calls.push("loadAddon");
    }
    onData() {
      return undefined;
    }
    scrollLines(n: number) {
      calls.push(`scroll ${n}`);
    }
    attachCustomWheelEventHandler(h: (e: WheelEvent) => boolean) {
      wheel = h;
    }
    attachCustomKeyEventHandler(h: (e: KeyboardEvent) => boolean) {
      key = h;
    }
    getMode() {
      return false;
    }
  }
  const terminal = new FakeTerminal();
  const factory: GhosttyFactory = {
    createTerminal(options) {
      created = options;
      return terminal;
    },
    createFitAddon: () => ({ proposeDimensions: () => proposal ?? undefined }) as never,
  };
  const wrapper = document.createElement("div");
  document.body.append(wrapper);
  const swallow = vi.fn(() => true);
  const em = createEmulator(wrapper, {} as Ghostty, swallow, factory);
  const mount = wrapper.firstElementChild as HTMLElement;
  // 24 rows drawn 480 px tall: 20 px per line.
  const canvas = mount.querySelector("canvas")!;
  Object.defineProperty(canvas, "clientHeight", { value: 480 });
  canvas.width = 1600;
  canvas.height = 960;
  const wheelBy = (deltaMode: number, deltaY: number) => wheel?.({ deltaMode, deltaY } as WheelEvent);
  return { em, calls, canvas, mount, wrapper, factory, options: () => created, wheelBy, key: () => key, swallow };
}

describe("the adapter's workarounds", () => {
  test("scrollback is a fixed byte budget; the font is a system stack", () => {
    const { options } = setup();
    expect(options()).toMatchObject({ scrollback: SCROLLBACK_BYTES, fontFamily: FONT_FAMILY, cols: 80, rows: 24 });
    expect(SCROLLBACK_BYTES).toBe(1_000_000);
  });

  test("open() takes no focus: both its calls are suppressed, and focus works after", () => {
    const { calls, em } = setup();
    expect(calls.slice(0, 2)).toEqual(["loadAddon", "open"]);
    expect(calls).not.toContain("focus");
    em.focus();
    expect(calls.at(-1)).toBe("focus");
  });

  test("the size is only proposed, clamped to the contract, never applied locally", () => {
    const { em, calls } = setup({ cols: 900, rows: 0 });
    expect(em.proposeSize()).toEqual({ cols: 512, rows: 1 });
    expect(calls.filter((c) => c.startsWith("resize"))).toEqual([]);
    // A zero-size element proposes nothing.
    expect(setup(null).em.proposeSize()).toBeUndefined();
    expect(clampSize({ cols: 1, rows: 300 })).toEqual({ cols: 2, rows: 256 });
  });

  test("reset points the selection at the new WASM terminal, then clears it", () => {
    const { em, calls } = setup();
    em.reset();
    expect(calls.slice(-2)).toEqual(["reset", "clearSelection on live terminal"]);
  });

  test("dispose frees the canvas bitmap first and removes the read handle", () => {
    const { em, calls, canvas, mount } = setup();
    expect(typeof (mount as unknown as Record<symbol, unknown>)[READ_HANDLE]).toBe("function");
    em.dispose();
    expect(calls.slice(-2)).toEqual(["dispose", "canvas at dispose 0x0"]);
    expect({ width: canvas.width, height: canvas.height }).toEqual({ width: 0, height: 0 });
    expect((mount as unknown as Record<symbol, unknown>)[READ_HANDLE]).toBeUndefined();
  });

  test("the wheel scrolls whole lines and claims every event (no alternate-screen arrows)", () => {
    const { calls, wheelBy } = setup();
    const claimed = [wheelBy(0, 15), wheelBy(0, 15), wheelBy(0, 30), wheelBy(1, 2.6), wheelBy(2, -1), wheelBy(0, 1)];
    expect(claimed).toEqual([true, true, true, true, true, true]);
    expect(calls.filter((c) => c.startsWith("scroll"))).toEqual(["scroll 1", "scroll 2", "scroll 3", "scroll -24"]);
  });

  test("each terminal gets a fresh mount element (0.4.0 leaves its wheel listener on the old one)", () => {
    const { wrapper, mount, factory } = setup();
    createEmulator(wrapper, {} as Ghostty, () => false, factory);
    expect(wrapper.children).toHaveLength(1);
    expect(wrapper.firstElementChild).not.toBe(mount);
    expect(mount.isConnected).toBe(false);
  });

  test("a terminal that fails to open is disposed and leaves no mount", () => {
    const wrapper = document.createElement("div");
    const calls: string[] = [];
    const factory: GhosttyFactory = {
      createTerminal: () =>
        ({
          loadAddon: () => {},
          open: () => {
            throw new Error("no canvas");
          },
          dispose: () => calls.push("dispose"),
        }) as unknown as GhosttyTerminal,
      createFitAddon: () => ({ proposeDimensions: () => undefined }) as never,
    };
    expect(() => createEmulator(wrapper, {} as Ghostty, () => false, factory)).toThrow("no canvas");
    expect(wrapper.children).toHaveLength(0);
    expect(calls).toEqual(["dispose"]);
  });

  test("a throw after open() removes the document listeners open() added", () => {
    const wrapper = document.createElement("div");
    let downs = 0;
    const factory: GhosttyFactory = {
      createTerminal: () =>
        ({
          loadAddon: () => {},
          open: () => document.addEventListener("mousedown", () => downs++),
          attachCustomWheelEventHandler: () => {},
          attachCustomKeyEventHandler: () => {
            throw new Error("no key hook");
          },
          dispose: () => {},
        }) as unknown as GhosttyTerminal,
      createFitAddon: () => ({ proposeDimensions: () => undefined }) as never,
    };
    expect(() => createEmulator(wrapper, {} as Ghostty, () => false, factory)).toThrow("no key hook");
    document.dispatchEvent(new MouseEvent("mousedown"));
    expect(downs).toBe(0);
  });

  test("keydowns pass the IME guard", () => {
    const { key, swallow } = setup();
    const e = new KeyboardEvent("keydown", { key: "Enter" });
    expect(key()?.(e)).toBe(true);
    expect(swallow).toHaveBeenCalledWith(e);
  });

  test("the read handle returns copies", () => {
    const { mount } = setup();
    const read = (mount as unknown as Record<symbol, () => ScreenRead>)[READ_HANDLE]!;
    const a = read();
    a.grid.push(["x"]);
    expect(read().grid).not.toContain(a.grid.at(-1));
    expect(a.kittyFlags).toBeNull();
  });

  test("the WASM loads once per page, a failure included", async () => {
    const load = vi.fn(() => Promise.reject(new Error("no wasm")));
    const first = loadGhostty(load);
    await expect(first).rejects.toThrow("no wasm");
    await expect(loadGhostty(load)).rejects.toThrow("no wasm");
    expect(load).toHaveBeenCalledTimes(1);
  });
});

const WASM_BYTES = readFileSync(createRequire(import.meta.url).resolve("ghostty-web/ghostty-vt.wasm"));

/** Ghostty from the package's own WASM file, through Chaldea's loader and a fake fetch. */
async function realGhostty(): Promise<Ghostty> {
  return await fetchGhostty(async () => new Response(WASM_BYTES));
}

describe("the WASM fetch", () => {
  test("follows W1's request policy: no cookie, no redirect, no referrer, a deadline", async () => {
    let seen: RequestInit | undefined;
    await fetchGhostty(async (_input, init) => {
      seen = init;
      return new Response(WASM_BYTES);
    });
    expect(seen).toMatchObject({ ...REQUEST_POLICY, method: "GET" });
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });

  test("a non-2xx answer is a load failure", async () => {
    await expect(fetchGhostty(async () => new Response("", { status: 404 }))).rejects.toThrow("status 404");
  });
});

/**
 * A 2D context that accepts every call, so the real terminal opens in jsdom (which has no
 * canvas backend), and the document listeners alive now.
 */
function realDom() {
  const store: Record<PropertyKey, unknown> = {};
  const metrics = { width: 8, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3, fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 3 };
  const ctx = new Proxy(store, {
    get: (o, k) => (k in o ? o[k] : k === "measureText" ? () => metrics : k === "getImageData" ? () => ({ data: new Uint8ClampedArray(4) }) : () => undefined),
    set: (o, k, v) => {
      o[k] = v;
      return true;
    },
  });
  const proto = HTMLCanvasElement.prototype as unknown as { getContext: unknown };
  const getContext = proto.getContext;
  proto.getContext = () => ctx;
  const live = new Set<string>();
  const ids = new WeakMap<object, number>();
  let next = 0;
  const key = (type: string, l: EventListenerOrEventListenerObject, o?: boolean | EventListenerOptions) =>
    `${type}#${ids.get(l) ?? (ids.set(l, ++next), next)}#${typeof o === "boolean" ? o : (o?.capture ?? false)}`;
  const add = Document.prototype.addEventListener;
  const remove = Document.prototype.removeEventListener;
  document.addEventListener = function (this: Document, type: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
    if (l) live.add(key(type, l, o));
    add.call(this, type, l as EventListenerOrEventListenerObject, o);
  } as typeof add;
  document.removeEventListener = function (this: Document, type: string, l: EventListenerOrEventListenerObject | null, o?: boolean | EventListenerOptions) {
    if (l) live.delete(key(type, l, o));
    remove.call(this, type, l as EventListenerOrEventListenerObject, o);
  } as typeof remove;
  const restore = () => {
    proto.getContext = getContext;
    delete (document as { addEventListener?: unknown }).addEventListener;
    delete (document as { removeEventListener?: unknown }).removeEventListener;
  };
  return { live, restore };
}

describe("the real emulator's teardown", () => {
  test("dispose removes the document listeners open() added, mousedown and mouseup included", async () => {
    const ghostty = await realGhostty();
    const dom = realDom();
    try {
      const wrapper = document.createElement("div");
      document.body.append(wrapper);
      const em = createEmulator(wrapper, ghostty, () => false);
      expect([...dom.live].map((k) => k.split("#")[0])).toEqual(expect.arrayContaining(["mousedown", "mouseup"]));
      em.write("hi");
      em.dispose();
      expect(dom.live.size).toBe(0);
    } finally {
      dom.restore();
    }
  });

  test("a throw in onContainerResize (no ResizeObserver) releases everything acquired so far", async () => {
    const ghostty = await realGhostty();
    const dom = realDom();
    try {
      expect(typeof globalThis.ResizeObserver).toBe("undefined");
      const subscribed = new Set<() => void>();
      let fetched = 0;
      const ctl = new AttachController("00000000-0000-4000-8000-000000000001", {
        fetch: async () => {
          fetched++;
          return new Response("{}");
        },
        openSocket: () => {
          throw new Error("no socket expected");
        },
        socketUrl: (p) => p,
        credential: {
          generation: () => "g1",
          token: () => "tok",
          subscribe: (l) => {
            subscribed.add(l);
            return () => subscribed.delete(l);
          },
          unauthorized: () => {},
        },
        latches: new Latches(),
        loadGhostty: async () => ghostty,
        createEmulator: (w, g, s) => createEmulator(w, g, s),
        pasteId: () => "p1",
      });
      const wrapper = document.createElement("div");
      document.body.append(wrapper);
      ctl.start(wrapper, { generation: "g1", exit: () => {}, hint: "hint" });
      await new Promise((ok) => setTimeout(ok, 0));
      expect(ctl.getState().phase).toBe("load_failed");
      expect(dom.live.size).toBe(0);
      expect(subscribed.size).toBe(0);
      expect(wrapper.querySelector("canvas")).toBeNull();
      expect(fetched).toBe(0);
      // The wrapper's capture listeners are gone: a paste reaches its target untouched.
      const e = new Event("paste", { bubbles: true, cancelable: true });
      wrapper.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(false);
    } finally {
      dom.restore();
    }
  });
});

describe("attach.initial", () => {
  test("replaying attached gives the emulator the daemon's cells, cursor, and modes", async () => {
    const g = await realGhostty();
    const grid = [
      ["日", "", "本", "", " ", "🎌", "", " ", "が", "", " ", "é"],
      [],
      ["a", "b", " ", "c"],
    ];
    const m: Attached = {
      type: "attached",
      thread_id: "t",
      launch_id: "l",
      cols: 20,
      rows: 5,
      cursor: { row: 2, col: 4, visible: false },
      modes: { bracketed_paste: true, alt_screen: true, show_cursor: false, app_cursor: true, app_keypad: true, kitty_flags: 5 },
      grid,
    };
    const t = g.createTerminal(m.cols, m.rows);
    t.write(attachedBytes(m));
    const rows: string[][] = [];
    for (let y = 0; y < m.rows; y++) {
      const line = t.getLine(y) ?? [];
      const cells = line.map((c, x) =>
        c.width === 0 ? "" : c.grapheme_len > 0 ? t.getGraphemeString(y, x) : c.codepoint === 0 ? " " : String.fromCodePoint(c.codepoint),
      );
      while (cells.at(-1) === " ") cells.pop();
      rows.push(cells);
    }
    expect(rows.slice(0, 3)).toEqual(grid);
    const cur = t.getCursor();
    expect({ row: cur.y, col: cur.x, visible: Boolean(cur.visible) }).toEqual({ row: 2, col: 4, visible: false });
    expect([t.isAlternateScreen(), t.getMode(2004), t.getMode(25), t.getMode(1), t.getMode(66)]).toEqual([
      true,
      true,
      false,
      true,
      true,
    ]);
    // ghostty-web 0.4.0 answers no Kitty flags query locally, so only the replayed bytes are
    // asserted; the applied flags are unverified.
    t.write("\x1b[?u");
    expect(t.readResponse()).toBeNull();
    expect(attachedBytes(m).endsWith("\x1b[=5;1u")).toBe(true);
    t.free();
  });

  test("the replay order: alternate screen first, rows by position, then cursor and modes", () => {
    const m: Attached = {
      type: "attached",
      thread_id: "t",
      launch_id: "l",
      cols: 4,
      rows: 2,
      cursor: { row: 0, col: 1, visible: true },
      modes: { bracketed_paste: false, alt_screen: false, show_cursor: true, app_cursor: false, app_keypad: false, kitty_flags: 0 },
      grid: [["x"], ["y", "z"]],
    };
    expect(attachedBytes(m)).toBe("\x1b[1;1Hx\x1b[2;1Hyz\x1b[1;2H");
    expect(attachedBytes({ ...m, grid: null })).toBe("\x1b[1;2H");
  });
});
