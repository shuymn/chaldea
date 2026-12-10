// The read path against the daemon: generic rows (W1-8), the restart (W1-3, W1-12), and the
// 390 × 844 layout (W1-4, and W2-12 for the composer, inputs, banner, and dialogs), across
// the width and, with `vertical_fit_390`, the height.

import { join } from "node:path";

import type { Page } from "@playwright/test";

import {
  caughtUpWith,
  clickRow,
  composer,
  eventRows,
  exitUnconfirmed,
  expect,
  linesHooked,
  openEvents,
  openInputs,
  openLink,
  openSpawn,
  openThread,
  selectThread,
  shownSeqs,
  statusOf,
  test,
  untilShown,
} from "./harness";
import { enterTerminal } from "./terminal";

test("generic_rows", async ({ daemon, page }) => {
  const { thread } = await daemon.spawnThread({ prompt: "typed neighbour" });
  const events = await daemon.waitEvents(thread, (es) => es.some((e) => e.kind === "user_message"));
  const seqOf = (kind: string) => {
    const e = events.find((x) => x.kind === kind);
    if (!e) throw new Error(`no ${kind}`);
    return e.seq;
  };
  // Each generic case of TypedEvent::decode on a real envelope (crates/core/tests/golden/decode).
  const unknownKind = seqOf("launch_started");
  const newerSchema = seqOf("session_bound");
  const badPayload = seqOf("readiness_observed");
  const typed = [seqOf("launch_reserved"), seqOf("user_message")];
  const author = (e: Record<string, unknown>) => {
    if (e.seq === unknownKind) return { ...e, kind: "artifact_diff", payload: { files: [1, 2, 3] } };
    if (e.seq === newerSchema) return { ...e, schema_version: 999 };
    if (e.seq === badPayload) return { ...e, payload: { evidence: 42 } };
    return e;
  };
  await page.route(
    (u) => u.pathname === "/api/events" && u.searchParams.get("stream_id") === `thread:${thread}`,
    async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as { mode: string; events?: Record<string, unknown>[] };
      if (body.mode === "replay" && body.events) body.events = body.events.map(author);
      await route.fulfill({ response: res, json: body });
    },
  );
  await openLink(page, await daemon.pairUrl());
  await clickRow(page, thread);
  await untilShown(page, events.at(-1)!.seq);
  await openEvents(page);
  const row = (seq: number) => eventRows(page).filter({ has: page.getByText(`#${seq}`, { exact: true }) });
  for (const [seq, kind] of [
    [unknownKind, "artifact_diff"],
    [newerSchema, "session_bound"],
    [badPayload, "readiness_observed"],
  ] as const) {
    await expect(row(seq).locator("span.font-semibold"), `#${seq}`).toHaveText("unknown event");
    await expect(row(seq).locator("p").nth(1), `#${seq}`).toHaveText(kind);
  }
  await expect(row(typed[0]!).locator("span.font-semibold")).toHaveText("launch reserved");
  await expect(row(typed[1]!).locator("span.font-semibold")).toHaveText("user");
  await expect(eventRows(page)).toHaveCount(events.length);
  // The page kept the stream: no failure, no retry.
  await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await expect(statusOf(page)).toHaveText("live");
});

test("offline_then_catch_up", async ({ daemon, page }) => {
  test.setTimeout(120_000);
  const { thread } = await daemon.spawnThread({ prompt: "first" });
  await daemon.waitEvents(thread, (es) => es.some((e) => e.kind === "user_message"));
  // More events than one history page (100), so "Older" has something to load.
  for (let i = 1; i <= 110; i++) await daemon.chaldea(["send", thread, `queued ${i}`]);
  // The launch ends before the daemon stops, so the stop itself commits nothing.
  await daemon.chaldea(["stop", thread]);
  const before = await daemon.waitEvents(thread, (es) => es.some((e) => e.kind === "launch_death_confirmed"));
  const head = before.at(-1)!.seq;

  // The socket passes through the test. Once `holding` is set, every typed message other
  // than `hello` (`heads`, `stream_advanced`) is dropped; frames that do not parse or carry
  // no type pass unchanged. After the restart the page learns of new events only from the
  // refetch its socket open schedules.
  let holding = false;
  let droppedHeads = 0;
  await page.routeWebSocket(/\/api\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      if (holding) {
        // Only frames read as JSON with a type are filtered; anything else passes unchanged.
        let type: unknown;
        try {
          type = typeof m === "string" ? (JSON.parse(m) as { type?: unknown }).type : undefined;
        } catch {
          type = undefined;
        }
        if (typeof type === "string" && type !== "hello") {
          if (type === "heads") droppedHeads += 1;
          return;
        }
      }
      ws.send(m);
    });
  });

  await openLink(page, await daemon.pairUrl());
  await clickRow(page, thread);
  await untilShown(page, head);
  await expect(statusOf(page)).toHaveText("live");
  await openEvents(page);
  const shown = await shownSeqs(page);
  const lo = shown[0]!;
  expect(lo).toBeGreaterThan(1);
  expect(shown).toEqual(range(lo, head));
  const synced = await page.getByText(/^last synced /).textContent();

  // A stop seen from a quiescent page: the socket closes, the ticket POST fails in
  // transport, and the page shows offline with its content and last-synced time.
  await daemon.stop();
  await expect(statusOf(page)).toHaveText("offline", { timeout: 20_000 });
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByText(/^last synced /)).toHaveText(synced!);
  expect(await shownSeqs(page)).toEqual(shown);

  // The page cannot reach the daemon again until the witness is committed and settled.
  holding = true;
  await page.route("**/api/**", (route) => route.abort());
  await daemon.start();
  const { launch_id: resumed } = (await daemon.chaldea(["resume", thread])) as { launch_id: string };
  await daemon.waitEvents(thread, (es) =>
    es.some((e) => e.kind === "readiness_observed" && e.launch_id === resumed),
  );
  // The durable range through the resumed launch: no new event for a second.
  let durable = await daemon.events(thread);
  for (let settled = false, tries = 0; !settled; tries++) {
    if (tries === 20) throw new Error("the thread kept growing after the resume");
    await page.waitForTimeout(1_000);
    const again = await daemon.events(thread);
    settled = again.length === durable.length;
    durable = again;
  }
  const last = durable.at(-1)!.seq;
  const witness = durable.find((e) => e.kind === "launch_started" && e.launch_id === resumed)!.seq;
  expect(witness).toBeGreaterThan(head);
  await expect(statusOf(page)).toHaveText("offline");
  await page.unroute("**/api/**");

  // Catch-up through the reconnect's refetch: the rows are exactly the durable range from
  // the window's first row through the resumed launch, each once and in order.
  await expect
    .poll(() => shownSeqs(page), { message: "rows after catch-up", timeout: 45_000 })
    .toEqual(range(lo, last));
  await expect(statusOf(page)).toHaveText("live", { timeout: 45_000 });
  await expect(page.getByText(/^last synced /)).not.toHaveText(synced!);
  // The reconnected socket's subscribe was answered with heads, which the page never saw.
  await expect.poll(() => droppedHeads, { message: "no heads frame was dropped", timeout: 15_000 }).toBeGreaterThan(0);

  // History before the window still loads, one page of up to 100 events per "Older". How
  // many events the sends produced depends on how fast FakeCli took them, so the number of
  // pages does too.
  const firstRow = eventRows(page).first().locator("span").first();
  for (let first = lo; first > 1; ) {
    await page.getByRole("button", { name: "Older", exact: true }).click();
    first = Math.max(1, first - 100);
    await expect(firstRow).toHaveText(`#${first}`, { timeout: 20_000 });
  }
  expect(await shownSeqs(page)).toEqual(range(1, last));
});

/** `[from, from + 1, …, to]`. */
function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

test("layout_390", async ({ daemon, page }) => {
  test.setTimeout(120_000);
  // Long unbroken text in every field the list, the conversation, and Events show, and a
  // closed row. Under 48rem each surface shows alone, so each is checked while shown.
  const cwd = join(daemon.root, `a-directory-name-without-any-break-${"x".repeat(120)}`);
  const { thread } = await daemon.spawnThread({ cwd, prompt: `unbroken-${"y".repeat(300)}` });
  await daemon.waitEvents(thread, (es) => es.some((e) => e.kind === "user_message"));
  const { thread: closed } = await daemon.spawnThread({ cwd: join(daemon.root, `closed-${"z".repeat(120)}`) });
  await daemon.chaldea(["stop", closed]);
  await daemon.chaldea(["close", closed]);
  await openLink(page, await daemon.pairUrl());
  await expect(page.locator(`li[data-thread="${closed}"]`).getByText("closed", { exact: true })).toBeVisible();
  await expect(statusOf(page)).toHaveText("live");
  const noScroll = () =>
    page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }));

  // The list: every field of the rows, present, and the new-thread form.
  const row = page.locator(`li[data-thread="${thread}"]`);
  await expect(row.getByText("claude", { exact: true })).toHaveCount(1);
  await expect(row.getByText(cwd)).toHaveCount(1);
  await expect(row.getByText(/ · task /)).toHaveCount(1);
  await openSpawn(page);
  expect(await noScroll(), "horizontal scroll").toEqual({ doc: 0, body: 0 });
  // Each of them, and each of their parts, is rendered visible (not `visibility: hidden`,
  // not transparent), lies inside the viewport, and shows its whole content: no box past
  // either edge, no block narrower than what it holds.
  expect(await clipped(page, "[data-status], li[data-thread], details.spawn")).toEqual([]);

  // The conversation: header, messages, composer.
  await clickRow(page, thread);
  await expect(page.locator("[data-window-hi]").getByText(/^unbroken-/).first()).toBeVisible();
  expect(await noScroll(), "horizontal scroll").toEqual({ doc: 0, body: 0 });
  expect(await clipped(page, ".surface-conversation > header > :not(.back-to-list), [data-window-hi] li, form[aria-label='Composer']")).toEqual([]);
  // The header names the directory by its last segment on one line; the full path is its title.
  const where = page.locator(".surface-conversation > header p");
  await expect(where).toHaveText(`claude · a-directory-name-without-any-break-${"x".repeat(120)}`);
  await expect(where).toHaveAttribute("title", cwd);
  const lines = await where.evaluate((p) => p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight));
  expect(lines, "the directory line wraps").toBeLessThanOrEqual(1);

  // Events on the terminal surface: every row and its parts, and the window controls.
  await openEvents(page);
  const events = page.locator("[data-events]");
  for (const name of ["Older", "Newer", "Jump to latest"]) {
    await expect(events.getByRole("button", { name, exact: true })).toHaveCount(1);
  }
  const rows = eventRows(page);
  const n = await rows.count();
  expect(n).toBeGreaterThan(0);
  for (const part of ["p:first-child > span:first-child", "time", "span.font-semibold"]) {
    await expect(rows.locator(part), part).toHaveCount(n);
  }
  expect(await noScroll(), "horizontal scroll").toEqual({ doc: 0, body: 0 });
  expect(await clipped(page, ".surface-terminal > header, #timeline-heading, [data-events] [role='group'], [data-events] ol > li")).toEqual([]);

  // W2-12: the composer, the inputs, the attention banner, the thread actions, and both
  // dialogs fit too. An input goes `unconfirmed` (two lines, `sent`, then a stop), and a
  // resumed launch makes Stop and Mark ready available.
  const { thread: busy } = await daemon.spawnThread({ cwd: join(daemon.root, `busy-${"w".repeat(120)}`) });
  await daemon.waitEvents(busy, (es) => es.some((e) => e.kind === "readiness_observed"));
  await daemon.chaldea(["send", busy, `first-line-${"v".repeat(200)}\nsecond line`]);
  await daemon.waitEvents(busy, linesHooked(0), 25_000);
  await daemon.chaldea(["stop", busy]);
  await daemon.waitEvents(busy, exitUnconfirmed(0));
  const { launch_id: resumed } = (await daemon.chaldea(["resume", busy])) as { launch_id: string };
  await selectThread(page, busy);
  await caughtUpWith(page, daemon, busy, (es) =>
    es.some((e) => e.kind === "readiness_observed" && e.launch_id === resumed),
  );
  await expect(page.getByRole("region", { name: "Attention" })).toBeVisible();
  await page.getByLabel("Message", { exact: true }).fill(`unbroken-draft-${"u".repeat(300)}`);
  await expect(page.locator("[data-live-strip] section[aria-labelledby='inputs-heading']")).toBeVisible();
  expect(await noScroll(), "horizontal scroll").toEqual({ doc: 0, body: 0 });
  expect(await clipped(page, "section[aria-label='Attention'], [data-live-strip], form[aria-label='Composer']")).toEqual([]);
  await enterTerminal(page);
  const actions = page.getByRole("region", { name: "Thread actions" });
  await expect(actions.getByRole("button", { name: "Mark ready" })).toBeEnabled({ timeout: 20_000 });
  expect(await noScroll(), "horizontal scroll").toEqual({ doc: 0, body: 0 });
  expect(await clipped(page, "section[aria-label='Thread actions']")).toEqual([]);
  for (const [button, name] of [
    ["Mark ready", "Mark the CLI ready?"],
    ["Stop", "Stop this launch?"],
  ] as const) {
    await actions.getByRole("button", { name: button }).click();
    const dialog = page.getByRole("dialog", { name });
    await expect(dialog).toBeVisible();
    expect(await clipped(page, "dialog[open]")).toEqual([]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
  }
});

/**
 * The conversation surface's vertical budget at 390 × 844: the page does not scroll, the
 * conversation keeps about three lines with its newest item inside its visible box, the
 * textarea and Send lie inside the viewport, and a card's "Answer in terminal" inside the
 * banner's visible box, with every other scroll container at its top (nothing needs
 * scrolling to reach them).
 */
async function verticalFit(page: Page): Promise<void> {
  const m = await page.evaluate(() => {
    window.scrollTo(0, 0);
    for (const s of [".surface-conversation", ".attention", ".live-strip"]) {
      const el = document.querySelector<HTMLElement>(s);
      if (el !== null) el.scrollTop = 0;
    }
    const scroll = document.querySelector<HTMLElement>(".surface-conversation .conversation-scroll")!;
    const box = (el: Element | null) => {
      if (el === null) return null;
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
    };
    const height = (s: string) => {
      const el = document.querySelector(s);
      return el === null ? 0 : Math.round(el.getBoundingClientRect().height);
    };
    const answer = document.querySelector("section[aria-label='Attention'] [data-card] button");
    return {
      page: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      heights: {
        banner: height(".attention"),
        header: height(".surface-conversation > header"),
        conversation: scroll.clientHeight,
        strip: height(".live-strip"),
        composer: height("form[aria-label='Composer']"),
        textarea: height("form[aria-label='Composer'] textarea"),
      },
      line: parseFloat(getComputedStyle(scroll).lineHeight),
      viewport: innerHeight,
      scroll: box(scroll)!,
      newest: box([...scroll.querySelectorAll("[data-lo]")].at(-1) ?? null),
      banner: box(document.querySelector(".attention")),
      answer: box(answer),
      textarea: box(document.querySelector("form[aria-label='Composer'] textarea"))!,
      send: box(document.querySelector("form[aria-label='Composer'] button[type='submit']"))!,
    };
  });
  const at = JSON.stringify(m);
  expect(m.page, `page scroll: ${at}`).toBe(0);
  expect(m.heights.conversation, `conversation height: ${at}`).toBeGreaterThanOrEqual(3 * m.line);
  const inside = (name: string, part: { top: number; bottom: number } | null, outer: { top: number; bottom: number }) => {
    expect(part, `${name}: ${at}`).not.toBeNull();
    expect(part!.top, `${name} top: ${at}`).toBeGreaterThanOrEqual(outer.top);
    expect(part!.bottom, `${name} bottom: ${at}`).toBeLessThanOrEqual(outer.bottom);
  };
  const viewport = { top: 0, bottom: m.viewport };
  inside("textarea", m.textarea, viewport);
  inside("Send", m.send, viewport);
  if (m.newest !== null) {
    inside("newest item", m.newest, m.scroll);
    inside("conversation", m.scroll, viewport);
  }
  if (m.answer !== null) inside("Answer in terminal", m.answer, m.banner!);
}

const strip = (page: Page) => page.locator("[data-live-strip]");

test("vertical_fit_390 (card)", async ({ daemon, page }, info) => {
  test.skip(!info.project.name.endsWith("-390"), "the 390 px projects");
  test.setTimeout(120_000);
  // Everything at once: a working directory of two 120-character components, a permission
  // card and the turn awaiting it in the banner, 20 cancelled inputs and one queued with the
  // strip open, and a 40-line draft.
  const cwd = join(daemon.root, "W".repeat(120), "W".repeat(120));
  const { thread } = await daemon.spawnThread({ cwd, prompt: "@fake permission-hold" });
  await daemon.waitEvents(thread, (es) => es.some((e) => e.kind === "approval_requested"));
  for (let i = 1; i <= 20; i++) await daemon.chaldea(["send", thread, `queued ${i}`]);
  const queued = (await daemon.waitInputs(thread, (is) => is.filter((x) => x.state === "queued").length === 20)).filter(
    (x) => x.state === "queued",
  );
  for (const i of queued) await daemon.chaldea(["input", "cancel", i.input_id]);
  await daemon.waitInputs(thread, (is) => is.filter((x) => x.state === "cancelled").length === 20);
  await daemon.chaldea(["send", thread, `${"Create a.txt and b.txt with touch, then delete them with rm. ".repeat(3)}`]);
  await daemon.waitInputs(thread, (is) => is.some((i) => i.state === "queued"));
  await openThread(page, daemon, thread);
  await caughtUpWith(page, daemon, thread);
  const banner = page.getByRole("region", { name: "Attention" });
  await expect(banner.locator("[data-card]")).toHaveCount(1);
  await expect(banner.locator("[data-card]").getByRole("button", { name: "Answer in terminal" })).toHaveCount(1);
  await expect(banner.getByText("Awaiting an approval in the CLI")).toBeVisible();
  await expect(strip(page).locator("summary")).toHaveText("Inputs: 1 active, 20 done");
  await expect(strip(page).locator("section")).toBeVisible();
  await composer(page).fill("draft\n".repeat(40));
  await verticalFit(page);
});

test("vertical_fit_390 (inputs)", async ({ daemon, page }, info) => {
  test.skip(!info.project.name.endsWith("-390"), "the 390 px projects");
  test.setTimeout(120_000);
  // The closed-gate fixture: every later input queues; 20 of them are cancelled while queued.
  const { thread } = await daemon.spawnThread({ prompt: "first turn" });
  await daemon.waitInputs(thread, (is) => is[0]?.state === "acked");
  for (let i = 1; i <= 20; i++) await daemon.chaldea(["send", thread, `queued ${i}`]);
  const queued = (await daemon.waitInputs(thread, (is) => is.filter((x) => x.state === "queued").length === 20)).filter(
    (x) => x.state === "queued",
  );
  for (const i of queued) await daemon.chaldea(["input", "cancel", i.input_id]);
  await daemon.waitInputs(thread, (is) => is.filter((x) => x.state === "cancelled").length === 20);
  await openThread(page, daemon, thread);
  await caughtUpWith(page, daemon, thread);
  // 20 completed inputs (the most the strip keeps), the strip opened by hand.
  await expect(strip(page).locator("summary")).toHaveText("Inputs: 0 active, 20 done");
  await openInputs(page);
  await verticalFit(page);

  // An active input opens the strip, and a 40-line draft fills the composer.
  await daemon.chaldea(["send", thread, "still queued"]);
  await expect(strip(page).locator("summary")).toHaveText("Inputs: 1 active, 20 done", { timeout: 20_000 });
  await expect(strip(page).locator("section")).toBeVisible();
  await composer(page).fill("draft\n".repeat(40));
  await verticalFit(page);
});

/**
 * Every element under `selector` that is not rendered visible (no box, `visibility:
 * hidden`, transparent), lies outside the viewport, or is narrower than what it holds (unless
 * it ends in an ellipsis and has a `title`).
 */
function clipped(page: Page, selector: string): Promise<string[]> {
  return page.evaluate((selector) => {
    // Both spellings of the options: the current ones and the older ones WebKit may read.
    const visible = { visibilityProperty: true, opacityProperty: true, checkVisibilityCSS: true, checkOpacity: true };
    const bad: string[] = [];
    for (const root of document.querySelectorAll(selector)) {
      for (const el of [root, ...root.querySelectorAll("*")]) {
        // Options and closed dialogs have no box of their own.
        if (el.tagName === "OPTION" || el.closest("dialog:not([open])")) continue;
        const r = el.getBoundingClientRect();
        const what = `${el.tagName.toLowerCase()} "${(el.textContent ?? "").slice(0, 30)}"`;
        if (r.width === 0 || r.height === 0) bad.push(`${what}: no box`);
        else if (!el.checkVisibility(visible)) bad.push(`${what}: not visible`);
        else if (r.left < 0 || r.right > innerWidth + 0.5) bad.push(`${what}: ${r.left}..${r.right} of ${innerWidth}`);
        else if (
          getComputedStyle(el).display !== "inline" &&
          el.scrollWidth > el.clientWidth + 1 &&
          !(getComputedStyle(el).textOverflow === "ellipsis" && el.hasAttribute("title"))
        ) {
          bad.push(`${what}: ${el.scrollWidth} wide in ${el.clientWidth}`);
        }
      }
    }
    return bad;
  }, selector);
}
