// Mark ready with an open permission card on the release artifact
// (docs/design/esc-orphan-card.md §2 "PWA, Mark ready", EC-19): `dismiss_confirm` lists the
// card in the dialog and sends it, so the daemon closes it `superseded` and records the
// owner's readiness; `dismiss_cancel` sends nothing and leaves the card open. FakeCli's
// `permission-hold` opens a real card through Claude's `PermissionRequest` hook and holds its
// dialog (no hook follows), as an Esc'd card stays.

import type { Page } from "@playwright/test";

import type { Daemon } from "./daemon";
import { commandLine, commandPosts, expect, openThread, SILENCE_MS, test } from "./harness";
import { drawn } from "./terminal";

const actions = (page: Page) => page.getByRole("region", { name: "Thread actions" });
const banner = (page: Page) => page.getByRole("region", { name: "Attention" });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Mark the CLI ready?" });

/** A thread whose CLI holds a permission dialog, and its one open card. */
async function carded(daemon: Daemon, reports: Parameters<typeof drawn>[1]) {
  const { thread } = await drawn(daemon, reports, "permission-hold");
  const es = await daemon.waitEvents(thread, (xs) => xs.some((e) => e.kind === "approval_requested"));
  const card = String(es.find((e) => e.kind === "approval_requested")!.payload.approval_id);
  return { thread, card };
}

/** Opens the Mark ready dialog once the page shows `card`, and checks it lists that card. */
async function askReady(page: Page, daemon: Daemon, thread: string, card: string) {
  await openThread(page, daemon, thread);
  // The dialog pins the cards the page holds when it opens: wait until the card is shown.
  await expect(banner(page).locator(`[data-card="${card}"]`)).toBeVisible();
  await actions(page).getByRole("button", { name: "Mark ready" }).click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toContainText("Confirming closes them");
  await expect(dialog(page).getByRole("list", { name: "Open cards" }).locator(`[data-card="${card}"]`)).toContainText("Bash");
}

test("dismiss_confirm", async ({ daemon, reports, page }) => {
  test.setTimeout(120_000);
  const { thread, card } = await carded(daemon, reports);
  const readies = commandPosts(page, "ready");
  await askReady(page, daemon, thread, card);
  await dialog(page).getByRole("button", { name: "Mark ready" }).click();
  await expect(commandLine(page, `ready:${thread}`)).toHaveAttribute("data-phase", "settled");
  expect(readies).toHaveLength(1);
  const args = (JSON.parse(readies[0]!) as { args: Record<string, unknown> }).args;
  expect(args.dismiss_approval_ids).toEqual([card]);
  const es = await daemon.waitEvents(thread, (xs) =>
    xs.some((e) => e.kind === "readiness_observed" && e.payload.evidence === "owner_asserted"),
  );
  expect(
    es.some((e) => e.kind === "approval_resolved" && e.payload.approval_id === card && e.payload.outcome === "superseded"),
  ).toBe(true);
  // The card leaves the page with its stream's `approval_resolved`.
  await expect(banner(page).locator(`[data-card="${card}"]`)).toHaveCount(0);
});

test("dismiss_cancel", async ({ daemon, reports, page }) => {
  test.setTimeout(120_000);
  const { thread, card } = await carded(daemon, reports);
  const readies = commandPosts(page, "ready");
  await askReady(page, daemon, thread, card);
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(dialog(page)).toBeHidden();
  await page.waitForTimeout(SILENCE_MS);
  expect(readies).toEqual([]);
  const es = await daemon.events(thread);
  expect(es.some((e) => e.kind === "approval_resolved")).toBe(false);
  await expect(banner(page).locator(`[data-card="${card}"]`)).toBeVisible();
});
