// The terminal view on the release artifact (docs/design/t2-terminal.md §4, §6.3): T2-5
// `lazy_load`, `wasm_failure`; T2-6 `read_only_writes_nothing`; T2-8 `paste_one_frame`; T2-10
// `paste_then_enter`, `split_typing`, `pending_held_continue`, `lost_reply_redraw`; T2-12
// `late_ticket`, `hide_show_keeps_other`, `credential_change`, `ended`, `pagehide`, two tabs;
// T2-15 `layout_390`, `terminal_ime_enter`, `request_policy_open`; and `failed_resize_operating`,
// `repair_while_loading`, `close_while_loading`, `refused_key_repeat`, `tab_traversal`,
// `wasm_request_policy`, `wasm_redirect_refused`, `composition_focus_reset`,
// `document_listeners_released`, `exit_key_composition`, `close_before_ticket`, `stale_composition_redraw`, `redraw_while_closed`. What the CLI received comes
// from FakeCli's report (e2e/reports.ts); frames from the routed attach socket.

import type { Browser, Page, Request, Route } from "@playwright/test";

import { COMPOSITION_WINDOW_MS } from "../src/ui/keys";
import { clickRow, composer, Daemon, deadline, echoOf, expect, openGate, openLink, openThread, REPLY_MS, SILENCE_MS, selectThread, test } from "./harness";
import {
  attachTap,
  continueButton,
  drawn,
  type Frame,
  holdRequests,
  enterTerminal,
  latchOf,
  openTerminal,
  operate,
  operating,
  pasteInto,
  pointAtTerminal,
  received,
  redrawButton,
  tapTerminal,
  terminalButton,
  typedText,
  view,
} from "./terminal";

const PASTE_ON = "\x1b[200~";
const PASTE_OFF = "\x1b[201~";

/** The `paste_id` of a client `paste` frame. */
const pasteIdOf = (f: Frame | undefined) => (f?.kind === "text" ? String(f.msg.paste_id) : "");

/** Holds the attach-ticket POSTs (other tickets pass) in `held`; `asked` resolves at the first. */
async function holdAttachTickets(page: Page) {
  const held: Route[] = [];
  const asked = Promise.withResolvers<void>();
  await page.route("**/api/ws-ticket", async (route) => {
    if (!String(route.request().postData()).includes("attach:")) return route.continue();
    held.push(route);
    asked.resolve();
  });
  return { held, asked: asked.promise };
}

/** A thread ready for input, the page on it with its terminal view attached. */
async function attached(daemon: Daemon, page: Page) {
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  await openTerminal(page);
  return thread;
}

test("lazy_load", async ({ daemon, page }) => {
  const assets: string[] = [];
  page.on("request", (r) => {
    const p = new URL(r.url()).pathname;
    if (p.startsWith("/assets/")) assets.push(p);
  });
  const terminalAsset = (p: string) => /\/assets\/(TerminalView-.*\.js|ghostty-vt-.*\.wasm)$/.test(p);
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  // First paint, the thread selected and live: neither the chunk nor the WASM.
  await page.waitForTimeout(SILENCE_MS);
  expect(assets.filter(terminalAsset)).toEqual([]);
  await openTerminal(page);
  expect(assets.filter((p) => p.endsWith(".wasm"))).toHaveLength(1);
  expect(assets.filter((p) => /TerminalView-.*\.js$/.test(p))).toHaveLength(1);
  // The release artifact carries no emulator read handle (a test-build define).
  const handle = await page.evaluate(() => {
    const m = document.querySelector(".terminal-mount") as (Element & Record<symbol, unknown>) | null;
    return m === null ? "no mount" : typeof m[Symbol.for("chaldea.terminal")];
  });
  expect(handle).toBe("undefined");
  // Once per page: hiding, showing, and a Redraw load nothing again.
  await terminalButton(page).click();
  await terminalButton(page).click();
  await redrawButton(page).click();
  await expect(view(page)).toHaveAttribute("data-phase", "live");
  expect(assets.filter(terminalAsset)).toHaveLength(2);
});

for (const failing of ["chunk", "wasm"] as const) {
  test(`wasm_failure (${failing})`, async ({ daemon, page }) => {
    const tickets: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/ws-ticket") tickets.push((r.postDataJSON() as { purpose: string }).purpose);
    });
    const pattern = failing === "chunk" ? /\/assets\/TerminalView-.*\.js$/ : /\/assets\/ghostty-vt-.*\.wasm$/;
    let failed = 0;
    await page.route(pattern, async (route) => {
      // Delayed, then failed.
      await new Promise((ok) => setTimeout(ok, 300));
      failed += 1;
      await route.abort("failed");
    });
    const thread = await openGate(daemon);
    await openThread(page, daemon, thread);
    await enterTerminal(page);
    await terminalButton(page).click();
    await expect(page.getByText("The terminal could not load.")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();
    expect(failed).toBe(1);
    await page.waitForTimeout(SILENCE_MS);
    expect(tickets.filter((p) => p.startsWith("attach:"))).toEqual([]);
  });
}

test("read_only_writes_nothing", async ({ daemon, reports, page }) => {
  // On the alternate screen, where ghostty-web would turn a wheel into arrow keys.
  const { thread, echo } = await drawn(daemon, reports, "alt");
  const keyPosts: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/commands/key") keyPosts.push(r.url());
  });
  const tap = await attachTap(page);
  await openThread(page, daemon, thread);
  await openTerminal(page);
  const attachedFrame = tap.server.find((f) => f.kind === "text" && f.msg.type === "attached");
  expect(attachedFrame, "the CLI never reached the alternate screen").toMatchObject({ msg: { modes: { alt_screen: true } } });
  const before = received(echo);
  await expect(operate(page)).not.toBeChecked();
  await tapTerminal(page);
  await page.keyboard.type("typed");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowUp");
  // An IME commit.
  await page.locator(".terminal-mount textarea").evaluate((ta) => {
    ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }));
  });
  await pasteInto(page, "pasted");
  await pointAtTerminal(page);
  await page.mouse.wheel(0, -300);
  await page.mouse.wheel(0, 300);
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toEqual([]);
  expect(tap.client.every((f) => f.kind === "text" && f.msg.type === "resize")).toBe(true);
  expect(keyPosts).toEqual([]);
  expect(received(echo)).toBe(before);
  // The same path writes once Operate is on: the silence above was the view's.
  await operating(page);
  await page.keyboard.type("z");
  await expect.poll(() => received(echo)).toBe(`${before}z`);
  expect(typedText(tap.inputs())).toBe("z");
});

test("paste_one_frame", async ({ daemon, reports, page }) => {
  // 2004 on (FakeCli's start), then a thread whose CLI turned it off.
  const on = await openGate(daemon);
  const { thread: off, echo: offEcho } = await drawn(daemon, reports, "paste-off");
  const tap = await attachTap(page);
  await openThread(page, daemon, on);
  const onEcho = await echoOf(daemon, reports, on);
  await openTerminal(page);
  await operating(page);
  await pasteInto(page, "two\nlines 日本");
  await expect(view(page).locator("[data-notice]")).toHaveText("Pasted.");
  expect(tap.inputs(0)).toHaveLength(1);
  expect(tap.inputs(0)[0]).toMatchObject({ kind: "text", msg: { type: "paste", text: "two\nlines 日本" } });
  const result = tap.server.find((f) => f.socket === 0 && f.kind === "text" && f.msg.type === "paste_result");
  expect(result).toMatchObject({ msg: { outcome: "written", paste_id: pasteIdOf(tap.inputs(0)[0]) } });
  await expect.poll(() => received(onEcho)).toContain(`${PASTE_ON}two\rlines 日本${PASTE_OFF}`);
  // A paste on the mount element is taken the same way.
  await pasteInto(page, "on the mount", "mount");
  await expect.poll(() => tap.inputs(0)).toHaveLength(2);
  expect(tap.inputs(0)[1]).toMatchObject({ kind: "text", msg: { type: "paste", text: "on the mount" } });
  await expect.poll(() => received(onEcho)).toContain(`${PASTE_ON}on the mount${PASTE_OFF}`);

  await selectThread(page, off);
  await openTerminal(page);
  const attachedOff = tap.server.find((f) => f.socket === 1 && f.kind === "text" && f.msg.type === "attached");
  expect(attachedOff).toMatchObject({ msg: { modes: { bracketed_paste: false } } });
  const offBefore = received(offEcho);
  await operating(page);
  await pasteInto(page, "refused");
  await expect(view(page).locator("[data-notice]")).toContainText("bracketed_paste_off");
  expect(tap.inputs(1)).toEqual([expect.objectContaining({ kind: "text", msg: expect.objectContaining({ type: "paste", text: "refused" }) })]);
  expect(tap.client.filter((f) => f.kind === "binary")).toEqual([]);
  await page.waitForTimeout(SILENCE_MS);
  expect(received(offEcho)).toBe(offBefore);
  // The refusal wrote zero bytes and left the latch open: a key arrives next, alone.
  await tapTerminal(page);
  await page.keyboard.type("k");
  await expect.poll(() => received(offEcho)).toBe(`${offBefore}k`);
});

/** Holds the server's `paste_result` frames until `release()`d, in order. */
function holdPasteResults(tap: Awaited<ReturnType<typeof attachTap>>) {
  const held: { msg: Record<string, unknown>; open: (m: Record<string, unknown>) => void }[] = [];
  tap.rewrite = (msg) => {
    if (msg.type !== "paste_result") return msg;
    const g = Promise.withResolvers<Record<string, unknown>>();
    held.push({ msg, open: g.resolve });
    return g.promise;
  };
  return {
    count: () => held.length,
    release: () => {
      for (const h of held.splice(0)) h.open(h.msg);
    },
  };
}

test("paste_then_enter", async ({ daemon, reports, page }) => {
  const tap = await attachTap(page);
  const hold = holdPasteResults(tap);
  const thread = await attached(daemon, page);
  const echo = await echoOf(daemon, reports, thread);
  await operating(page);
  await pasteInto(page, "hello ");
  await expect.poll(hold.count).toBe(1);
  await expect.poll(() => latchOf(page)).toBe("busy");
  // Enter before `paste_result`: refused, and the latch holds.
  await page.keyboard.press("Enter");
  await expect.poll(() => latchOf(page)).toBe("held");
  // Continue waits for the held paste's reply: an early press does nothing.
  await expect(continueButton(page)).toBeDisabled();
  await continueButton(page).click({ force: true });
  expect(await latchOf(page)).toBe("held");
  hold.release();
  await expect(view(page).locator("[data-notice]")).toHaveText("Pasted.");
  // `written` makes Continue available and keeps the latch held.
  await expect(continueButton(page)).toBeEnabled();
  expect(await latchOf(page)).toBe("held");
  await expect.poll(() => received(echo)).toContain(`${PASTE_ON}hello ${PASTE_OFF}`);
  await page.waitForTimeout(SILENCE_MS);
  expect(received(echo)).not.toContain("\r");
  expect(tap.inputs()).toHaveLength(1);
  // Continue writes nothing; a fresh Enter is admitted.
  await continueButton(page).click();
  await expect.poll(() => latchOf(page)).toBe("open");
  await expect(continueButton(page)).toHaveCount(0);
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toHaveLength(1);
  await tapTerminal(page);
  await page.keyboard.press("Enter");
  await expect.poll(() => typedText(tap.inputs())).toBe("\r");
  await expect.poll(() => received(echo)).toMatch(/\r$/);

  // A late paste_result for the first paste, arriving during a newer one, changes nothing.
  const first = pasteIdOf(tap.inputs()[0]);
  await pasteInto(page, "again");
  await expect.poll(hold.count).toBe(1);
  tap.inject(0, { type: "paste_result", paste_id: first, outcome: "written", bytes_written: 6, reason: null });
  await page.waitForTimeout(SILENCE_MS);
  expect(await latchOf(page)).toBe("busy");
  hold.release();
  await expect.poll(() => latchOf(page)).toBe("open");
});

test("split_typing", async ({ daemon, reports, page }) => {
  const tap = await attachTap(page);
  const hold = holdPasteResults(tap);
  const thread = await attached(daemon, page);
  const echo = await echoOf(daemon, reports, thread);
  await operating(page);
  await pasteInto(page, "hello ");
  await expect.poll(hold.count).toBe(1);
  await page.keyboard.type("wo");
  hold.release();
  await expect(view(page).locator("[data-notice]")).toHaveText("Pasted.");
  await page.keyboard.type("rld");
  await page.keyboard.press("Enter");
  await expect.poll(() => received(echo)).toContain(`${PASTE_ON}hello ${PASTE_OFF}`);
  await page.waitForTimeout(SILENCE_MS);
  // Only the paste: no `rld`, no `wo`, no Enter.
  expect(received(echo).slice(received(echo).indexOf(PASTE_ON))).toBe(`${PASTE_ON}hello ${PASTE_OFF}`);
  expect(tap.inputs()).toHaveLength(1);
  await continueButton(page).click();
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toHaveLength(1);
  // A fresh key after Continue arrives, right after the paste.
  await tapTerminal(page);
  await page.keyboard.type("z");
  await expect.poll(() => received(echo).slice(received(echo).indexOf(PASTE_ON))).toBe(`${PASTE_ON}hello ${PASTE_OFF}z`);
});

test("pending_held_continue", async ({ daemon, reports, page }) => {
  const tap = await attachTap(page);
  // The daemon's reply, rewritten to an unknown outcome.
  tap.rewrite = (m) => (m.type === "paste_result" ? { ...m, outcome: "pending", bytes_written: null, reason: null } : m);
  const thread = await attached(daemon, page);
  const echo = await echoOf(daemon, reports, thread);
  await operating(page);
  await pasteInto(page, "p");
  await expect(view(page).locator("[data-notice]")).toHaveText("Paste outcome unknown: it may still be written.");
  expect(await latchOf(page)).toBe("held");
  await expect(view(page).locator("[data-held]")).toContainText("may still finish");
  await page.keyboard.type("x");
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toHaveLength(1);
  await continueButton(page).click();
  await expect.poll(() => latchOf(page)).toBe("open");
  await page.waitForTimeout(SILENCE_MS);
  // Continue wrote nothing.
  expect(tap.inputs()).toHaveLength(1);
  expect(received(echo)).not.toContain("x");
  await tapTerminal(page);
  await page.keyboard.type("y");
  await expect.poll(() => received(echo)).toMatch(/y$/);
});

test("lost_reply_redraw", async ({ daemon, reports, page }) => {
  const tap = await attachTap(page);
  // The first socket's reply is lost whenever it arrives: it may reach the tap after the echo.
  tap.rewrite = (m, socket) => (socket === 0 && m.type === "paste_result" ? "drop" : m);
  const thread = await attached(daemon, page);
  const echo = await echoOf(daemon, reports, thread);
  await operating(page);
  await pasteInto(page, "lost");
  await expect.poll(() => received(echo)).toContain(`${PASTE_ON}lost${PASTE_OFF}`);
  expect(await latchOf(page)).toBe("busy");
  // Redraw on the same launch: the new attempt starts held, and Operate starts off.
  await redrawButton(page).click();
  await expect.poll(() => tap.opened()).toBe(2);
  await expect(view(page)).toHaveAttribute("data-phase", "live");
  expect(await latchOf(page)).toBe("held");
  await expect(operate(page)).not.toBeChecked();
  await operating(page);
  await page.keyboard.type("x");
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs(1)).toEqual([]);
  await continueButton(page).click();
  await tapTerminal(page);
  await page.keyboard.type("y");
  await expect.poll(() => typedText(tap.inputs(1))).toBe("y");
  await expect.poll(() => received(echo)).toMatch(/y$/);
});

test("late_ticket", async ({ daemon, reports, page }, info) => {
  const a = await openGate(daemon);
  // Under 48rem the list is hidden behind the terminal surface, so the switch goes through
  // the banner: "Answer in terminal" on B's card selects B directly.
  const narrow = info.project.name.endsWith("-390");
  const b = narrow ? (await drawn(daemon, reports, "permission-hold")).thread : await openGate(daemon);
  if (narrow) await daemon.waitEvents(b, (es) => es.some((e) => e.kind === "approval_requested"));
  const { held, asked } = await holdAttachTickets(page);
  const tap = await attachTap(page);
  await openThread(page, daemon, a);
  // Taken before the click, so before the ticket fetch and its own 10 s timeout (src/http.ts)
  // start: the switch and its abort come within 8 s of it, so the abort is the switch's.
  const by = deadline(8_000);
  await enterTerminal(page);
  await terminalButton(page).click();
  await asked;
  await expect(view(page)).toHaveAttribute("data-phase", "connecting");
  // The thread switch ends the attempt while its ticket is out: the ticket request, still
  // pending, is aborted, and the late reply opens nothing.
  const ticket = held[0]!.request();
  const failed: string[] = [];
  let failedAt = Infinity;
  page.on("requestfailed", (r) => {
    if (r !== ticket) return;
    failed.push(r.failure()?.errorText ?? "");
    failedAt = performance.now();
  });
  expect(ticket.existingResponse() === null && ticket.failure() === null, "the ticket request ended before the switch").toBe(true);
  if (narrow) {
    await page.getByRole("region", { name: "Attention" }).getByRole("button", { name: "Answer in terminal" }).click();
    await expect(page.locator(`li[data-thread="${b}"] [aria-current]`)).toHaveCount(1);
  } else {
    await clickRow(page, b, by);
  }
  // Chromium reports `net::ERR_ABORTED`, WebKit `cancelled`.
  await expect.poll(() => failed, { message: "the switch never aborted the ticket request" }).toEqual([expect.stringMatching(/abort|cancel/i)]);
  expect(failedAt < by, "the ticket request failed after the switch's deadline").toBe(true);
  // A's ticket answers late; B's (the banner's Answer opens B's view) stays held.
  await held[0]!.continue().catch(() => {});
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.opened()).toBe(0);
});

/** A second, separately paired page (its own storage: its own generation). */
async function otherPage(browser: Browser, daemon: Daemon, thread: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await openThread(page, daemon, thread);
  return { context, page };
}

test("hide_show_keeps_other", async ({ daemon, page, browser }) => {
  const thread = await attached(daemon, page);
  // Hide A: its attempt ends.
  await terminalButton(page).click();
  const other = await otherPage(browser, daemon, thread);
  try {
    await openTerminal(other.page);
    await operating(other.page);
    // Show A: the last screen, disconnected; no reattach takes B's slot.
    await terminalButton(page).click();
    await expect(view(page)).toHaveAttribute("data-phase", "ended");
    await expect(view(page).locator("[data-terminal-status]")).toHaveText("Disconnected · last screen (hidden)");
    await expect(operate(page)).toBeDisabled();
    await expect(operate(page)).not.toBeChecked();
    await page.waitForTimeout(SILENCE_MS);
    await expect(view(other.page)).toHaveAttribute("data-phase", "live");
    await expect(operate(other.page)).toBeChecked();
    // Only Redraw reattaches, which takes the launch back (4003 for B).
    await redrawButton(page).click();
    await expect(view(page)).toHaveAttribute("data-phase", "live");
    await expect(view(other.page).locator("[data-terminal-status]")).toHaveText(
      "Disconnected · last screen (another view took over)",
    );
    await expect(operate(other.page)).not.toBeChecked();
  } finally {
    await other.context.close();
  }
});

test("credential_change", async ({ daemon, page, context }) => {
  await attached(daemon, page);
  // Re-pairing in another tab commits a new generation.
  const second = await context.newPage();
  await openLink(second, await daemon.pairUrl());
  await expect(view(page).locator("[data-terminal-status]")).toHaveText("Disconnected · last screen (the pairing changed)");
  await expect(operate(page)).toBeDisabled();
  await second.close();
});

test("ended", async ({ daemon, page }) => {
  const thread = await attached(daemon, page);
  await daemon.chaldea(["stop", thread]);
  await expect(view(page).locator("[data-terminal-status]")).toHaveText("Disconnected · last screen (launch ended)", {
    timeout: 45_000,
  });
  await expect(redrawButton(page)).toBeEnabled();
});

test("pagehide", async ({ daemon, page }) => {
  const tap = await attachTap(page);
  await attached(daemon, page);
  // Leaving the page unmounts the view, which closes its socket.
  await page.goto("about:blank");
  await expect.poll(() => tap.closedByPage).toContain(0);
});

test("two_tabs_take_over", async ({ daemon, page, browser }) => {
  const thread = await attached(daemon, page);
  await operating(page);
  const other = await otherPage(browser, daemon, thread);
  try {
    await openTerminal(other.page);
    await expect(view(page).locator("[data-terminal-status]")).toHaveText(
      "Disconnected · last screen (another view took over)",
    );
    await expect(operate(page)).not.toBeChecked();
    await expect(operate(page)).toBeDisabled();
  } finally {
    await other.context.close();
  }
});

test("layout_390", async ({ daemon, reports, page }, info) => {
  test.skip(!info.project.name.endsWith("-390"), "the 390 px projects");
  // An open card with a long one-word preview: the bar's picker shrinks to fit.
  const { thread } = await drawn(daemon, reports, "permission-wide");
  await daemon.waitEvents(thread, (es) => es.some((e) => e.kind === "approval_requested"));
  await openThread(page, daemon, thread);
  await openTerminal(page);
  await operating(page);
  const picker = view(page).getByRole("combobox", { name: "Card" });
  await expect(picker).toBeVisible();
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(fits, "the page scrolls horizontally").toBe(true);
  for (const c of [terminalButton(page), operate(page), redrawButton(page), picker]) {
    await c.scrollIntoViewIfNeeded();
    const b = (await c.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(390);
  }
  // Picked, the card's preview shows beside the bar too, and still nothing scrolls.
  await picker.selectOption({ index: 1 });
  await expect(view(page).locator("[data-bound-card]")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "the page scrolls horizontally").toBe(true);
  // The view's own box fits; a wider host grid scrolls inside it.
  const wrap = (await page.locator(".terminal-wrap").boundingBox())!;
  expect(wrap.x + wrap.width).toBeLessThanOrEqual(390);
});

type How = "inside" | "webkit229" | "window" | "isComposing" | "flag";

/** A synthetic composition on the terminal's textarea (as `ime_sequences` does on the composer). */
function terminalComposition(page: Page, text: string, how: How) {
  return page.locator(".terminal-mount textarea").evaluate(
    async (ta, { text, how }) => {
      const key = (keyCode: number, isComposing: boolean) => {
        const e = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing });
        Object.defineProperty(e, "keyCode", { value: keyCode });
        return ta.dispatchEvent(e);
      };
      const start = () => ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      const end = () => ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: text }));
      switch (how) {
        case "inside":
          start();
          key(229, true);
          end();
          return;
        case "webkit229":
          start();
          end();
          await new Promise((ok) => setTimeout(ok, 80));
          key(229, false);
          return;
        case "window":
          start();
          end();
          key(13, false);
          return;
        case "isComposing":
          key(13, true);
          return;
        case "flag":
          start();
          key(13, false);
          end();
          return;
      }
    },
    { text, how },
  );
}

test("terminal_ime_enter", async ({ daemon, reports, page }) => {
  test.setTimeout(120_000);
  const tap = await attachTap(page);
  const thread = await attached(daemon, page);
  const echo = await echoOf(daemon, reports, thread);
  await operating(page);
  let want = "";
  for (const how of ["inside", "webkit229", "window", "isComposing", "flag"] as const) {
    const text = how === "isComposing" ? "" : `変換${how}`;
    await terminalComposition(page, text, how);
    // The commit arrives once; the guarded Enter sends nothing.
    want += text;
    await page.waitForTimeout(COMPOSITION_WINDOW_MS + SILENCE_MS);
    expect(typedText(tap.inputs()), `${how}: the guarded Enter or the commit`).toBe(want);
    // A later Enter arrives once.
    await page.locator(".terminal-mount textarea").press("Enter");
    want += "\r";
    await expect.poll(() => typedText(tap.inputs()), { message: `${how}: the later Enter` }).toBe(want);
  }
  await expect.poll(() => received(echo)).toContain(want);
});

test("terminal_ime_enter_delayed_load", async ({ daemon, page, browserName }, info) => {
  test.skip(info.project.name.endsWith("-390"), "the composer and the terminal show together from 75rem only");
  // The terminal chunk held while the composer has an active composition: when it loads, the
  // composition goes on and focus stays in the composer.
  const hold = await holdRequests(page, /\/assets\/TerminalView-.*\.js$/);
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  await enterTerminal(page);
  await terminalButton(page).click();
  await hold.requested;
  await composer(page).focus();
  const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
  if (cdp) {
    await cdp.send("Input.imeSetComposition", { text: "にほんご", selectionStart: 4, selectionEnd: 4 });
  } else {
    await composer(page).evaluate((ta) => ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" })));
  }
  hold.release();
  await expect(view(page)).toHaveAttribute("data-phase", "live", { timeout: 20_000 });
  await page.waitForTimeout(SILENCE_MS);
  const focused = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.id ?? "");
  const inComposer = await composer(page).evaluate((ta) => document.activeElement === ta);
  expect(inComposer, `focus moved to ${focused}`).toBe(true);
  if (cdp) {
    await cdp.send("Input.insertText", { text: "日本語" });
    await expect(composer(page)).toHaveValue("日本語");
  }
});

test("request_policy_open", async ({ daemon, reports, page }) => {
  const sent: { method: string; url: string; provisional: boolean; headers: Promise<Record<string, string>> }[] = [];
  const record = (r: Request, provisional: boolean, h: Promise<Record<string, string>>) =>
    sent.push({ method: r.method(), url: r.url(), provisional, headers: h });
  page.on("requestfinished", (r) => record(r, false, r.allHeaders()));
  page.on("requestfailed", (r) => record(r, true, Promise.resolve(r.headers())));
  const started: { method: string; url: string }[] = [];
  const tickets: unknown[] = [];
  page.on("request", (r) => {
    started.push({ method: r.method(), url: r.url() });
    if (new URL(r.url()).pathname === "/api/ws-ticket") tickets.push((r.postDataJSON() as { purpose?: unknown }).purpose);
  });
  const sockets: string[] = [];
  page.on("websocket", (ws) => sockets.push(ws.url()));

  // A thread with an open card, so the key bar sends owner `key` POSTs.
  const { thread } = await drawn(daemon, reports, "permission-hold");
  await daemon.waitEvents(thread, (es) => es.some((e) => e.kind === "approval_requested"));
  await openThread(page, daemon, thread);
  await openTerminal(page);
  await operating(page);
  await page.keyboard.type("k");
  await pasteInto(page, "p");
  await expect(view(page).locator("[data-notice]")).toHaveText("Pasted.");
  await redrawButton(page).click();
  await expect(view(page)).toHaveAttribute("data-phase", "live");
  // A card key from the bar: the only `key` POST, and only from the bar.
  await operating(page);
  // The new attempt asks for a choice: the card is picked (the first after the placeholder).
  await expect(view(page).locator("[data-bar-mode]")).toHaveAttribute("data-bar-mode", "choose");
  await view(page).getByRole("combobox", { name: "Card" }).selectOption({ index: 1 });
  await expect(view(page).locator("[data-bar-mode]")).toHaveAttribute("data-bar-mode", "card");
  await view(page).getByRole("toolbar").getByRole("button", { name: "Enter", exact: true }).click();
  await expect(view(page).locator("[data-card-result]")).toContainText("Card key:");
  await expect(view(page).locator("[data-card-result]")).not.toContainText("sending", { timeout: REPLY_MS });

  // The attach tickets (one per attempt) beside the events ones; nothing else.
  expect(tickets.filter((t) => t === `attach:${thread}`)).toHaveLength(2);
  expect(tickets.every((t) => t === "events" || t === `attach:${thread}`)).toBe(true);
  // One same-origin socket per attempt, its only query the ticket.
  const attach = sockets.filter((s) => new URL(s).pathname.startsWith("/api/attach/"));
  expect(attach).toHaveLength(2);
  for (const s of attach) {
    const u = new URL(s);
    expect(`${u.protocol}//${u.host}${u.pathname}`).toBe(`ws://127.0.0.1:${daemon.port}/api/attach/${thread}`);
    expect([...u.searchParams.keys()]).toEqual(["ticket"]);
  }
  for (const r of started) {
    const u = new URL(r.url);
    expect(u.origin).toBe(daemon.origin);
    expect(u.pathname.endsWith("/screen"), u.pathname).toBe(false);
    if (r.method !== "GET") expect(["/api/pair", "/api/ws-ticket", "/api/commands/key"], `${r.method} ${u.pathname}`).toContain(u.pathname);
    if (r.method === "GET" && u.pathname.startsWith("/api/")) expect(u.pathname).toBe("/api/events");
  }
  // W1's fetch policy on every request, the attach tickets and the terminal's assets included.
  const tokens = new Set<string>();
  for (const r of sent) {
    const u = new URL(r.url);
    const h = await r.headers;
    if (r.provisional) expect(h.referer ?? "").toBe("");
    else expect(h.referer, `Referer on ${r.method} ${u.pathname}`).toBeUndefined();
    if (r.method === "POST") expect(h.origin, `Origin on POST ${u.pathname}`).toBe(daemon.origin);
    if (u.pathname === "/api/pair" || !u.pathname.startsWith("/api/")) {
      expect(h.authorization === undefined, `Authorization on ${u.pathname}`).toBe(true);
    } else {
      const m = /^Bearer (\S+)$/.exec(h.authorization ?? "");
      expect(m !== null, `no Bearer token on ${r.method} ${u.pathname}`).toBe(true);
      if (m?.[1]) tokens.add(m[1]);
    }
  }
  expect(sent.some((r) => /\/assets\/ghostty-vt-.*\.wasm$/.test(r.url))).toBe(true);
  // The bar's one card key, an owner POST under the same policy (checked above).
  expect(started.filter((r) => new URL(r.url).pathname === "/api/commands/key")).toEqual([
    { method: "POST", url: `${daemon.origin}/api/commands/key` },
  ]);
  expect(tokens.size).toBe(1);
  const [token] = [...tokens];
  for (const s of sockets) expect(s.includes(token!), "the token is in a socket URL").toBe(false);
});

test("failed_resize_operating", async ({ daemon, reports, page }) => {
  const tap = await attachTap(page);
  const thread = await attached(daemon, page);
  const echo = await echoOf(daemon, reports, thread);
  await operating(page);
  const at = tap.server.find((f) => f.kind === "text" && f.msg.type === "attached");
  const size = at?.kind === "text" ? { cols: at.msg.cols, rows: at.msg.rows } : { cols: 80, rows: 24 };
  // The host could not apply a resize: Operate turns off, and a key sends nothing.
  tap.inject(0, { type: "size", ...size, ok: false });
  await expect(operate(page)).not.toBeChecked();
  await expect(view(page).locator("[data-terminal-status]")).toContainText("the screen may be incomplete");
  await page.keyboard.type("x");
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toEqual([]);
  // Turned on again, the same key path writes.
  await operating(page);
  await page.keyboard.type("y");
  await expect.poll(() => received(echo)).toMatch(/y$/);
  expect(typedText(tap.inputs())).toBe("y");
});

/** Resolves once `page` uses a credential other than the one its first events ticket used. */
function nextCredential(page: Page): Promise<void> {
  const g = Promise.withResolvers<void>();
  let first: string | null = null;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname !== "/api/ws-ticket") return;
    if ((r.postDataJSON() as { purpose?: unknown }).purpose !== "events") return;
    const auth = r.headers().authorization ?? "";
    first ??= auth;
    if (auth !== first) g.resolve();
  });
  return g.promise;
}

for (const held of ["chunk", "wasm"] as const) {
  test(`repair_while_loading (${held})`, async ({ daemon, page, context }) => {
    const changed = nextCredential(page);
    const tickets: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/ws-ticket") tickets.push(String((r.postDataJSON() as { purpose?: unknown }).purpose));
    });
    const hold = await holdRequests(page, held === "chunk" ? /\/assets\/TerminalView-.*\.js$/ : /\/assets\/ghostty-vt-.*\.wasm$/);
    const thread = await openGate(daemon);
    await openThread(page, daemon, thread);
    await enterTerminal(page);
    await terminalButton(page).click();
    await hold.requested;
    // Re-pairing in another tab while the view loads: the open gesture's generation is retired.
    const second = await context.newPage();
    await openLink(second, await daemon.pairUrl());
    await changed;
    hold.release();
    await expect(view(page).locator("[data-terminal-status]")).toHaveText("Disconnected · last screen (the pairing changed)", {
      timeout: 20_000,
    });
    await page.waitForTimeout(SILENCE_MS);
    expect(tickets.filter((t) => t.startsWith("attach:"))).toEqual([]);
    // Redraw is a fresh gesture under the new pairing: it attaches.
    await redrawButton(page).click();
    await expect(view(page)).toHaveAttribute("data-phase", "live", { timeout: 20_000 });
    expect(tickets.filter((t) => t.startsWith("attach:"))).toEqual([`attach:${thread}`]);
    await second.close();
  });
}

test("close_while_loading", async ({ daemon, page }) => {
  const tickets: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/ws-ticket") tickets.push(String((r.postDataJSON() as { purpose?: unknown }).purpose));
  });
  const hold = await holdRequests(page, /\/assets\/TerminalView-.*\.js$/);
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  await enterTerminal(page);
  const button = terminalButton(page);
  await button.click();
  await hold.requested;
  // Closed before the chunk arrives: the view mounts and starts nothing.
  await button.click();
  hold.release();
  // Hidden while the terminal is closed, so not by its role.
  await expect(page.locator('section[aria-label="Terminal view"]')).toHaveAttribute("data-phase", "loading");
  await page.waitForTimeout(SILENCE_MS);
  expect(tickets.filter((t) => t.startsWith("attach:"))).toEqual([]);
  expect(await page.locator(".terminal-mount").count()).toBe(0);
  // Opening it again starts the view.
  await openTerminal(page);
  expect(tickets.filter((t) => t.startsWith("attach:"))).toEqual([`attach:${thread}`]);
});

test("refused_key_repeat", async ({ daemon, reports, page }) => {
  const tap = await attachTap(page);
  const hold = holdPasteResults(tap);
  const thread = await attached(daemon, page);
  const echo = await echoOf(daemon, reports, thread);
  await operating(page);
  await pasteInto(page, "hello ");
  await expect.poll(hold.count).toBe(1);
  // Enter held down before `paste_result`: refused.
  await page.keyboard.down("Enter");
  await expect.poll(() => latchOf(page)).toBe("held");
  hold.release();
  await expect(continueButton(page)).toBeEnabled();
  // Continue without moving focus (a second device or an assistive tool), the key still down.
  await continueButton(page).evaluate((b: HTMLButtonElement) => b.click());
  await expect.poll(() => latchOf(page)).toBe("open");
  // Its auto-repeats belong to the refused gesture: nothing is sent.
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toHaveLength(1);
  expect(received(echo)).not.toContain("\r");
  // After its key-up, a fresh Enter arrives once.
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect.poll(() => typedText(tap.inputs())).toBe("\r");
  await expect.poll(() => received(echo)).toMatch(/\r$/);
});

test("tab_traversal", async ({ daemon, page }) => {
  const tap = await attachTap(page);
  await attached(daemon, page);
  const inMount = () => page.evaluate(() => document.activeElement?.closest(".terminal-mount") !== null && document.activeElement !== null);
  // Read-only: Tab is the page's; focus moves on (the mount and its textarea are both tab
  // stops in ghostty-web) and nothing is written.
  await tapTerminal(page);
  expect(await inMount()).toBe(true);
  // Whatever in the terminal has focus is described by the visible hint naming the exit.
  const described = await page.evaluate(() => {
    const id = document.activeElement?.getAttribute("aria-describedby");
    return id ? (document.getElementById(id)?.textContent ?? "") : "";
  });
  expect(described).toContain("Ctrl+Shift+Enter");
  for (let i = 0; i < 2 && (await inMount()); i++) await page.keyboard.press("Tab");
  expect(await inMount()).toBe(false);
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toEqual([]);
  // Operating: Tab goes to the CLI, and Ctrl+Shift+Enter leaves for the Operate switch, writing nothing.
  await operating(page);
  await page.keyboard.press("Tab");
  await expect.poll(() => typedText(tap.inputs())).toBe("\t");
  expect(await inMount()).toBe(true);
  await page.keyboard.press("Control+Shift+Enter");
  await expect(operate(page)).toBeFocused();
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toHaveLength(1);
});

test("wasm_request_policy", async ({ daemon, page, context }) => {
  await context.addCookies([{ name: "dummy", value: "1", url: daemon.origin }]);
  const headers: Promise<Record<string, string>>[] = [];
  const documents: Promise<Record<string, string>>[] = [];
  page.on("requestfinished", (r) => {
    if (/\/assets\/ghostty-vt-.*\.wasm$/.test(r.url())) headers.push(r.allHeaders());
    if (r.resourceType() === "document") documents.push(r.allHeaders());
  });
  await attached(daemon, page);
  expect(headers).toHaveLength(1);
  expect((await headers[0]!).cookie).toBeUndefined();
  // The cookie was there to send: the document request carried it.
  expect(await Promise.all(documents)).toContainEqual(expect.objectContaining({ cookie: "dummy=1" }));
});

test("wasm_redirect_refused", async ({ daemon, page, browserName }) => {
  // Playwright's WebKit cannot fulfill with a redirect status; the init it gets is in ghostty.test.ts.
  test.skip(browserName === "webkit", "WebKit routes cannot fulfill a redirect");
  const followed: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("?again")) followed.push(r.url());
  });
  await page.route(/\/assets\/ghostty-vt-.*\.wasm$/, (route) =>
    route.fulfill({ status: 302, headers: { location: `${new URL(route.request().url()).pathname}?again` } }),
  );
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  await enterTerminal(page);
  await terminalButton(page).click();
  await expect(view(page).locator("[data-terminal-status]")).toHaveText("The terminal could not load.", { timeout: 20_000 });
  expect(followed).toEqual([]);
});

test("composition_focus_reset", async ({ daemon, page }) => {
  const tap = await attachTap(page);
  await attached(daemon, page);
  await operating(page);
  // A composition starts, then focus leaves before it ends (no compositionend arrives).
  await page.locator(".terminal-mount textarea").evaluate((ta) => {
    ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
  });
  await page.getByRole("button", { name: "Back to conversation" }).focus();
  await tapTerminal(page);
  // Back in the terminal, Enter is a plain key again: both guards were reset.
  await page.keyboard.press("Enter");
  await expect.poll(() => typedText(tap.inputs())).toBe("\r");
});

test("document_listeners_released", async ({ daemon, page }) => {
  // Counts the document's live mouse listeners (ghostty-web adds some on open()).
  await page.addInitScript(() => {
    const live = new Set<string>();
    const ids = new WeakMap<object, number>();
    let next = 0;
    const key = (type: string, l: object, o: unknown) =>
      `${type}#${ids.get(l) ?? (ids.set(l, ++next), next)}#${typeof o === "boolean" ? o : Boolean((o as { capture?: boolean } | undefined)?.capture)}`;
    const add = Document.prototype.addEventListener;
    const remove = Document.prototype.removeEventListener;
    Document.prototype.addEventListener = function (this: Document, type: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
      if (l && type.startsWith("mouse")) live.add(key(type, l, o));
      add.call(this, type, l as EventListenerOrEventListenerObject, o);
    };
    Document.prototype.removeEventListener = function (this: Document, type: string, l: EventListenerOrEventListenerObject | null, o?: boolean | EventListenerOptions) {
      if (l && type.startsWith("mouse")) live.delete(key(type, l, o));
      remove.call(this, type, l as EventListenerOrEventListenerObject, o);
    };
    (window as unknown as { __mouseListeners: () => string[] }).__mouseListeners = () => [...live].map((k) => k.split("#")[0]!).sort();
  });
  const count = () => page.evaluate(() => (window as unknown as { __mouseListeners: () => string[] }).__mouseListeners());
  const a = await openGate(daemon);
  const b = await openGate(daemon);
  await openThread(page, daemon, a);
  const baseline = await count();
  await openTerminal(page);
  expect(await count()).toEqual(expect.arrayContaining([...baseline, "mousedown", "mouseup"]));
  // A thread switch unmounts the view, which disposes its emulator.
  await selectThread(page, b);
  await expect(view(page)).toHaveCount(0);
  await expect.poll(count).toEqual(baseline);
});

test("exit_key_composition", async ({ daemon, reports, page, browserName }) => {
  test.skip(browserName !== "chromium", "a real composition needs Chromium's CDP IME input");
  const tap = await attachTap(page);
  const thread = await attached(daemon, page);
  const echo = await echoOf(daemon, reports, thread);
  await operating(page);
  await page.locator(".terminal-mount textarea").focus();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "にほんご", selectionStart: 4, selectionEnd: 4 });
  // During the composition the chord is the IME's: no exit, nothing extra written.
  await page.keyboard.press("Control+Shift+Enter");
  await page.waitForTimeout(SILENCE_MS);
  await expect(operate(page)).not.toBeFocused();
  expect(typedText(tap.inputs())).toBe("");
  // The commit arrives once.
  await cdp.send("Input.insertText", { text: "日本語" });
  await expect.poll(() => typedText(tap.inputs())).toBe("日本語");
  await expect.poll(() => received(echo)).toContain("日本語");
  // After the composition, the chord exits and writes nothing.
  await page.waitForTimeout(COMPOSITION_WINDOW_MS + 50);
  await page.keyboard.press("Control+Shift+Enter");
  await expect(operate(page)).toBeFocused();
  await page.waitForTimeout(SILENCE_MS);
  expect(typedText(tap.inputs())).toBe("日本語");
});

test("redraw_while_closed", async ({ daemon, page }) => {
  // A panel shown by other means (a script clearing `hidden`) while the button says closed:
  // its Redraw attaches nothing.
  const tap = await attachTap(page);
  await attached(daemon, page);
  await terminalButton(page).click();
  await expect(terminalButton(page)).toHaveAttribute("aria-expanded", "false");
  await page.locator('[id$="-terminal"]').evaluate((p) => p.removeAttribute("hidden"));
  await redrawButton(page).click();
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.opened()).toBe(1);
  // Opened by the button, Redraw attaches.
  await terminalButton(page).click();
  await redrawButton(page).click();
  await expect.poll(() => tap.opened()).toBe(2);
});

test("close_before_ticket", async ({ daemon, page }) => {
  // Closing through the button while the ticket is out: its answer opens no socket.
  const { held, asked } = await holdAttachTickets(page);
  const tap = await attachTap(page);
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  await enterTerminal(page);
  await terminalButton(page).click();
  await asked;
  await terminalButton(page).click();
  await expect(terminalButton(page)).toHaveText("Open terminal");
  for (const r of held.splice(0)) await r.continue();
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.opened()).toBe(0);
  // Opening again shows the last screen; only Redraw attaches.
  await terminalButton(page).click();
  await expect(view(page).locator("[data-terminal-status]")).toHaveText("Disconnected · last screen (hidden)");
  await page.unroute("**/api/ws-ticket");
  await redrawButton(page).click();
  await expect(view(page)).toHaveAttribute("data-phase", "live", { timeout: 20_000 });
  expect(tap.opened()).toBe(1);
});

test("stale_composition_redraw", async ({ daemon, reports, page }) => {
  const tap = await attachTap(page);
  const thread = await attached(daemon, page);
  const echo = await echoOf(daemon, reports, thread);
  await operating(page);
  const ta = page.locator(".terminal-mount textarea");
  await ta.evaluate((t) => t.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" })));
  // Redraw, then Operate on again, both without moving focus off the terminal.
  await redrawButton(page).evaluate((b: HTMLButtonElement) => b.click());
  await expect.poll(() => tap.opened()).toBe(2);
  await expect(view(page)).toHaveAttribute("data-phase", "live");
  await operate(page).evaluate((i: HTMLInputElement) => i.click());
  await expect(operate(page)).toBeChecked();
  // The old composition's end commits nothing on the new attempt, and the Enter confirming it
  // right after stays in the 50 ms window.
  await ta.evaluate((t) => {
    t.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }));
    const e = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: false });
    Object.defineProperty(e, "keyCode", { value: 13 });
    t.dispatchEvent(e);
  });
  // An unpaired end (no start recorded) commits nothing either.
  await page.waitForTimeout(COMPOSITION_WINDOW_MS + 50);
  await ta.evaluate((t) => t.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本語" })));
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs(1)).toEqual([]);
  // A later fresh Enter arrives once.
  await ta.press("Enter");
  await expect.poll(() => typedText(tap.inputs(1))).toBe("\r");
  // A fresh composition commits once.
  await ta.evaluate((t) => {
    t.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    t.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "変換" }));
  });
  await expect.poll(() => typedText(tap.inputs(1))).toBe("\r変換");
  await expect.poll(() => received(echo)).toMatch(/変換$/);
  expect(received(echo)).not.toContain("日本語");
});
