// The key bar and the cards on the release artifact (docs/design/t2-terminal.md §2.5, §2.6,
// §6.3): T2-11 `card_key_answer`, `card_attempted_disabled`, `raw_keys_escape`, the plain
// bar's bytes (`keybar_plain`, arrows by DECCKM: the trust prompt's Down then Enter),
// `card_arrival_choose` (a card arriving stops the bar; focus and the one Tab stop stay), and
// the activation guard: `press_retarget` and `press_overlap` (a press begun under one binding
// never acts under the next: pointer, touch, Space, Enter repeat, and click-only activation);
// T2-13 `card_row_answer` and `answer_delayed_load` (a delayed view never takes focus from the
// composer); T2-10 `notdone_retry`, `lost_card_reply_redraw` (a card request's reply lost
// across a Redraw), and `refused_key_repeat_toolbar` (a refused bar key's repeats write
// nothing). The bar binds to a card only by a pick or "Answer" (a list row or the live strip). FakeCli's
// `permission` and `permission-hold` directives open a real card through Claude's
// `PermissionRequest` hook and a dialog that reads keys until a CR, a digit, or Ctrl-C answers
// it; `permission` then emits the tool's `PostToolUse`, so its card closes as `ran`. Any later
// prompt line is a turn boundary that supersedes an open card.

import type { Page, Route } from "@playwright/test";

import type { Daemon } from "./daemon";
import { commandPosts, composer, echoOf, expect, openEvents, openGate, openThread, REPLY_MS, showList, SILENCE_MS, test } from "./harness";
import type { Reports, Stream } from "./reports";
import {
  attachTap,
  continueButton,
  drawn,
  holdRequests,
  latchOf,
  openTerminal,
  operate,
  operating,
  pasteInto,
  received,
  redrawButton,
  tapTerminal,
  terminalButton,
  typedText,
  view,
} from "./terminal";

const bar = (page: Page) => view(page).getByRole("toolbar");
const barKey = (page: Page, name: string) => bar(page).getByRole("button", { name, exact: true });
const barMode = (page: Page) => view(page).locator("[data-bar-mode]");
const boundCard = (page: Page) => view(page).locator("[data-bound-card]");
const cardResult = (page: Page) => view(page).locator("[data-card-result]");
const picker = (page: Page) => view(page).getByRole("combobox", { name: "Card" });
const rawKeys = (page: Page) => view(page).getByRole("button", { name: "Use raw terminal keys" });
const cause = (page: Page) => view(page).locator("[data-bar-cause]");
const stripAnswer = (page: Page, card: string) =>
  page.locator(`[data-live-strip] [data-card="${card}"]`).getByRole("button", { name: "Answer" });

/** The chunks that answered FakeCli's dialogs, as text. */
const answers = (echo: Stream) =>
  echo.events.filter((e) => e.event === "dialog_answered").map((e) => Buffer.from(String(e.hex), "hex").toString("utf8"));

/** The open card ids of `thread`, from the daemon's events. */
async function openCards(daemon: Daemon, thread: string): Promise<string[]> {
  const open: string[] = [];
  for (const e of await daemon.events(thread)) {
    if (e.kind === "approval_requested") open.push(String(e.payload.approval_id));
    if (e.kind === "approval_resolved") open.splice(open.indexOf(String(e.payload.approval_id)), 1);
  }
  return open;
}

/** Waits for a card of `thread` other than `not`, and returns it. */
async function nextCard(daemon: Daemon, thread: string, not: string | null = null): Promise<string> {
  let id = "";
  await expect
    .poll(
      async () => {
        const open = await openCards(daemon, thread);
        id = open.find((c) => c !== not) ?? "";
        return id !== "" && open.length === 1;
      },
      { message: "no new card opened", timeout: 20_000 },
    )
    .toBe(true);
  return id;
}

/** A thread whose CLI opened a card (`word` is `permission` or `permission-hold`), and the card. */
async function carded(daemon: Daemon, reports: Reports, word: "permission" | "permission-hold") {
  const { thread, echo } = await drawn(daemon, reports, word);
  return { thread, echo, card: await nextCard(daemon, thread) };
}

/** Picks `card` in the bar's picker (the bar never binds by itself), then focuses the terminal. */
async function pick(page: Page, card: string) {
  await picker(page).selectOption(card);
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "card");
  await expect(boundCard(page)).toHaveAttribute("data-bound-card", card);
  await tapTerminal(page);
}

/** The page on `thread`, its view attached and operating, the bar bound to `card` by a pick. */
async function bound(page: Page, daemon: Daemon, thread: string, card: string) {
  await openThread(page, daemon, thread);
  await openTerminal(page);
  await operating(page);
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "choose");
  await pick(page, card);
}

/**
 * Types `@fake permission-hold` and Enter raw (the dialog answered): the old card is
 * superseded, a new one opens, the bar asks for a choice, and the new card is picked.
 */
async function nextDialog(page: Page, daemon: Daemon, thread: string, old: string): Promise<string> {
  await tapTerminal(page);
  await page.keyboard.type("@fake permission-hold");
  await page.keyboard.press("Enter");
  const card = await nextCard(daemon, thread, old);
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "choose");
  await pick(page, card);
  return card;
}

const keyArgs = (body: string | undefined) => (JSON.parse(body ?? "{}") as { args: Record<string, unknown> }).args;

test("keybar_plain", async ({ daemon, reports, page }) => {
  // `modes` sets DECCKM: the bar's arrows follow the emulator, as a trust prompt needs.
  const { thread, echo } = await drawn(daemon, reports, "modes");
  const tap = await attachTap(page);
  const posts = commandPosts(page, "key");
  await openThread(page, daemon, thread);
  await openTerminal(page);
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "plain");
  // Read-only: every bar key is disabled and writes nothing.
  await expect(barKey(page, "Down")).toHaveAttribute("aria-disabled", "true");
  // `aria-disabled` keeps the key focusable; a forced click is ignored.
  await barKey(page, "Down").click({ force: true });
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toEqual([]);
  await operating(page);
  const before = received(echo);
  await barKey(page, "Down").click();
  await barKey(page, "Enter").click();
  await barKey(page, "1").click();
  await expect.poll(() => typedText(tap.inputs())).toBe("\x1bOB\r1");
  await expect.poll(() => received(echo)).toBe(`${before}\x1bOB\r1`);
  // The terminal kept the focus.
  expect(await page.evaluate(() => document.activeElement?.closest(".terminal-mount") !== null)).toBe(true);
  expect(posts).toEqual([]);
});

test("card_key_answer", async ({ daemon, reports, page }) => {
  const { thread, echo, card } = await carded(daemon, reports, "permission");
  const tap = await attachTap(page);
  const posts = commandPosts(page, "key");
  await bound(page, daemon, thread, card);
  await barKey(page, "Down").click();
  await barKey(page, "Down").click();
  await expect(view(page).locator("[data-staged]")).toHaveText("Staged: ↓ ↓");
  await page.waitForTimeout(SILENCE_MS);
  // No request per arrow, and nothing over attach.
  expect(posts).toEqual([]);
  await barKey(page, "1").click();
  await expect(cardResult(page)).toContainText("Card key: written.", { timeout: REPLY_MS });
  expect(posts).toHaveLength(1);
  const attached = tap.server.find((f) => f.kind === "text" && f.msg.type === "attached");
  const launch = attached?.kind === "text" ? attached.msg.launch_id : null;
  expect(keyArgs(posts[0])).toEqual({ thread_id: thread, launch_id: launch, keys: ["down", "down", { char: "1" }], approval_id: card });
  expect(tap.inputs()).toEqual([]);
  await expect.poll(() => answers(echo)).toEqual(["\x1b[B\x1b[B1"]);
  const writes = (await daemon.events(thread)).filter((e) => e.kind === "human_write");
  expect(writes.map((e) => [e.payload.origin, e.payload.approval_id])).toEqual([["card_key", card]]);
  // The tool ran: the stream closes the card, and the bar asks for a choice (none is left).
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "choose");
  await expect(cause(page)).toHaveText("Card ended — choose a card");
  expect(await openCards(daemon, thread)).toEqual([]);
});

test("card_attempted_disabled", async ({ daemon, reports, page }) => {
  test.setTimeout(120_000);
  const { thread, echo, card: first } = await carded(daemon, reports, "permission-hold");
  const tap = await attachTap(page);
  const posts = commandPosts(page, "key");
  // The daemon's reply as each case needs it: as it is, `pending`, or lost after it was written.
  let mode: "written" | "pending" | "unknown" = "written";
  await page.route("**/api/commands/key", async (route: Route) => {
    const res = await route.fetch();
    if (mode === "written") return route.fulfill({ response: res });
    if (mode === "pending") return route.fulfill({ response: res, json: { outcome: "pending", bytes_written: null } });
    return route.abort("failed");
  });
  await bound(page, daemon, thread, first);
  let card = first;
  const shown = { written: "Card key: written.", pending: "Card key: the outcome is unknown", unknown: "Card key: the outcome is unknown." };
  for (const m of ["written", "pending", "unknown"] as const) {
    mode = m;
    const sent = posts.length;
    await barKey(page, "Enter").click();
    await expect(cardResult(page)).toContainText(shown[m], { timeout: REPLY_MS });
    await expect.poll(() => answers(echo).length).toBe(sent + 1);
    const bytes = received(echo);
    // No further deciding key, and no automatic raw fallback, until the card closes.
    for (const k of ["Enter", "1", "Escape"]) await expect(barKey(page, k)).toHaveAttribute("aria-disabled", "true");
    await barKey(page, "1").click({ force: true });
    await barKey(page, "Enter").click({ force: true });
    await page.waitForTimeout(SILENCE_MS);
    expect(posts).toHaveLength(sent + 1);
    expect(tap.inputs().filter((f) => f.kind === "binary")).toEqual([]);
    expect(received(echo)).toBe(bytes);
    // `pending` and the lost reply leave the latch held; `written` opened it.
    expect(await latchOf(page)).toBe(m === "written" ? "open" : "held");
    if (m === "unknown") break;
    if (m !== "written") await continueButton(page).click();
    // A prompt line supersedes the card; the next card's keys are its own.
    card = await nextDialog(page, daemon, thread, card);
    await expect(barKey(page, "Enter")).toHaveAttribute("aria-disabled", "false");
    for (const f of tap.inputs()) tap.client.splice(tap.client.indexOf(f), 1);
  }
});

test("raw_keys_escape", async ({ daemon, reports, page }) => {
  const { thread, echo, card } = await carded(daemon, reports, "permission-hold");
  const tap = await attachTap(page);
  const posts = commandPosts(page, "key");
  await bound(page, daemon, thread, card);
  // A human write after the card was observed: the dialog keeps it, and the card key is refused.
  await page.keyboard.type("x");
  await expect.poll(() => received(echo)).toMatch(/x$/);
  const bytes = received(echo);
  await barKey(page, "Enter").click();
  await expect(cardResult(page)).toContainText("the key was not written", { timeout: REPLY_MS });
  expect(posts).toHaveLength(1);
  expect(await latchOf(page)).toBe("open");
  await page.waitForTimeout(SILENCE_MS);
  expect(received(echo)).toBe(bytes);
  // Leaving card context writes nothing and clears the staged keys.
  await barKey(page, "Down").click();
  await expect(view(page).locator("[data-staged]")).toHaveText("Staged: ↓");
  const frames = tap.inputs().length;
  await rawKeys(page).click();
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "unbound");
  await expect(view(page).locator("[data-bar-label]")).toHaveText("Unbound terminal keys");
  await expect(view(page).locator("[data-staged]")).toHaveCount(0);
  await expect(view(page).getByRole("button", { name: "Retry" })).toHaveCount(0);
  await page.waitForTimeout(SILENCE_MS);
  expect([tap.inputs().length, posts.length, received(echo)]).toEqual([frames, 1, bytes]);
  // Only a later, fresh tap writes: plain bytes over attach, recorded as `attach`.
  await barKey(page, "Enter").click();
  await expect.poll(() => typedText(tap.inputs())).toBe("x\r");
  // The dialog read the typed `x`, then the bar's Enter answered it.
  await expect.poll(() => answers(echo)).toEqual(["x\r"]);
  expect(posts).toHaveLength(1);
  const writes = (await daemon.events(thread)).filter((e) => e.kind === "human_write");
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.every((e) => e.payload.origin === "attach")).toBe(true);
});

test("card_row_answer", async ({ daemon, reports, page }) => {
  // The card is on another thread than the selected one: its list row answers it.
  const other = (await drawn(daemon, reports, "cjk")).thread;
  const { thread, echo, card } = await carded(daemon, reports, "permission");
  await openThread(page, daemon, other);
  await showList(page);
  const row = page.locator(`li[data-thread="${thread}"]`);
  await expect(row).toHaveAttribute("data-group", "waiting");
  await expect(row.locator("[data-chip]")).toHaveText("permission");
  await expect(row.locator("[data-line]")).toHaveText('Bash: {"command":"echo card"}');
  await row.getByRole("button", { name: "Answer" }).click();
  // The thread is selected, its view opened by the disclosure's gesture, the bar bound, and
  // the Operate switch focused.
  await expect(page.locator(`li[data-thread="${thread}"] [aria-current]`)).toHaveCount(1);
  await expect(terminalButton(page)).toHaveAttribute("aria-expanded", "true");
  await expect(view(page)).toHaveAttribute("data-phase", "live", { timeout: 20_000 });
  await expect(boundCard(page)).toHaveAttribute("data-bound-card", card);
  await expect(view(page).locator("[data-bar-label]")).toHaveText("Card keys: Bash");
  await expect(operate(page)).toBeFocused();
  await operate(page).check();
  await barKey(page, "1").click();
  await expect.poll(() => answers(echo)).toEqual(["1"]);
  // `approval_resolved` (the tool ran) removes it from the strip and the row leaves waiting.
  await expect(page.locator(`[data-live-strip] [data-card="${card}"]`)).toHaveCount(0);
  await expect(row).not.toHaveAttribute("data-group", "waiting");
  expect((await daemon.events(thread)).filter((e) => e.kind === "approval_resolved").map((e) => e.payload.outcome)).toEqual(["ran"]);
});

test("notdone_retry", async ({ daemon, reports, page }) => {
  test.setTimeout(90_000);
  const { thread, echo, card } = await carded(daemon, reports, "permission-hold");
  const posts = commandPosts(page, "key");
  let busy = true;
  await page.route("**/api/commands/key", async (route: Route) => {
    if (!busy) return route.continue();
    busy = false;
    return route.fulfill({ status: 503, json: { code: "busy", retry_after: 0 } });
  });
  await bound(page, daemon, thread, card);
  await barKey(page, "1").click();
  await expect(cardResult(page)).toContainText("Not done: the daemon is busy.");
  expect(await latchOf(page)).toBe("open");
  const retry = view(page).getByRole("button", { name: "Retry" });
  await retry.click();
  await expect(cardResult(page)).toContainText("Card key: written.", { timeout: REPLY_MS });
  // The same command: id, card, launch, and keys.
  expect(posts).toHaveLength(2);
  expect(posts[1]).toBe(posts[0]);
  expect(keyArgs(posts[0])).toMatchObject({ approval_id: card, keys: [{ char: "1" }] });
  await expect.poll(() => answers(echo)).toEqual(["1"]);

  // Not done again on the next card; then the card changes, and its Retry is gone.
  const second = await nextDialog(page, daemon, thread, card);
  busy = true;
  await barKey(page, "2").click();
  await expect(retry).toBeVisible();
  await tapTerminal(page);
  await page.keyboard.press("Enter");
  await nextDialog(page, daemon, thread, second);
  await expect(retry).toHaveCount(0);
  expect(posts).toHaveLength(3);
});

test("lost_card_reply_redraw", async ({ daemon, reports, page }) => {
  test.setTimeout(90_000);
  const { thread, echo, card } = await carded(daemon, reports, "permission-hold");
  const tap = await attachTap(page);
  const release = Promise.withResolvers<void>();
  await page.route("**/api/commands/key", async (route: Route) => {
    // Delivered to the daemon; its reply held past a Redraw.
    const res = await route.fetch();
    await release.promise;
    await route.fulfill({ response: res });
  });
  await bound(page, daemon, thread, card);
  await barKey(page, "Enter").click();
  await expect.poll(() => answers(echo)).toEqual(["\r"]);
  expect(await latchOf(page)).toBe("busy");
  await redrawButton(page).click();
  await expect.poll(() => tap.opened()).toBe(2);
  await expect(view(page)).toHaveAttribute("data-phase", "live");
  // The new attempt starts held, its reply not in: Continue is unavailable, nothing writes.
  expect(await latchOf(page)).toBe("held");
  await expect(continueButton(page)).toBeDisabled();
  await operating(page);
  await page.keyboard.type("x");
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs(1)).toEqual([]);
  release.resolve();
  await expect(cardResult(page)).toContainText("Card key: written.", { timeout: REPLY_MS });
  await expect(continueButton(page)).toBeEnabled();
  expect(await latchOf(page)).toBe("held");
  // The new attempt asks for a choice; the re-picked card's deciding keys stay disabled until
  // the stream closes it, Continue or not.
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "choose");
  await pick(page, card);
  await expect(barKey(page, "Enter")).toHaveAttribute("aria-disabled", "true");
  await continueButton(page).click();
  await expect.poll(() => latchOf(page)).toBe("open");
  await expect(barKey(page, "Enter")).toHaveAttribute("aria-disabled", "true");
  await nextDialog(page, daemon, thread, card);
  await expect(barKey(page, "Enter")).toHaveAttribute("aria-disabled", "false");
});

test("refused_key_repeat_toolbar", async ({ daemon, reports, page }) => {
  const tap = await attachTap(page);
  // The paste's reply held, so the bar's Enter is refused while it is in flight.
  const held: (() => void)[] = [];
  tap.rewrite = (msg) => (msg.type !== "paste_result" ? msg : new Promise((ok) => held.push(() => ok(msg))));
  const thread = await openGate(daemon);
  await openThread(page, daemon, thread);
  const echo = await echoOf(daemon, reports, thread);
  await openTerminal(page);
  await operating(page);
  await pasteInto(page, "hello ");
  await expect.poll(() => held.length).toBe(1);
  // The bar's Enter, activated from the keyboard and held down: refused.
  await barKey(page, "Enter").focus();
  await page.keyboard.down("Enter");
  await expect.poll(() => latchOf(page)).toBe("held");
  for (const release of held.splice(0)) release();
  await expect(continueButton(page)).toBeEnabled();
  // Continue without moving focus, the key still down; its repeats activate nothing.
  await continueButton(page).evaluate((b: HTMLButtonElement) => b.click());
  await expect.poll(() => latchOf(page)).toBe("open");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.waitForTimeout(SILENCE_MS);
  expect(tap.inputs()).toHaveLength(1);
  expect(received(echo)).not.toContain("\r");
  // A fresh activation writes once.
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect.poll(() => typedText(tap.inputs())).toBe("\r");
});

test("answer_left_while_loading", async ({ daemon, reports, page }) => {
  const hold = await holdRequests(page, /\/assets\/TerminalView-.*\.js$/);
  const { thread, card } = await carded(daemon, reports, "permission-hold");
  await openThread(page, daemon, thread);
  await stripAnswer(page, card).click();
  await hold.requested;
  await page.getByRole("button", { name: "Back to conversation" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-surface="terminal"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Terminal", exact: true })).toBeFocused();
  hold.release();
  await openTerminal(page);
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "choose");
  await expect(boundCard(page)).toHaveCount(0);
});

for (const activation of ["pointer", "script"] as const) {
  test(`answer_delayed_load (${activation})`, async ({ daemon, reports, page, browserName }, info) => {
    test.skip(info.project.name.endsWith("-390"), "the composer and the terminal show together from 75rem only");
    // The terminal chunk held after "Answer"; meanwhile the owner composes in the
    // composer. When the view goes live, focus stays there. `script` activates Answer without
    // moving focus from the composer, mid-composition (an assistive tool, another device).
    const hold = await holdRequests(page, /\/assets\/TerminalView-.*\.js$/);
    const { thread, card } = await carded(daemon, reports, "permission-hold");
    await openThread(page, daemon, thread);
    const answer = stripAnswer(page, card);
    const compose = async () => {
      await composer(page).focus();
      if (cdp) {
        await cdp.send("Input.imeSetComposition", { text: "にほんご", selectionStart: 4, selectionEnd: 4 });
      } else {
        await composer(page).evaluate((ta) => ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" })));
      }
    };
    const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
    if (activation === "pointer") {
      await answer.click();
      await hold.requested;
      await compose();
    } else {
      await compose();
      await answer.evaluate((b: HTMLButtonElement) => b.click());
      await hold.requested;
    }
    hold.release();
    await expect(view(page)).toHaveAttribute("data-phase", "live", { timeout: 20_000 });
    await expect(boundCard(page)).toHaveAttribute("data-bound-card", card);
    await page.waitForTimeout(SILENCE_MS);
    const focused = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.id ?? "");
    expect(await composer(page).evaluate((ta) => document.activeElement === ta), `focus moved to ${focused}`).toBe(true);
    if (cdp) {
      await cdp.send("Input.insertText", { text: "日本語" });
      await expect(composer(page)).toHaveValue("日本語");
    }
  });
}

test("press_retarget", async ({ daemon, reports, page }) => {
  const { thread, echo, card } = await carded(daemon, reports, "permission-hold");
  const tap = await attachTap(page);
  const posts = commandPosts(page, "key");
  await bound(page, daemon, thread, card);
  // Answer A's dialog raw (its card stays open), so a later line is a prompt again.
  await page.keyboard.press("Enter");
  await expect.poll(() => answers(echo)).toEqual(["\r"]);
  // Hold the pointer on `1` for A, with Down focused.
  await barKey(page, "Down").focus();
  const one = (await barKey(page, "1").boundingBox())!;
  await page.mouse.move(one.x + one.width / 2, one.y + one.height / 2);
  await page.mouse.down();
  // The stream replaces A with B (a prompt line typed into the CLI supersedes A, opens B): the
  // bar asks for a choice.
  tap.type(0, "@fake permission-hold\r");
  const b = await nextCard(daemon, thread, card);
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "choose");
  // Enter on the key that was focused, then the pointer released on `1`: neither lands on B,
  // and nothing goes out as raw input.
  await page.keyboard.press("Enter");
  await page.mouse.up();
  await page.waitForTimeout(SILENCE_MS);
  expect(posts).toEqual([]);
  expect(typedText(tap.inputs())).toBe("\r");
  // A fresh press on B, once picked, goes to B.
  await pick(page, b);
  await expect(view(page).locator("[data-staged]")).toHaveText("Staged: none");
  await barKey(page, "1").click();
  await expect.poll(() => posts.length).toBe(1);
  expect(keyArgs(posts[0])).toMatchObject({ approval_id: b, keys: [{ char: "1" }] });
});

/**
 * T2-11's overlap cases: card A bound and its dialog answered raw (A stays open, so a later
 * line is a prompt), with the tap, the `key` POSTs, and `supersede`, which types a prompt line
 * into the CLI: A closes, B opens, and the bar asks for a choice.
 */
async function overlap(page: Page, daemon: Daemon, reports: Reports, narrow: boolean) {
  const { thread, echo, card } = await carded(daemon, reports, "permission-hold");
  const tap = await attachTap(page);
  const posts = commandPosts(page, "key");
  await bound(page, daemon, thread, card);
  await page.keyboard.press("Enter");
  await expect.poll(() => answers(echo)).toEqual(["\r"]);
  // Events open below the bar: the bar's own changes during a held press then never clamp the
  // surface's scroll under the pointer.
  await openEvents(page);
  // Records the clicks that reach the key `1`, so each case shows its old gesture did click it.
  await page.evaluate(() => {
    // Each one's `aria-disabled` as the click lands: the key was operable then, so only the guard
    // can have dropped it (not a stale copy or `choose`).
    const w = window as unknown as { oneClicks: string[] };
    w.oneClicks = [];
    window.addEventListener(
      "click",
      (e) => {
        const one = (e.target as Element).closest?.('[data-key="1"]');
        if (one) w.oneClicks.push(one.getAttribute("aria-disabled") ?? "");
      },
      true,
    );
  });
  const oneClicks = () => page.evaluate(() => (window as unknown as { oneClicks: string[] }).oneClicks);
  const supersede = async () => {
    tap.type(0, "@fake permission-hold\r");
    const b = await nextCard(daemon, thread, card);
    await expect(barMode(page)).toHaveAttribute("data-bar-mode", "choose");
    await expect(cause(page)).toHaveText("Approval open — choose a card");
    return b;
  };
  /**
   * The strip's "Answer" for `b`, activated by script without moving focus (another device, an
   * assistive tool). Under 75rem the terminal surface hides the strip, so there it is found by CSS.
   */
  const answerB = async (b: string) => {
    const answer = narrow ? page.locator(`[data-live-strip] [data-card="${b}"] button`) : stripAnswer(page, b);
    await answer.evaluate((x: HTMLButtonElement) => x.click());
    await expect(boundCard(page)).toHaveAttribute("data-bound-card", b);
  };
  /** "Use raw terminal keys" from the keyboard. */
  const raw = async () => {
    await rawKeys(page).focus();
    await page.keyboard.press("Enter");
    await expect(barMode(page)).toHaveAttribute("data-bar-mode", "unbound");
  };
  /** Nothing from the old gesture: no POST, no attach byte past the raw answer, nothing staged. */
  const nothing = async () => {
    await page.waitForTimeout(SILENCE_MS);
    expect(posts).toEqual([]);
    expect(typedText(tap.inputs())).toBe("\r");
    if ((await barMode(page).getAttribute("data-bar-mode")) === "card") {
      await expect(view(page).locator("[data-staged]")).toHaveText("Staged: none");
    }
  };
  return { tap, posts, supersede, answerB, raw, nothing, oneClicks };
}

/** The middle of bar key `key`, scrolled into view, in viewport coordinates. */
const center = async (page: Page, key: string) => {
  await barKey(page, key).scrollIntoViewIfNeeded();
  const box = (await barKey(page, key).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

for (const rearm of ["card", "raw"] as const) {
  test(`press_overlap (pointer, ${rearm})`, async ({ daemon, reports, page }, info) => {
    const o = await overlap(page, daemon, reports, info.project.name.endsWith("-390"));
    // A press on `1` held through A's closure, the bar re-armed, then released on `1`.
    const one = await center(page, "1");
    await page.mouse.move(one.x, one.y);
    await page.mouse.down();
    const b = await o.supersede();
    if (rearm === "card") await o.answerB(b);
    else await o.raw();
    await page.mouse.up();
    expect(await o.oneClicks()).toEqual(["false"]);
    await o.nothing();
    // A fresh activation acts under the new binding.
    await barKey(page, "1").click();
    if (rearm === "card") {
      await expect.poll(() => o.posts.length).toBe(1);
      expect(keyArgs(o.posts[0])).toMatchObject({ approval_id: b, keys: [{ char: "1" }] });
    } else {
      await expect.poll(() => typedText(o.tap.inputs())).toBe("\r1");
      expect(o.posts).toEqual([]);
    }
  });
}

test.describe("touch", () => {
  test.use({ hasTouch: true });

  test("press_overlap (touch)", async ({ daemon, reports, page, browserName }, info) => {
    test.skip(browserName !== "chromium", "CDP touch input");
    const o = await overlap(page, daemon, reports, info.project.name.endsWith("-390"));
    const b = await o.supersede();
    await o.answerB(b);
    // A real touch on `1` for B; the bar re-armed to raw keys inside the tap (a hold past
    // Chromium's long-press delay never clicks), then the finger lifted on `1`.
    const cdp = await page.context().newCDPSession(page);
    const one = await center(page, "1");
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [one] });
    await o.raw();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => o.oneClicks()).toEqual(["false"]);
    await o.nothing();
    // A fresh tap writes once, raw.
    await page.touchscreen.tap(one.x, one.y);
    await expect.poll(() => typedText(o.tap.inputs())).toBe("\r1");
    expect(o.posts).toEqual([]);
  });
});

test("press_overlap (Space)", async ({ daemon, reports, page }, info) => {
  const o = await overlap(page, daemon, reports, info.project.name.endsWith("-390"));
  const b = await o.supersede();
  // Space down on `1` while choosing (it activates on keyup), held across a re-arm to B. (Held
  // through the CLI's output, focus leaves the key and back in Chromium, which drops the press.)
  await barKey(page, "1").focus();
  await page.keyboard.down(" ");
  await o.answerB(b);
  await expect(barKey(page, "1")).toBeFocused();
  await page.keyboard.up(" ");
  expect(await o.oneClicks()).toEqual(["false"]);
  await o.nothing();
  await page.keyboard.press(" ");
  await expect.poll(() => o.posts.length).toBe(1);
  expect(keyArgs(o.posts[0])).toMatchObject({ approval_id: b, keys: [{ char: "1" }] });
});

test("press_overlap (Enter repeat)", async ({ daemon, reports, page }, info) => {
  const o = await overlap(page, daemon, reports, info.project.name.endsWith("-390"));
  const b = await o.supersede();
  // Enter down on `1` while choosing (it acts at once, on nothing), re-armed to B while held:
  // its repeats activate nothing.
  await barKey(page, "1").focus();
  await page.keyboard.down("Enter");
  await o.answerB(b);
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  // Only the first keydown clicked (while choosing, so it was disabled).
  expect(await o.oneClicks()).toEqual(["true"]);
  await o.nothing();
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect.poll(() => o.posts.length).toBe(1);
  expect(keyArgs(o.posts[0])).toMatchObject({ approval_id: b, keys: [{ char: "1" }] });
});

test("press_overlap (click only)", async ({ daemon, reports, page }, info) => {
  const o = await overlap(page, daemon, reports, info.project.name.endsWith("-390"));
  const b = await o.supersede();
  // A click with no observed press (assistive activation) acts under the current mode: nothing
  // while choosing, the card once re-armed.
  const click = () => barKey(page, "1").evaluate((x: HTMLButtonElement) => x.click());
  await click();
  await o.nothing();
  await picker(page).selectOption(b);
  await expect(boundCard(page)).toHaveAttribute("data-bound-card", b);
  await click();
  await expect.poll(() => o.posts.length).toBe(1);
  expect(keyArgs(o.posts[0])).toMatchObject({ approval_id: b, keys: [{ char: "1" }] });
});

test("card_arrival_choose", async ({ daemon, reports, page }) => {
  const { thread } = await drawn(daemon, reports, "cjk");
  const tap = await attachTap(page);
  const posts = commandPosts(page, "key");
  await openThread(page, daemon, thread);
  await openTerminal(page);
  await operating(page);
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "plain");
  // A key focused in plain mode; a card arrives: the bar stops, focus and the Tab stop stay.
  await barKey(page, "Down").focus();
  tap.type(0, "@fake permission-hold\r");
  await nextCard(daemon, thread);
  await expect(barMode(page)).toHaveAttribute("data-bar-mode", "choose");
  await expect(cause(page)).toHaveText("Approval open — choose a card");
  await expect(barKey(page, "Down")).toBeFocused();
  for (const k of ["Down", "Enter", "1"]) await expect(barKey(page, k)).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");
  await barKey(page, "1").click({ force: true });
  await page.waitForTimeout(SILENCE_MS);
  expect([posts, tap.inputs()]).toEqual([[], []]);
  // One Tab stop: Tab leaves the toolbar, Shift+Tab comes back to the same key.
  await page.keyboard.press("Tab");
  expect(await bar(page).evaluate((t) => t.contains(document.activeElement))).toBe(false);
  await page.keyboard.press("Shift+Tab");
  await expect(barKey(page, "Down")).toBeFocused();
});
