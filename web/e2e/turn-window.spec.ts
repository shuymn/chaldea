import { expect, type Page } from "@playwright/test";

import { test, type Daemon } from "./daemon";
import { box, converse, openSession, prompt } from "./page";

const answers = (page: Page) => page.locator(".answer");
const viewport = (page: Page) => page.locator(".conversation-viewport");
const turn = (page: Page, number: number) =>
  page.locator(".turn", { has: page.getByText(`echo: turn ${number}`, { exact: true }) });
const remaining = (page: Page) =>
  viewport(page).evaluate(
    ({ scrollHeight, clientHeight, scrollTop }) => scrollHeight - clientHeight - scrollTop,
  );

const turns = (page: Page, daemon: Daemon, count: number) =>
  converse(
    page,
    daemon,
    Array.from({ length: count }, (_, index) => `turn ${index + 1}`),
  );

async function scrollUpTo(page: Page, number: number): Promise<void> {
  await viewport(page).hover();
  await expect(async () => {
    await page.mouse.wheel(0, -400);
    await expect(turn(page, number)).toBeAttached({ timeout: 50 });
  }).toPass({ intervals: [20] });
  await turn(page, number).scrollIntoViewIfNeeded();
}

async function selectAnswer(page: Page, number: number): Promise<void> {
  await turn(page, number)
    .locator(".answer")
    .evaluate((element) => window.getSelection()?.selectAllChildren(element));
}

async function cite(page: Page, number: number): Promise<void> {
  const button = page.getByRole("button", { name: "Cite", exact: true });
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await expect(button).toHaveCount(0);
  await selectAnswer(page, number);
  await button.click();
  await page.keyboard.press("Escape");
}

test("a short conversation starts at the top and mounts every turn", async ({
  page,
  isolatedDaemon,
}) => {
  await turns(page, isolatedDaemon, 2);
  const [column, view] = [await box(page.getByRole("log")), await box(viewport(page))];
  expect(column.y).toBe(view.y);
  await expect(answers(page)).toHaveCount(2);
});

test("a long conversation mounts older turns as the reader nears them", async ({
  page,
  isolatedDaemon,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 480 });
  await turns(page, isolatedDaemon, 60);
  await page.reload();
  await expect(turn(page, 60)).toBeVisible();
  await expect.poll(() => remaining(page)).toBeLessThanOrEqual(1);
  await expect(answers(page)).toHaveCount(12);
  await expect(page.getByRole("button", { name: "Load earlier turns" })).toHaveCount(0);

  const reading = turn(page, 50);
  for (let step = 0; step < 3; step++) {
    const [before, mounted] = [await box(reading), await answers(page).count()];
    const moved = await viewport(page).evaluate((element) => {
      const place = element.scrollTop;
      element.scrollTop = 600;
      return place - element.scrollTop;
    });
    await expect(answers(page)).toHaveCount(mounted + 10);
    expect(Math.abs((await box(reading)).y - before.y - moved)).toBeLessThanOrEqual(1);
  }
  await scrollUpTo(page, 1);
  await expect(answers(page)).toHaveCount(60);
  await expect(page.getByRole("button", { name: "Load earlier turns" })).toHaveCount(0);

  await prompt(page).fill("turn 61");
  await prompt(page).press("Enter");
  await expect(turn(page, 61)).toBeInViewport();
  await expect(answers(page)).toHaveCount(13);
  await expect.poll(() => remaining(page)).toBeLessThanOrEqual(1);
});

test("selected and cited turns stay mounted at the end", async ({ page, isolatedDaemon }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 480 });
  await turns(page, isolatedDaemon, 45);
  await page.reload();
  await expect(answers(page)).toHaveCount(12);
  const toEnd = async () => {
    await viewport(page).evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
    await expect.poll(() => remaining(page)).toBeLessThanOrEqual(1);
  };
  await scrollUpTo(page, 1);
  await selectAnswer(page, 8);
  await toEnd();
  await expect(answers(page)).toHaveCount(38);
  await scrollUpTo(page, 1);
  await cite(page, 6);
  await toEnd();
  await expect(answers(page)).toHaveCount(40);
});

test("a citation brings back the turn it came from", async ({ page, isolatedDaemon }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 480 });
  await turns(page, isolatedDaemon, 45);
  await scrollUpTo(page, 5);
  await cite(page, 5);
  await prompt(page).press("Enter");
  await expect(page.locator(".message-quote")).toBeVisible();
  await page.reload();
  await expect(answers(page)).toHaveCount(12);
  const cited = page.locator(".user-bubble", { hasText: /^turn 5$/ });
  await expect(cited).toHaveCount(0);
  await page.locator(".message-quote").click();
  await expect(cited).toBeInViewport();
});

test("one pixel upwards leaves the end while an answer streams", async ({
  page,
  isolatedDaemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 400 });
  await openSession(page, isolatedDaemon, "tour");
  await expect(page.locator(".assistant-message .message-footer")).toHaveCount(1);
  await prompt(page).fill("tour");
  await prompt(page).press("Enter");
  await expect(page.locator(".fold")).toHaveCount(2);
  await viewport(page).hover();
  await page.mouse.wheel(0, -1);
  const place = await viewport(page).evaluate(({ scrollTop }) => scrollTop);
  await expect(page.locator(".assistant-message .message-footer")).toHaveCount(2);
  expect(await remaining(page)).toBeGreaterThan(4);
  expect(
    Math.abs((await viewport(page).evaluate(({ scrollTop }) => scrollTop)) - place),
  ).toBeLessThanOrEqual(1);
});
