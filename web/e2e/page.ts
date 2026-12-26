import { expect, test, type Locator, type Page } from "@playwright/test";

import type { Daemon } from "./daemon";

export async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) {
    throw new Error("element is not rendered");
  }
  return bounds;
}

export async function capture(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: test.info().outputPath(name), animations: "disabled" });
}

export const composer = (page: Page) => page.locator(".composer");
export const prompt = (page: Page) => page.getByRole("textbox", { name: "Message" });

export async function startSession(page: Page, text: string): Promise<void> {
  await page.getByRole("button", { name: "New session" }).click();
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
  await prompt(page).fill(text);
  await prompt(page).press("Enter");
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
}

export const pane = (page: Page) => page.getByRole("region", { name: "Pane" });
export const paneWith = (page: Page, tab: string) =>
  pane(page).filter({ has: page.getByRole("heading", { name: tab }) });

export async function command(
  page: Page,
  daemon: Daemon,
  type: string,
  payload: object,
): Promise<void> {
  const response = await page.request.post(`${daemon.url}api/commands`, {
    headers: { Origin: daemon.origin },
    data: { requestId: crypto.randomUUID(), type, payload },
  });
  expect(response.status()).toBe(202);
}

export async function openSession(page: Page, daemon: Daemon, text: string): Promise<string> {
  await page.goto(daemon.url);
  await startSession(page, text);
  const id = decodeURIComponent(new URL(page.url()).hash.split("/").at(-1) ?? "");
  expect(id).not.toBe("");
  return id;
}
