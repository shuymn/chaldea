// The conversation's scroll (docs/design/w1-pwa.md §2.5): the end on open and on arrivals,
// "Jump to latest", and the reading position across "Load older"; the pending decision's
// option fill (docs/design/w2-composer.md §2.1).

import type { Page } from "@playwright/test";

import {
  clickRow,
  commandLine,
  commandPosts,
  composer,
  type Daemon,
  expect,
  openGate,
  openLink,
  openThread,
  REPLY_MS,
  SILENCE_MS,
  sendButton,
  statusOf,
  test,
  untilShown,
  windowHi,
} from "./harness";
import { holdRequests } from "./terminal";

async function reports(daemon: Daemon, thread: string, n: number, from = 0): Promise<number> {
  for (let i = from; i < from + n; i++) {
    await daemon.chaldea(["task", "set", "--thread", thread, "--summary", `report ${i}: 進捗を報告します`, i % 2 === 0 ? "active" : "blocked"]);
  }
  return (await daemon.events(thread)).at(-1)!.seq;
}

const lastInView = (page: Page) =>
  windowHi(page).evaluate((el) => {
    const items = el.querySelectorAll("[data-lo]");
    const last = items[items.length - 1];
    if (last === undefined) return false;
    const r = last.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    return r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
  });

const offsetOf = (page: Page, seq: number, which = "[data-item]") =>
  windowHi(page).evaluate(
    (el, [seq, which]) => {
      const li = [...el.querySelectorAll<HTMLElement>(which)].find((x) => Number(x.dataset.lo) <= seq && seq <= Number(x.dataset.hi));
      return li === undefined ? null : li.getBoundingClientRect().top - el.getBoundingClientRect().top;
    },
    [seq, which] as const,
  );

test("conversation_scroll", async ({ daemon, page }) => {
  test.setTimeout(120_000);
  const thread = await openGate(daemon);
  let head = await reports(daemon, thread, 70);
  expect(head).toBeGreaterThan(110);

  const tail = await holdRequests(page, /\/api\/events\?.*before_seq=/);
  await openLink(page, await daemon.pairUrl());
  await clickRow(page, thread);
  await tail.requested;
  await composer(page).focus();
  tail.release();
  await untilShown(page, head);
  await expect.poll(() => lastInView(page), { message: "the last item is not in view after open" }).toBe(true);
  expect(await composer(page).evaluate((ta) => document.activeElement === ta)).toBe(true);
  await expect(statusOf(page)).toHaveText("live");
  await expect(page.getByRole("button", { name: "Jump to latest" })).toHaveCount(0);

  head = await reports(daemon, thread, 1, 100);
  await untilShown(page, head);
  await expect.poll(() => lastInView(page), { message: "the end left the view on an arrival" }).toBe(true);

  await windowHi(page).evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  const first = Number(await windowHi(page).locator("[data-lo]").first().getAttribute("data-lo"));
  const before = await offsetOf(page, first);
  head = await reports(daemon, thread, 1, 101);
  await untilShown(page, head);
  expect(await windowHi(page).evaluate((el) => el.scrollTop)).toBe(0);
  expect(await offsetOf(page, first)).toBe(before);
  expect(await lastInView(page)).toBe(false);
  await page.getByRole("button", { name: "Jump to latest" }).click();
  await expect.poll(() => lastInView(page), { message: "Jump to latest did not reach the end" }).toBe(true);

  await windowHi(page).evaluate((el) => {
    el.scrollTop = 0;
  });
  const older = windowHi(page).getByRole("button", { name: "Load older" });
  await expect(older).toBeVisible();
  const read = Number(await windowHi(page).locator("[data-lo]").first().getAttribute("data-lo"));
  const at = (await offsetOf(page, read))!;
  await older.click();
  await expect.poll(async () => Number(await windowHi(page).locator("[data-lo]").first().getAttribute("data-lo"))).toBeLessThan(read);
  const after = (await offsetOf(page, read))!;
  expect(Math.abs(after - at), `moved from ${at} to ${after}`).toBeLessThanOrEqual(1);
});

test("fold_load_older", async ({ daemon, page }) => {
  test.setTimeout(120_000);
  const { thread } = await daemon.spawnThread({ prompt: `@fake ${Array(51).fill("subagent").join(" ")}` });
  const tools = (es: Awaited<ReturnType<Daemon["events"]>>) => es.filter((e) => e.kind === "tool_activity");
  const es = await daemon.waitEvents(thread, (es) => tools(es).length === 102, 60_000);
  await openLink(page, await daemon.pairUrl());
  await clickRow(page, thread);
  await untilShown(page, es.at(-1)!.seq);
  const fold = windowHi(page).locator('[data-item="tools"] details');
  const entries = fold.locator("[data-entry]");
  await expect(fold).toHaveCount(1);
  const shown = await entries.count();
  expect(shown).toBeLessThan(102);

  await fold.locator("summary").click();
  await windowHi(page).evaluate((el) => {
    el.scrollTop = 0;
  });
  const read = Number(await entries.first().getAttribute("data-lo"));
  const at = (await offsetOf(page, read, "[data-entry]"))!;
  await windowHi(page).getByRole("button", { name: "Load older" }).click();
  await expect.poll(() => entries.count()).toBe(102);
  expect(await fold.evaluate((d) => (d as HTMLDetailsElement).open), "the fold closed").toBe(true);
  const after = (await offsetOf(page, read, "[data-entry]"))!;
  expect(Math.abs(after - at), `moved from ${at} to ${after}`).toBeLessThanOrEqual(1);
});

const R3 = "D-9c2e: 画面の下書きを承認しますか？ Options: approve: この下書きに合わせて画面を作る, revise: 直す点を返信に書く.";

async function decisionCard(daemon: Daemon, page: Page) {
  const thread = await openGate(daemon);
  await daemon.chaldea(["task", "set", "--thread", thread, "--summary", R3, "blocked"]);
  const posts = commandPosts(page, "send");
  await openThread(page, daemon, thread);
  const card = windowHi(page).locator('[data-decision="D-9c2e"]');
  await expect(card).toBeVisible();
  return { thread, posts, card };
}

test("decision_fill", async ({ daemon, page }) => {
  test.setTimeout(120_000);
  const { thread, posts, card } = await decisionCard(daemon, page);
  await expect(card.getByText("画面の下書きを承認しますか？")).toBeVisible();
  await card.getByRole("button", { name: "approve" }).click();
  await expect(composer(page)).toHaveValue("D-9c2e: approve");
  await page.waitForTimeout(SILENCE_MS);
  expect(posts).toEqual([]);
  expect(await daemon.inputs(thread)).toEqual([]);
  await sendButton(page).click();
  await expect(commandLine(page, `send:${thread}`)).toHaveAttribute("data-phase", "settled", { timeout: REPLY_MS });
  expect(posts).toHaveLength(1);
  expect(JSON.parse(posts[0]!).args.text).toBe("D-9c2e: approve");
  const [input] = await daemon.waitInputs(thread, (is) => is.length === 1);
  expect(input!.text).toBe("D-9c2e: approve");
  expect(input!.origin).toBe("pwa");
});

test("decision_fill_composing", async ({ daemon, page }) => {
  test.setTimeout(120_000);
  const { posts, card } = await decisionCard(daemon, page);
  const approve = card.getByRole("button", { name: "approve" });
  await composer(page).focus();
  await composer(page).dispatchEvent("compositionstart", { data: "" });
  await expect(approve).toBeDisabled();
  await expect(card.locator("[data-decision-note]")).toHaveText("Finish composing in the message to fill an option.");
  await approve.dispatchEvent("click");
  await expect(composer(page)).toHaveValue("");
  await composer(page).dispatchEvent("compositionend", { data: "" });
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect(composer(page)).toHaveValue("D-9c2e: approve");
  await page.waitForTimeout(SILENCE_MS);
  expect(posts).toEqual([]);
});
