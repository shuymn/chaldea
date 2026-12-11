// Mark ready with an open permission card on the release artifact
// (docs/design/esc-orphan-card.md §2 "PWA, Mark ready", EC-19): `dismiss_confirm` first
// dismisses the CLI's dialog in the terminal (the recovery the dialog asks for), then lists
// the card in the dialog and sends it, so the daemon closes it `superseded` and records the
// owner's readiness; `dismiss_cancel` sends nothing and leaves the card open. FakeCli's
// `permission-hold` opens a real card through Claude's `PermissionRequest` hook; Ctrl-C
// dismisses its dialog with no hook, so the card stays open, as an Esc'd Claude card does.

import type { Page } from "@playwright/test";

import type { Daemon } from "./daemon";
import { commandLine, commandPosts, expect, openThread, REPLY_MS, SILENCE_MS, test } from "./harness";
import { drawn, enterTerminal, openTerminal, operating } from "./terminal";

const actions = (page: Page) => page.getByRole("region", { name: "Thread actions" });
const stripCard = (page: Page, card: string) => page.locator(`[data-live-strip] [data-card="${card}"]`);
const dialog = (page: Page) => page.getByRole("dialog", { name: "Mark the CLI ready?" });

/** A thread whose CLI holds a permission dialog, and its one open card. */
async function carded(daemon: Daemon, reports: Parameters<typeof drawn>[1]) {
  const { thread, echo } = await drawn(daemon, reports, "permission-hold");
  const es = await daemon.waitEvents(thread, (xs) => xs.some((e) => e.kind === "approval_requested"));
  const card = String(es.find((e) => e.kind === "approval_requested")!.payload.approval_id);
  return { thread, echo, card };
}

/**
 * Opens the Mark ready dialog once the page shows `card`, and checks it lists that card. With
 * the terminal surface open under 75rem the conversation, and its strip, is not on screen: there
 * the card can only be present (`onScreen` false).
 */
async function askReady(page: Page, card: string, onScreen: boolean) {
  // The dialog pins the cards the page holds when it opens: wait until the card is shown.
  if (onScreen) await expect(stripCard(page, card)).toBeVisible();
  else await expect(stripCard(page, card)).toHaveCount(1);
  await enterTerminal(page);
  await actions(page).getByRole("button", { name: "Mark ready" }).click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toContainText("Confirming closes these permission cards in Chaldea only.");
  await expect(dialog(page).getByRole("list", { name: "Open cards" }).locator(`[data-card="${card}"]`)).toContainText("Bash");
}

test("dismiss_confirm", async ({ daemon, reports, page }, info) => {
  test.setTimeout(120_000);
  const { thread, echo, card } = await carded(daemon, reports);
  const readies = commandPosts(page, "ready");
  await openThread(page, daemon, thread);
  // Dismiss the CLI's dialog in the terminal first: no hook follows, so the card stays open.
  await openTerminal(page);
  await operating(page);
  await page.keyboard.press("Control+c");
  await expect.poll(() => echo.events.some((e) => e.event === "dialog_answered"), { message: "the dialog never closed" }).toBe(true);
  await askReady(page, card, !info.project.name.endsWith("-390"));
  await dialog(page).getByRole("button", { name: "Mark ready" }).click();
  await expect(commandLine(page, `ready:${thread}`)).toHaveAttribute("data-phase", "settled", { timeout: REPLY_MS });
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
  await expect(stripCard(page, card)).toHaveCount(0);
});

test("dismiss_cancel", async ({ daemon, reports, page }) => {
  test.setTimeout(120_000);
  const { thread, card } = await carded(daemon, reports);
  const readies = commandPosts(page, "ready");
  await openThread(page, daemon, thread);
  await askReady(page, card, true);
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(dialog(page)).toBeHidden();
  await page.waitForTimeout(SILENCE_MS);
  expect(readies).toEqual([]);
  const es = await daemon.events(thread);
  expect(es.some((e) => e.kind === "approval_resolved")).toBe(false);
  await page.getByRole("button", { name: "Back to conversation" }).click();
  await expect(stripCard(page, card)).toBeVisible();
});
