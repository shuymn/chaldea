// The terminal view's end-to-end helpers (docs/design/t2-terminal.md §6.3 "Plan layer"): the
// attach socket observed (and, where a test needs it, held or rewritten) through
// `page.routeWebSocket` with `connectToServer`; the emulator read through the test build's
// handle; and the view's controls.

import type { Page, WebSocketRoute } from "@playwright/test";

import type { ScreenRead } from "../src/terminal/ghostty";
import type { Daemon } from "./daemon";
import { echoOf, expect } from "./harness";
import type { Reports, Stream } from "./reports";

/** A thread whose CLI ran `@fake <words>` (its first prompt), each word known and written. */
export async function drawn(daemon: Daemon, reports: Reports, words: string) {
  const { thread } = await daemon.spawnThread({ prompt: `@fake ${words}` });
  const echo = await echoOf(daemon, reports, thread);
  await expect.poll(() => echo.directives(), { message: "the CLI never ran the directives" }).toEqual(words.split(" "));
  return { thread, echo };
}

/** One frame on an attach socket: text frames parsed, binary frames as bytes. */
export type Frame =
  | { readonly socket: number; readonly kind: "text"; readonly msg: Record<string, unknown> }
  | { readonly socket: number; readonly kind: "binary"; readonly data: Buffer };

/** What a server text frame becomes: passed on (possibly rewritten), dropped, or held until the promise. */
export type Rewrite = (msg: Record<string, unknown>, socket: number) => Record<string, unknown> | "drop" | Promise<Record<string, unknown> | "drop">;

export interface AttachTap {
  /** Frames the page sent, every socket, in order. */
  readonly client: Frame[];
  /** Frames the daemon sent, as the page received them. */
  readonly server: Frame[];
  /** Attach sockets the page opened so far. */
  opened(): number;
  /** The sockets the page itself closed. */
  readonly closedByPage: number[];
  /** Server text frames pass through this, if set. */
  rewrite: Rewrite | null;
  /** Sends `msg` to the page on socket `socket` as if the daemon had. */
  inject(socket: number, msg: Record<string, unknown>): void;
  /** Sends binary input to the daemon on socket `socket` as if the page had typed it. */
  type(socket: number, text: string): void;
  /** The page's non-resize frames (typed bytes, pastes) on `socket`, or on every socket. */
  inputs(socket?: number): Frame[];
}

export async function attachTap(page: Page): Promise<AttachTap> {
  const routes: WebSocketRoute[] = [];
  const servers: WebSocketRoute[] = [];
  const tap: AttachTap = {
    client: [],
    server: [],
    opened: () => routes.length,
    closedByPage: [],
    rewrite: null,
    inject: (socket, msg) => {
      tap.server.push({ socket, kind: "text", msg });
      routes[socket]?.send(JSON.stringify(msg));
    },
    type: (socket, text) => servers[socket]?.send(Buffer.from(text, "utf8")),
    inputs: (socket) =>
      tap.client.filter(
        (f) => (socket === undefined || f.socket === socket) && !(f.kind === "text" && f.msg.type === "resize"),
      ),
  };
  await page.routeWebSocket(/\/api\/attach\//, (ws) => {
    const socket = routes.length;
    routes.push(ws);
    const server = ws.connectToServer();
    servers.push(server);
    // Setting the handler stops the default forwarding: close the daemon's side too.
    ws.onClose((code, reason) => {
      tap.closedByPage.push(socket);
      void server.close(code === undefined || code === 1005 ? undefined : { code, ...(reason === undefined ? {} : { reason }) });
    });
    ws.onMessage((m) => {
      tap.client.push(
        typeof m === "string"
          ? { socket, kind: "text", msg: JSON.parse(m) as Record<string, unknown> }
          : { socket, kind: "binary", data: Buffer.from(m) },
      );
      server.send(m);
    });
    server.onMessage(async (m) => {
      if (typeof m !== "string") {
        tap.server.push({ socket, kind: "binary", data: Buffer.from(m) });
        ws.send(m);
        return;
      }
      const msg = JSON.parse(m) as Record<string, unknown>;
      const out = tap.rewrite === null ? msg : await tap.rewrite(msg, socket);
      if (out === "drop") return;
      tap.server.push({ socket, kind: "text", msg: out });
      ws.send(out === msg ? m : JSON.stringify(out));
    });
  });
  return tap;
}

/** The terminal view's section. */
export const view = (page: Page) => page.getByRole("region", { name: "Terminal view" });
export const operate = (page: Page) => view(page).getByLabel("Operate");
export const redrawButton = (page: Page) => view(page).getByRole("button", { name: "Redraw" });
export const continueButton = (page: Page) => view(page).getByRole("button", { name: "Continue" });

/** The selected thread's terminal button ("Open terminal" / "Close terminal"). */
export const terminalButton = (page: Page) => page.getByRole("button", { name: /^(Open|Close) terminal$/ });

/** The selected thread's terminal surface (thread actions, the terminal disclosure, Events). */
export const terminalSurface = (page: Page) => page.locator('[data-surface="terminal"]');

/** Shows the selected thread's terminal surface through the conversation's "Terminal" button. */
export async function enterTerminal(page: Page): Promise<void> {
  if ((await terminalSurface(page).count()) === 0) await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect(terminalSurface(page)).toBeVisible();
}

/** Enters the terminal surface, opens the selected thread's terminal, and waits until the view is attached. */
export async function openTerminal(page: Page): Promise<void> {
  await enterTerminal(page);
  await terminalButton(page).click();
  await expect(view(page)).toHaveAttribute("data-phase", "live", { timeout: 20_000 });
}

export const readScreen = (page: Page) =>
  page.evaluate(() => {
    const m = document.querySelector(".terminal-mount") as (Element & Record<symbol, unknown>) | null;
    const f = m?.[Symbol.for("chaldea.terminal")];
    return typeof f === "function" ? (f() as unknown) : null;
  }) as Promise<ScreenRead | null>;

/** The screen's text, one string per row. */
export async function screenText(page: Page): Promise<string> {
  const s = await readScreen(page);
  return s === null ? "" : s.grid.map((r) => r.join("")).join("\n");
}

/** Waits until the emulator shows `text`. */
export async function untilScreen(page: Page, text: string): Promise<void> {
  await expect.poll(() => screenText(page), { message: `the screen never showed ${text}`, timeout: 20_000 }).toContain(text);
}

/**
 * A paste on the terminal as the browser would dispatch it: on its hidden textarea, or on its
 * mount element (where ghostty-web's input handler also listens).
 */
export async function pasteInto(page: Page, text: string, on: "textarea" | "mount" = "textarea"): Promise<void> {
  await page.evaluate(
    ({ text, on }) => {
      const target = document.querySelector(on === "textarea" ? ".terminal-mount textarea" : ".terminal-mount");
      if (target === null) throw new Error(`no ${on} to paste on`);
      const e = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(e, "clipboardData", { value: { getData: (t: string) => (t === "text/plain" ? text : "") } });
      target.dispatchEvent(e);
    },
    { text, on },
  );
}

/** Focuses the terminal as a tap would (ghostty-web focuses its textarea on mousedown). */
export async function tapTerminal(page: Page): Promise<void> {
  await page.locator(".terminal-mount canvas").click({ position: { x: 5, y: 5 } });
}

/**
 * Puts the mouse over the visible part of the terminal's canvas (scrolled into view first;
 * at 390 px the view starts below the fold), checking the canvas is what is under it.
 */
export async function pointAtTerminal(page: Page): Promise<void> {
  const canvas = page.locator(".terminal-mount canvas");
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  const vp = page.viewportSize()!;
  const x = (Math.max(box.x, 0) + Math.min(box.x + box.width, vp.width)) / 2;
  const y = (Math.max(box.y, 0) + Math.min(box.y + box.height, vp.height)) / 2;
  const hit = await page.evaluate(({ x, y }) => (document.elementFromPoint(x, y)?.closest(".terminal-mount") ?? null) !== null, { x, y });
  expect(hit, `the terminal is not under (${x}, ${y})`).toBe(true);
  await page.mouse.move(x, y);
}

/** The latch as the view shows it. */
export const latchOf = (page: Page) => view(page).getAttribute("data-latch");

/** The bytes sent as binary frames (typed keys, IME commits), as text. */
export const typedText = (frames: Frame[]) =>
  frames.flatMap((f) => (f.kind === "binary" ? [f.data.toString("utf8")] : [])).join("");

/** What the CLI read, as text. */
export const received = (echo: Stream) => echo.input().toString("utf8");

/** Turns Operate on and focuses the terminal. */
export async function operating(page: Page): Promise<void> {
  await operate(page).check();
  await expect(operate(page)).toBeChecked();
  await tapTerminal(page);
}

/** Holds every request `pattern` matches until `release()`; `requested` resolves at the first. */
export async function holdRequests(page: Page, pattern: RegExp) {
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(pattern, async (route) => {
    requested.resolve();
    await release.promise;
    await route.continue();
  });
  return { requested: requested.promise, release: () => release.resolve() };
}
