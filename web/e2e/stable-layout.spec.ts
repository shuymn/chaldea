import { expect, type Locator, type Page } from "@playwright/test";

import { test } from "./daemon";
import { box, command, openSession, prompt } from "./page";

async function framesDuring(page: Page, subject: Locator, act: () => Promise<void>) {
  const frames = await subject.evaluateHandle((element) => {
    const sampled = { boxes: new Set<string>(), running: true };
    const sample = () => {
      const { x, y, width, height } = element.getBoundingClientRect();
      sampled.boxes.add([x, y, width, height, window.scrollY].map(Math.round).join());
      if (sampled.running) {
        requestAnimationFrame(sample);
      }
    };
    sample();
    return sampled;
  });
  await act();
  await page.waitForTimeout(300);
  return frames.evaluate((sampled) => {
    sampled.running = false;
    return [...sampled.boxes];
  });
}

test("the agent popover keeps its place while the provider changes", async ({
  page,
  isolatedDaemon: daemon,
}) => {
  await page.goto(daemon.url);
  await page.getByRole("button", { name: "New session" }).click();
  await page.getByRole("button", { name: "Agent configuration" }).click();
  const popover = page.getByRole("dialog", { name: "Agent configuration" });
  await expect(popover.getByRole("radio", { name: "Swift 1" })).toBeVisible();
  expect((await box(popover.locator(".agent-columns"))).height).toBe(256);
  const models = popover.getByRole("radiogroup", { name: "Model" }).locator(".scroll-viewport");
  expect(await models.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
  await page.route("**/api/queries", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await route.continue();
  });
  for (const provider of ["custom-agent", "claude-fixture"]) {
    const frames = await framesDuring(page, popover, async () => {
      await popover.getByRole("radio", { name: provider }).click();
    });
    expect(frames).toHaveLength(1);
  }
  const root = await page.evaluate(() => {
    window.scrollTo(0, 100);
    return [document.documentElement, document.body].map(
      (element) => `${getComputedStyle(element).overflow} ${element.scrollTop}`,
    );
  });
  expect(root).toEqual(["hidden 0", "hidden 0"]);
});

test("a handoff note leaves the end of the conversation in view", async ({
  page,
  isolatedDaemon: daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 480 });
  const sessionId = await openSession(page, daemon, "tour");
  await expect(page.locator(".assistant-message .message-footer")).toHaveCount(1);
  const measured = await page.evaluateHandle(() => {
    const scroller = document.querySelector(".conversation-viewport")!;
    const remaining: number[] = [];
    new MutationObserver(() => {
      const { scrollHeight, clientHeight, scrollTop } = scroller;
      remaining.push(Math.round(scrollHeight - clientHeight - scrollTop));
    }).observe(document.querySelector(".composer-dock")!, { childList: true });
    return remaining;
  });
  const note = page.locator(".handoff-armed");
  await command(page, daemon, "session.target.set", { sessionId, target: "custom-agent" });
  await expect(note).toBeVisible();
  await prompt(page).fill("wait");
  await prompt(page).press("Enter");
  await expect(note).toHaveCount(0);
  const remaining = await measured.jsonValue();
  expect(remaining.length).toBeGreaterThanOrEqual(2);
  expect(Math.max(...remaining)).toBeLessThanOrEqual(1);
  await expect(prompt(page)).toBeVisible();
});

test("scrollers in an answer are drawn without a mask", async ({ page, isolatedDaemon }) => {
  await openSession(page, isolatedDaemon, "tour");
  const scroller = page.locator(".answer [data-fade]").first();
  await expect(scroller).toBeAttached();
  await expect(scroller).toHaveCSS("mask-image", "none");
  await expect(scroller).toHaveCSS("animation-name", "none");
  const backdrop = page.locator('.answer [class*="code-snippet-module_actions"]').first();
  expect(
    await backdrop.evaluate((element) => getComputedStyle(element, "::before").content),
  ).not.toBe("none");
});
