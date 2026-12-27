import { expect, type Locator, type Page } from "@playwright/test";

import type { NativeShell } from "../src/host/bridge";
import type { ChromeRegions } from "../src/host/chrome-regions";
import type { Attention } from "../src/state/attention";
import type { Rect } from "../src/state/splits";
import { test } from "./daemon";
import { box, openSession, pane, paneWith, prompt, spawn } from "./page";

type Reports = {
  regions: ChromeRegions;
  canCloseTab: boolean;
  attention: Attention[];
  focused: boolean;
  command: (command: string) => void;
  openSession: (sessionId: string) => void;
};
type ReportingWindow = Window & { reports: Reports };

async function installHost(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const reports = { attention: [], focused: true } as unknown as Reports;
    const host: Partial<NativeShell> = {
      nativeShell: true,
      onMenuCommand: (listener) => {
        reports.command = listener as (command: string) => void;
        return () => {};
      },
      onOpenSession: (listener) => {
        reports.openSession = listener;
        return () => {};
      },
      setMenuState: ({ canCloseTab }) => {
        reports.canCloseTab = canCloseTab;
      },
      isWindowFocused: () => reports.focused,
      updateChromeRegions: (regions) => {
        reports.regions = regions;
      },
      reportAttention: (attention) => reports.attention.push(attention),
    };
    Object.assign(window, { host, reports });
  });
}

const read = async <K extends keyof Reports>(page: Page, key: K): Promise<Reports[K]> => {
  const reports = await page.evaluateHandle(() => (window as unknown as ReportingWindow).reports);
  return (await (await reports.getProperty(key)).jsonValue()) as Reports[K];
};
const invoke = (page: Page, command: string) =>
  page.evaluate((name) => (window as unknown as ReportingWindow).reports.command(name), command);

const holds = ({ x, y, width, height }: Rect, inner: Rect, margin = 0) =>
  inner.x - margin >= x &&
  inner.y - margin >= y &&
  inner.x + inner.width + margin <= x + width &&
  inner.y + inner.height + margin <= y + height;

test.beforeEach(({ page }) => installHost(page));

test("the shell learns where its window can be dragged", async ({ page, isolatedDaemon }) => {
  await openSession(page, isolatedDaemon, "hello");
  const regions = () => read(page, "regions");
  const covers = (kind: keyof ChromeRegions, locator: Locator, margin = 0) =>
    expect(async () => {
      const wanted = await box(locator);
      expect((await regions())[kind].some((region) => holds(region, wanted, margin))).toBe(true);
    }).toPass();
  await covers("dragRegions", page.locator(".sidebar-chrome"));
  await covers("dragRegions", page.locator(".band"));
  await covers("interactiveRegions", page.locator(".band-tab"), 1);
  await covers("interactiveRegions", page.getByRole("button", { name: "Hide sidebar" }), 1);
  await covers("guardedRegions", page.getByRole("button", { name: "Settle" }));

  for (const side of ["Split right", "Split down"]) {
    await page.getByRole("button", { name: "Pane layout" }).last().click();
    await expect.poll(async () => (await regions()).dragRegions).toEqual([]);
    await page.getByRole("menuitem", { name: side }).click();
  }
  await expect(pane(page)).toHaveCount(3);
  await expect.poll(async () => (await regions()).dragRegions.length).toBe(3);
  await covers("interactiveRegions", page.locator('.splitter[aria-orientation="vertical"]'));
  expect((await regions()).dragRegions.every(({ y }) => y <= 1)).toBe(true);

  await invoke(page, "toggle-sidebar");
  await expect(page.locator(".sidebar")).toBeHidden();
  await covers("interactiveRegions", page.getByRole("button", { name: "Show sidebar" }), 1);
  await expect.poll(async () => (await regions()).dragRegions.length).toBe(2);
  await invoke(page, "open-settings");
  await expect.poll(async () => (await regions()).dragRegions.length).toBe(1);
  await covers("dragRegions", page.locator(".settings-stage > .band"));
});

test("scrolling is measured only when it rests", async ({ page, isolatedDaemon }) => {
  await page.setViewportSize({ width: 1440, height: 300 });
  await openSession(page, isolatedDaemon, "tour");
  await expect(page.locator(".assistant-message .message-footer")).toHaveCount(1);
  const viewport = page.locator(".conversation-viewport");
  const queriesWhileScrolling = (top: number) =>
    viewport.evaluate(
      (element, target) =>
        new Promise<{ scrolls: number; queries: number }>((resolve) => {
          const seen = { scrolls: 0, queries: 0 };
          const query = document.querySelectorAll.bind(document);
          document.querySelectorAll = ((selector: string) => {
            seen.queries += seen.scrolls > 0 ? 1 : 0;
            return query(selector);
          }) as typeof document.querySelectorAll;
          element.addEventListener("scroll", () => seen.scrolls++);
          const finish = () => {
            document.querySelectorAll = query;
            resolve(seen);
          };
          window.addEventListener("scrollend", finish, { capture: true, once: true });
          element.scrollTo({ top: target, behavior: "smooth" });
        }),
      top,
    );
  await page.waitForTimeout(300);
  const focused = await queriesWhileScrolling(0);
  expect(focused.scrolls).toBeGreaterThan(5);
  expect(focused.queries).toBe(0);

  await page.evaluate(() => {
    (window as unknown as ReportingWindow).reports.focused = false;
    window.dispatchEvent(new Event("chaldea:window-focus"));
  });
  const transcript = await box(viewport);
  const guarded = async () =>
    (await read(page, "regions")).guardedRegions.some((region) => holds(region, transcript));
  expect(await guarded()).toBe(false);
  const whileScrolling = await viewport.evaluate(
    (element) =>
      new Promise<Rect[]>((resolve) => {
        const { reports } = window as unknown as ReportingWindow;
        element.addEventListener("scroll", () => resolve(reports.regions.guardedRegions), {
          once: true,
        });
        element.scrollTo({ top: 1000, behavior: "smooth" });
      }),
  );
  expect(whileScrolling.some((region) => holds(region, transcript))).toBe(true);
  await expect.poll(guarded).toBe(false);
});

test("full screen closes the gap of the window controls", async ({ page, isolatedDaemon }) => {
  await openSession(page, isolatedDaemon, "hello");
  await invoke(page, "toggle-sidebar");
  const chrome = page.locator(".band-chrome");
  const toggle = page.getByRole("button", { name: "Show sidebar" });
  const windowed = { x: 0, width: 107 };
  expect(await box(chrome)).toMatchObject(windowed);
  expect((await box(toggle)).x).toBe(78);
  await page.evaluate(() => {
    document.documentElement.dataset.fullscreen = "true";
  });
  expect(await box(chrome)).toMatchObject({ x: 0, width: 36 });
  expect(await box(toggle)).toMatchObject({ x: 6, width: 24 });
  await page.evaluate(() => {
    delete document.documentElement.dataset.fullscreen;
  });
  expect(await box(chrome)).toMatchObject(windowed);
});

test("the shell learns whether a tab can be closed", async ({ page, isolatedDaemon }) => {
  await openSession(page, isolatedDaemon, "hello");
  const closable = (expected: boolean) =>
    expect.poll(() => read(page, "canCloseTab")).toBe(expected);
  await closable(false);
  await invoke(page, "open-settings");
  await closable(true);
  await page.getByRole("button", { name: "Shortcuts" }).click();
  await expect(page.locator(".settings-row").first()).toHaveText("New session⌘N");
  await page.keyboard.press("Meta+w");
  await closable(true);
  await invoke(page, "close-tab");
  await closable(false);
  await invoke(page, "new-terminal");
  await closable(true);
  await invoke(page, "close-tab");
  await closable(false);
  await page.getByRole("button", { name: "Pane layout" }).click();
  await page.getByRole("menuitem", { name: "Split right" }).click();
  await paneWith(page, "Chat").locator(".composer").click();
  await closable(false);
  await page.getByRole("group", { name: "Open in this pane" }).click({ position: { x: 1, y: 1 } });
  await closable(true);
  await invoke(page, "close-tab");
  await expect(pane(page)).toHaveCount(1);
  await invoke(page, "new-session");
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
});

test("the shell learns which buttons act", async ({ page, isolatedDaemon }) => {
  const parentId = await openSession(page, isolatedDaemon, "hold");
  await expect(page.getByText("streamed before the end")).toBeVisible();
  const guards = (locator: Locator, expected: boolean) =>
    expect(async () => {
      const wanted = await box(locator);
      const { guardedRegions } = await read(page, "regions");
      expect(guardedRegions.some((region) => holds(region, wanted))).toBe(expected);
    }).toPass();
  const composer = page.locator(".composer");
  await guards(composer.getByRole("button", { name: "Stop" }), true);
  await prompt(page).fill("later");
  await guards(composer.getByRole("button", { name: "Send" }), true);
  await guards(composer.getByRole("button", { name: "Agent configuration" }), false);
  await prompt(page).press("Meta+Enter");
  const queue = page.locator(".queue-row");
  await guards(queue.getByRole("button", { name: "Steer" }), true);
  await guards(queue.getByRole("button", { name: "Remove queued message" }), true);
  await guards(queue.getByRole("button", { name: "Edit queued message" }), false);
  await queue.getByRole("button", { name: "Remove queued message" }).click();
  await expect(queue).toHaveCount(0);

  await spawn(page, isolatedDaemon, parentId, { title: "Nested audit", prompt: "permit make" });
  const dock = page.getByRole("region", { name: "Approval request" });
  await guards(dock.getByRole("button", { name: "Approve" }), true);
  await guards(dock.getByRole("button", { name: "Decline" }), true);
  await guards(dock.getByRole("button", { name: "Open tab" }), false);
  await page.locator(".session-row").first().click({ button: "right" });
  await guards(page.getByRole("menuitem", { name: "Archive" }), true);
  await guards(page.getByRole("menuitem", { name: "Rename" }), false);
});

test("the shell opens a session over the settings", async ({ page, isolatedDaemon }) => {
  const parentId = await openSession(page, isolatedDaemon, "hello");
  const childId = await spawn(page, isolatedDaemon, parentId, {
    title: "Nested audit",
    prompt: "permit make",
  });
  await expect
    .poll(async () => (await read(page, "attention")).at(-1)?.alert)
    .toMatchObject({ sessionId: childId, status: "approval" });
  const open = (sessionId: string) =>
    page.evaluate(
      (id) => (window as unknown as ReportingWindow).reports.openSession(id),
      sessionId,
    );
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const route = page.url();
  await invoke(page, "open-settings");
  await expect(settings).toBeVisible();
  await open(parentId);
  await expect(settings).toHaveCount(0);
  expect(page.url()).toBe(route);

  await invoke(page, "new-session");
  await invoke(page, "open-settings");
  await open(childId);
  await expect(settings).toHaveCount(0);
  await expect(page).toHaveURL(route);
  await expect(page.locator(".band-tab[data-active]")).toHaveText("Nested audit");
});

test("the shell learns which sessions wait", async ({ page, isolatedDaemon }) => {
  const sessionId = await openSession(page, isolatedDaemon, "permit make install");
  await expect
    .poll(async () => (await read(page, "attention")).at(-1))
    .toMatchObject({
      count: 1,
      alert: { sessionId, status: "approval" },
    });
  await page.getByRole("button", { name: "Approve" }).click();
  await expect.poll(async () => (await read(page, "attention")).at(-1)).toEqual({ count: 0 });

  await prompt(page).fill("hold");
  await prompt(page).press("Enter");
  await expect(page.getByText("streamed before the end")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("chaldea:wake")));
  await expect(page.getByText("streamed before the end")).toHaveCount(1);
  await expect(page.locator(".band-status")).toHaveText("");
  await page.locator(".composer").getByRole("button", { name: "Stop" }).click();
  await expect(page.locator(".composer").getByRole("button", { name: "Stop" })).toHaveCount(0);

  await page.evaluate(() => {
    (window as unknown as ReportingWindow).reports.focused = false;
    window.dispatchEvent(new Event("chaldea:window-focus"));
  });
  await expect(page.locator("html")).toHaveAttribute("data-window-focused", "false");
});
