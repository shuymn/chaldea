// The conversation's scroll (docs/design/w1-pwa.md §2.5): on open, once its tail has
// arrived, it shows its end without moving focus (C2); an event arriving while the end is in
// view keeps it in view, and otherwise the position holds and "Jump to latest" shows (C3);
// "Load older" keeps the item being read at the same offset (C4). Task reports with a summary
// are the fixture's items: one CLI call each, every one shown.

import type { Page } from "@playwright/test";

import { clickRow, composer, type Daemon, expect, openGate, openLink, statusOf, test, untilShown } from "./harness";
import { holdRequests } from "./terminal";

const log = (page: Page) => page.locator("[data-window-hi]");

/** `n` task reports on `thread`; the thread's last seq. */
async function reports(daemon: Daemon, thread: string, n: number, from = 0): Promise<number> {
  for (let i = from; i < from + n; i++) {
    await daemon.chaldea(["task", "set", "--thread", thread, "--summary", `report ${i}: 進捗を報告します`, i % 2 === 0 ? "active" : "blocked"]);
  }
  return (await daemon.events(thread)).at(-1)!.seq;
}

/** Whether the conversation's last item lies wholly inside its scroll area. */
const lastInView = (page: Page) =>
  log(page).evaluate((el) => {
    const items = el.querySelectorAll("[data-lo]");
    const last = items[items.length - 1];
    if (last === undefined) return false;
    const r = last.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    return r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
  });

/** The top offset of the item holding `seq` from the top of the scroll area. */
const offsetOf = (page: Page, seq: number) =>
  log(page).evaluate((el, seq) => {
    const li = [...el.querySelectorAll<HTMLElement>("[data-lo]")].find((x) => Number(x.dataset.lo) <= seq && seq <= Number(x.dataset.hi));
    return li === undefined ? null : li.getBoundingClientRect().top - el.getBoundingClientRect().top;
  }, seq);

test("conversation_scroll", async ({ daemon, page }) => {
  test.setTimeout(120_000);
  const thread = await openGate(daemon);
  // More events than one history page (100), so "Load older" has something to load.
  let head = await reports(daemon, thread, 70);
  expect(head).toBeGreaterThan(110);

  // C2: the tail is held until focus is in the composer; its arrival scrolls, focus stays.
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

  // C3: at the end, a new event keeps the end in view.
  head = await reports(daemon, thread, 1, 100);
  await untilShown(page, head);
  await expect.poll(() => lastInView(page), { message: "the end left the view on an arrival" }).toBe(true);

  // C3: away from the end, the position holds and "Jump to latest" shows.
  await log(page).evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  const first = Number(await log(page).locator("[data-lo]").first().getAttribute("data-lo"));
  const before = await offsetOf(page, first);
  head = await reports(daemon, thread, 1, 101);
  await untilShown(page, head);
  expect(await log(page).evaluate((el) => el.scrollTop)).toBe(0);
  expect(await offsetOf(page, first)).toBe(before);
  expect(await lastInView(page)).toBe(false);
  await page.getByRole("button", { name: "Jump to latest" }).click();
  await expect.poll(() => lastInView(page), { message: "Jump to latest did not reach the end" }).toBe(true);

  // C4: "Load older" keeps the item read at its offset.
  await log(page).evaluate((el) => {
    el.scrollTop = 0;
  });
  const older = log(page).getByRole("button", { name: "Load older" });
  await expect(older).toBeVisible();
  const read = Number(await log(page).locator("[data-lo]").first().getAttribute("data-lo"));
  const at = (await offsetOf(page, read))!;
  await older.click();
  await expect.poll(async () => Number(await log(page).locator("[data-lo]").first().getAttribute("data-lo"))).toBeLessThan(read);
  const after = (await offsetOf(page, read))!;
  expect(Math.abs(after - at), `moved from ${at} to ${after}`).toBeLessThanOrEqual(1);
});
