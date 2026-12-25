import { expect, type Locator, type Page } from "@playwright/test";

export async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) {
    throw new Error("element is not rendered");
  }
  return bounds;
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
