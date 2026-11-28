// The terminal view's emulator-reading rows (docs/design/t2-terminal.md §6.3), on the test
// build (§6.0; the release artifact has no read handle): T2-7 `initial_screen`,
// `redraw_fresh_attach`; T2-9 `dsr_no_reply` and the viewport fixture; T2-13
// `screen_changes_state_fixed`. FakeCli `echo` draws the screens through `@fake` lines.

import type { Page } from "@playwright/test";

import { echoOf, expect, openGate, openThread, SILENCE_MS, test, untilShown } from "./harness";
import {
  attachTap,
  drawn,
  openTerminal,
  pointAtTerminal,
  operate,
  readScreen,
  redrawButton,
  screenText,
  tapTerminal,
  untilScreen,
  view,
} from "./terminal";

test.use({ testBuild: true });

test("initial_screen", async ({ daemon, reports, page }) => {
  // CJK, a wide emoji, decomposed text, the alternate screen, and every mode FakeCli can set.
  const { thread } = await drawn(daemon, reports, "alt cjk modes");
  const tap = await attachTap(page);
  await openThread(page, daemon, thread);
  await openTerminal(page);
  const attached = tap.server.find((f) => f.kind === "text" && f.msg.type === "attached");
  expect(attached?.kind).toBe("text");
  const m = (attached as { msg: Record<string, unknown> }).msg as {
    cols: number;
    rows: number;
    cursor: { row: number; col: number };
    grid: string[][] | null;
    modes: Record<string, boolean | number>;
  };
  // The fixture matters: the daemon's screen has each mode away from its default.
  expect(m.modes).toEqual({
    bracketed_paste: true,
    alt_screen: true,
    show_cursor: false,
    app_cursor: true,
    app_keypad: true,
    kitty_flags: 5,
  });
  expect(m.grid).not.toBeNull();
  const s = (await readScreen(page))!;
  // The emulator's own cells (ghostty-web recomputes widths), cursor, and modes.
  // Trailing blanks and blank rows dropped: the first resize then sizes the emulator to the
  // view (`size`), which keeps the rows written.
  const trim = (g: string[][]) => {
    const rows = g.map((r) => {
      const c = [...r];
      while (c.at(-1) === " ") c.pop();
      return c;
    });
    while (rows.length > 0 && rows.at(-1)!.length === 0) rows.pop();
    return rows;
  };
  expect(trim(m.grid!).length).toBeGreaterThan(1);
  expect(trim(s.grid)).toEqual(trim(m.grid!));
  expect(s.grid.map((r) => r.join("")).join("\n")).toContain("日本語の画面 🎌 が é");
  expect(s.cursor).toEqual({ row: m.cursor.row, col: m.cursor.col, visible: false });
  expect(s.modes).toEqual({ bracketed_paste: true, alt_screen: true, show_cursor: false, app_cursor: true, app_keypad: true });
  // No local query for the Kitty flags in ghostty-web 0.4.0: only the replayed bytes.
  expect(s.kittyFlags).toBeNull();
  expect(s.replay.endsWith("\x1b[=5;1u")).toBe(true);
  // Then exactly one resize, before any input.
  const fromPage = tap.client.filter((f) => f.socket === 0);
  expect(fromPage).toHaveLength(1);
  expect(fromPage[0]).toMatchObject({ kind: "text", msg: { type: "resize" } });
});

test("redraw_fresh_attach", async ({ daemon, page }) => {
  const tap = await attachTap(page);
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  await openTerminal(page);
  const resizes = (socket: number) => tap.client.filter((f) => f.socket === socket);
  expect(resizes(0)).toHaveLength(1);
  // Redraw at the same size: a new socket, which still sends its one resize.
  await redrawButton(page).click();
  await expect.poll(() => tap.opened()).toBe(2);
  await expect(view(page)).toHaveAttribute("data-phase", "live");
  await expect.poll(() => resizes(1).length).toBe(1);
  expect(resizes(1)[0]).toEqual({ ...resizes(0)[0], socket: 1 });

  // A degraded attach: `grid: null`, then a failed resize at another size.
  tap.rewrite = (m, socket) => (socket === 2 && m.type === "attached" ? { ...m, grid: null } : m);
  await redrawButton(page).click();
  await expect.poll(() => tap.opened()).toBe(3);
  await expect(view(page)).toHaveAttribute("data-phase", "live");
  await expect(view(page).locator("[data-terminal-status]")).toContainText("the screen may be incomplete");
  tap.inject(2, { type: "size", cols: 50, rows: 10, ok: false });
  await expect.poll(async () => {
    const s = await readScreen(page);
    return s && { cols: s.cols, rows: s.rows };
  }).toEqual({ cols: 50, rows: 10 });
  await expect(operate(page)).not.toBeChecked();
  await expect(operate(page)).toBeEnabled();
  await expect(redrawButton(page)).toBeEnabled();
});

test("dsr_no_reply", async ({ daemon, reports, page }) => {
  const tap = await attachTap(page);
  const thread = await openGate(daemon);
  const echo = await echoOf(daemon, reports, thread);
  await openThread(page, daemon, thread);
  await openTerminal(page);
  await operate(page).check();
  const sent = tap.client.length;
  // FakeCli writes `ESC[6n` and `ESC[c`, then a marker, which the emulator renders.
  await daemon.chaldea(["send", thread, "@fake dsr"]);
  await untilScreen(page, "DSR-DONE");
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.client.slice(sent), "the page answered a query").toEqual([]);
  // The daemon's VT is the one responder: exactly one DSR and one DA answer reached the CLI.
  const got = echo.input().toString("latin1");
  expect(got.match(/\x1b\[\d+;\d+R/g) ?? []).toHaveLength(1);
  expect(got.match(/\x1b\[\?[\d;]*c/g) ?? []).toHaveLength(1);

  // Still operating, on the alternate screen: a wheel over the view sends no input frame.
  await tapTerminal(page);
  await page.keyboard.type("@fake alt");
  await page.keyboard.press("Enter");
  await untilScreen(page, "ALT-SCREEN");
  expect((await readScreen(page))!.modes.alt_screen).toBe(true);
  const typed = tap.inputs().length;
  await pointAtTerminal(page);
  await page.mouse.wheel(0, -300);
  await page.mouse.wheel(0, 300);
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs().slice(typed), "the wheel sent input").toEqual([]);
});

test("wheel_scrolls_whole_lines", async ({ daemon, page }) => {
  // The main screen with known scrollback: the wheel moves the viewport by whole lines.
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  await openTerminal(page);
  await daemon.chaldea(["send", thread, "@fake scroll"]);
  await untilScreen(page, "LINE-199");
  const before = (await readScreen(page))!;
  expect(before.scrollback).toBeGreaterThan(0);
  expect(before.viewportY).toBe(0);
  await pointAtTerminal(page);
  await page.mouse.wheel(0, -137);
  await expect.poll(async () => (await readScreen(page))!.viewportY).toBeGreaterThan(0);
  const y = (await readScreen(page))!.viewportY;
  expect(Number.isInteger(y), `viewportY ${y}`).toBe(true);
});

/**
 * Records, in the page, the timeline's last `#<seq>` at each new-event count the status bar
 * announces (`window.__announcedThrough`). The count lands `ANNOUNCE_MS` (StatusBar.tsx) after
 * the last live append it counts, and its text is part of what the page shows.
 */
async function recordAnnounced(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __announcedThrough: number };
    w.__announcedThrough = 0;
    const region = document.querySelector("span.sr-only[role=status]");
    if (region === null) throw new Error("the status bar's announcement region is not mounted");
    new MutationObserver(() => {
      if (!/\d+ new events?\./.test(region.textContent ?? "")) return;
      const seqs = document.querySelectorAll("main ol > li p:first-child > span:first-child");
      w.__announcedThrough = Number(seqs[seqs.length - 1]?.textContent?.replace(/^#/, "") ?? 0);
    }).observe(region, { childList: true, subtree: true, characterData: true });
  });
}

test("screen_changes_state_fixed", async ({ daemon, page }) => {
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  await openTerminal(page);
  await recordAnnounced(page);
  await daemon.chaldea(["send", thread, "@fake ticker"]);
  await untilScreen(page, "TICK-2");
  // The send's last event is the turn going running, after the input's ack.
  await daemon.waitInputs(thread, (is) => is[0]?.state === "acked");
  const sent = await daemon.waitEvents(thread, (es) =>
    es.some((e) => e.kind === "status_changed" && e.payload.field === "turn_state" && e.payload.to === "running"),
  );
  const events = sent.length;
  const head = sent.at(-1)!.seq;
  // Everything the page shows outside the terminal view: the list, actions, inputs, composer,
  // banner, and timeline (the sync and command state as rendered).
  const outside = () =>
    page.evaluate(() => {
      const clone = document.body.cloneNode(true) as HTMLElement;
      clone.querySelector('section[aria-label="Terminal view"]')?.remove();
      return clone.innerText;
    });
  // The page settled on those events: they are rendered, and the status bar has announced
  // them (live appends, so their count is announced once the debounce ends).
  await untilShown(page, head);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __announcedThrough: number }).__announcedThrough), {
      message: `the status bar never announced the events through #${head}`,
    })
    .toBe(head);
  const before = await outside();
  await untilScreen(page, "TICK-30");
  expect(await outside()).toBe(before);
  // The output made no event either.
  expect((await daemon.events(thread)).length).toBe(events);
  expect(await screenText(page)).toContain("TICK-30");
});
