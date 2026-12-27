import { expect, type Page } from "@playwright/test";

import { test } from "./daemon";
import { box, command, openSession } from "./page";

const sidebar = (page: Page) => page.locator(".sidebar .scroll-viewport");
const shelf = (page: Page, name: string) => page.getByRole("button", { name });
const row = (page: Page, title: string) =>
  page.locator(".session-row", { has: page.getByRole("button", { name: title, exact: true }) });

test("one sidebar scroller keeps the header of the shelf in view", async ({
  page,
  isolatedDaemon: daemon,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 420 });
  await openSession(page, daemon, "hello");
  const create = async (sessionId: string) => {
    await command(page, daemon, "session.create", {
      sessionId,
      target: "claude-fixture",
      title: sessionId,
    });
  };
  for (let index = 0; index < 9; index++) {
    await create(`running-${index}`);
    await command(page, daemon, "session.prompt", { sessionId: `running-${index}`, text: "wait" });
    await create(`done-${index}`);
    await command(page, daemon, "session.lifecycle.set", {
      sessionId: `done-${index}`,
      lifecycle: "settled",
    });
  }
  await expect(shelf(page, "Working")).toHaveText("Working9");
  await expect(shelf(page, "Settled")).toHaveText("Settled9");
  const viewport = await box(sidebar(page));
  const shelves = await box(page.locator(".sidebar .shelves"));
  expect(shelves.y + shelves.height).toBeCloseTo(viewport.y + viewport.height, 0);
  await expect(page.locator(".sidebar .scroll-viewport")).toHaveCount(1);

  await shelf(page, "Working").click();
  await shelf(page, "Settled").click();
  for (const [name, title] of [
    ["Working", "running-4"],
    ["Settled", "done-4"],
  ] as const) {
    const header = shelf(page, name);
    await row(page, title).evaluate((element) => element.scrollIntoView({ block: "start" }));
    await expect.poll(async () => (await box(header)).y).toBeCloseTo(viewport.y, 0);
    expect((await box(row(page, title))).y).toBeGreaterThanOrEqual(viewport.y + 28);
    await sidebar(page).evaluate((element) => element.scrollBy({ top: 30, behavior: "instant" }));
    await expect.poll(async () => (await box(header)).y).toBeCloseTo(viewport.y, 0);
    await header.hover();
    await expect(header).toHaveCSS("background-color", "rgb(27, 27, 27)");
    await expect(header).toHaveCSS("background-image", /^linear-gradient/);
    const covers = await header.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [1, width / 2, width - 2].every((offset) =>
        element.contains(document.elementFromPoint(x + offset, y + height / 2)),
      );
    });
    expect(covers).toBe(true);
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "true");
  }
});
