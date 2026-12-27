import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, type Locator, type Page } from "@playwright/test";

import { test } from "./daemon";
import { box, command, converse, paneWith, prompt } from "./page";

const find = (scope: Page | Locator) => scope.getByRole("search", { name: "Find" });
const field = (scope: Page | Locator) => find(scope).getByRole("searchbox");
const count = (scope: Page | Locator) => find(scope).getByRole("status");
const current = (page: Page) =>
  page.evaluate(() =>
    [...(CSS.highlights.get("find-current") ?? [])].map((range) => {
      const live = document.createRange();
      live.setStart(range.startContainer, range.startOffset);
      live.setEnd(range.endContainer, range.endOffset);
      const { top, bottom } = live.getBoundingClientRect();
      const visible = top >= 0 && bottom <= window.innerHeight;
      return { text: live.toString(), visible };
    }),
  );
const highlighted = (page: Page) =>
  page.evaluate(() => [...(CSS.highlights.get("find") ?? [])].length);

async function search(page: Page, text: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+f");
  await expect(field(page)).toBeFocused();
  await field(page).fill(text);
}

test("finds text in the whole conversation", async ({ page, isolatedDaemon }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 480 });
  const texts = Array.from({ length: 40 }, (_, index) =>
    index === 2 ? "rare walrus" : `plain ${index}`,
  );
  await converse(page, isolatedDaemon, texts);
  await page.reload();
  await expect(page.locator(".answer")).toHaveCount(12);
  await expect(page.getByText("walrus")).toHaveCount(0);

  await prompt(page).focus();
  await page.keyboard.press("ControlOrMeta+f");
  const pane = await box(page.locator(".pane"));
  const bar = await box(find(page));
  expect(bar.x + bar.width).toBeCloseTo(pane.x + pane.width - 16, 0);
  expect(bar.y).toBeCloseTo(pane.y + 36 + 8, 0);
  await expect(find(page)).toHaveCSS("background-color", "rgb(34, 34, 34)");
  await expect(count(page)).toHaveText("");

  await field(page).fill("WALRUS");
  await expect(count(page)).toHaveText("2/2");
  expect(await current(page)).toEqual([{ text: "walrus", visible: true }]);
  const steps = [
    [() => field(page).press("Enter"), "1/2"],
    [() => field(page).press("Enter"), "2/2"],
    [() => field(page).press("Shift+Enter"), "1/2"],
    [() => field(page).press("Shift+Enter"), "2/2"],
    [() => page.keyboard.press("ControlOrMeta+g"), "1/2"],
    [() => page.keyboard.press("ControlOrMeta+Shift+g"), "2/2"],
    [() => find(page).getByRole("button", { name: "Next match" }).click(), "1/2"],
    [() => find(page).getByRole("button", { name: "Previous match" }).click(), "2/2"],
  ] as const;
  for (const [step, expected] of steps) {
    await step();
    await expect(count(page)).toHaveText(expected);
  }

  await field(page).fill("absent");
  await expect(count(page)).toHaveText("0/0");
  expect(await highlighted(page)).toBe(0);
  await field(page).fill("");
  await expect(count(page)).toHaveText("");
  await field(page).fill("walrus");
  await expect(count(page)).toHaveText(/\/2$/);

  await prompt(page).focus();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(field(page)).toBeFocused();
  expect(
    await field(page).evaluate((input) => {
      const { selectionStart, selectionEnd, value } = input as HTMLInputElement;
      return value.slice(selectionStart ?? 0, selectionEnd ?? 0);
    }),
  ).toBe("walrus");
  await field(page).press("Escape");
  await expect(find(page)).toHaveCount(0);
  await expect(prompt(page)).toBeFocused();
  expect(await highlighted(page)).toBe(0);
});

test("follows an answer that arrives during a search", async ({ page, isolatedDaemon }) => {
  await converse(page, isolatedDaemon, ["first walrus"]);
  await search(page, "walrus");
  await expect(count(page)).toHaveText("1/2");
  await prompt(page).fill("second walrus");
  await prompt(page).press("Enter");
  await expect(count(page)).toHaveText("1/4");
});

test("leaves the keys of an input method alone", async ({ page, isolatedDaemon }) => {
  await converse(page, isolatedDaemon, ["サイズ サイズ"]);
  await search(page, "サイズ");
  await expect(count(page)).toHaveText("1/4");
  await field(page).dispatchEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
  await field(page).dispatchEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true });
  await expect(count(page)).toHaveText("1/4");
  await expect(find(page)).toBeVisible();
});

test("two panes search at once", async ({ page, isolatedDaemon }) => {
  const sessionId = await converse(page, isolatedDaemon, ["walrus"]);
  const directory = isolatedDaemon.repositories.app;
  writeFileSync(join(directory, "notes.txt"), "seal\nwalrus\nseal\n");
  await command(page, isolatedDaemon, "preferences.save", {
    key: `workbench:${sessionId}`,
    value: {
      panes: {
        "1": { tabs: [{ kind: "chat", sessionId }], activeTab: `chat:${sessionId}` },
        "2": {
          tabs: [{ kind: "file", sessionId, path: join(directory, "notes.txt") }],
          activeTab: `file:${sessionId}:${join(directory, "notes.txt")}`,
        },
      },
      splits: { id: "3", axis: "row", ratio: 0.5, first: "1", second: "2" },
      focusedPaneId: "1",
      maximizedPaneId: null,
    },
  });
  await page.reload();
  const [chat, file] = [paneWith(page, "Chat"), paneWith(page, "notes.txt")];
  await expect(file.locator(".code-line")).toHaveCount(3);
  await prompt(page).focus();
  await page.keyboard.press("ControlOrMeta+f");
  await field(chat).fill("walrus");
  await expect(count(chat)).toHaveText("1/2");
  await file.locator(".code-view").click();
  await page.keyboard.press("ControlOrMeta+f");
  await field(file).fill("seal");
  await expect(count(file)).toHaveText("1/2");
  await expect(count(chat)).toHaveText("1/2");
  expect(await highlighted(page)).toBe(4);
  expect((await current(page)).map(({ text }) => text).toSorted()).toEqual(["seal", "walrus"]);

  await field(file).press("Escape");
  await expect(count(chat)).toHaveText("1/2");
  expect(await highlighted(page)).toBe(2);
  expect((await current(page)).map(({ text }) => text)).toEqual(["walrus"]);
});

test("finds text in a file and its rendered view", async ({ page, isolatedDaemon }) => {
  const sessionId = await converse(page, isolatedDaemon, ["hello"]);
  const directory = isolatedDaemon.repositories.app;
  mkdirSync(join(directory, "docs"), { recursive: true });
  const lines = Array.from({ length: 400 }, (_, index) =>
    index % 100 === 50 ? `The **resize** path ${index}` : `Line ${index}`,
  );
  const path = join(directory, "docs", "guide.md");
  writeFileSync(path, lines.join("\n\n"));
  writeFileSync(join(directory, "app.zip"), Buffer.from([0x50, 0x4b, 0, 0, 1]));
  const open = async (name: string) => {
    const target = join(directory, name);
    const tab = { kind: "file", sessionId, path: target };
    await command(page, isolatedDaemon, "preferences.save", {
      key: `workbench:${sessionId}`,
      value: {
        panes: {
          "1": {
            tabs: [{ kind: "chat", sessionId }, tab],
            activeTab: `file:${sessionId}:${target}`,
          },
        },
        splits: "1",
        focusedPaneId: "1",
        maximizedPaneId: null,
      },
    });
    await page.reload();
  };
  await open("docs/guide.md");
  await expect(page.locator(".answer")).toContainText("Line 399");
  await search(page, "resize path");
  await expect(count(page)).toHaveText("1/4");
  const header = await box(page.locator(".file-header"));
  expect((await box(find(page))).y).toBeCloseTo(header.y + header.height + 8, 0);
  await field(page).press("Enter");
  await expect(count(page)).toHaveText("2/4");
  expect(await current(page)).toEqual([{ text: "resize path", visible: true }]);

  await page.getByRole("button", { name: "View source" }).click();
  await expect(count(page)).toHaveText("0/0");
  await field(page).fill("**resize**");
  await expect(count(page)).toHaveText(/^\d\/4$/);
  await field(page).press("Shift+Enter");
  expect(await current(page)).toEqual([{ text: "**resize**", visible: true }]);
  await page.evaluate(async () => {
    const active = [...(CSS.highlights.get("find-current") ?? [])][0];
    const line = active?.startContainer.parentElement?.closest(".code-line");
    if (!line) {
      throw new Error("missing matched code line");
    }
    const plain = Object.assign(document.createElement("span"), {
      textContent: "The **resize** path 350",
    });
    line.replaceChildren(plain);
    await Promise.resolve();
    (plain.firstChild as Text).data = "The ";
    line.append(
      Object.assign(document.createElement("span"), { textContent: "**resize**" }),
      Object.assign(document.createElement("span"), { textContent: " path 350" }),
    );
  });
  expect(await current(page)).toEqual([{ text: "**resize**", visible: true }]);
  await field(page).press("Escape");
  await expect(find(page)).toHaveCount(0);

  await open("app.zip");
  await expect(page.locator(".file-summary")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(find(page)).toHaveCount(0);
});

test("finds text in the scrollback of a terminal", async ({ page, isolatedDaemon }) => {
  test.setTimeout(60_000);
  await converse(page, isolatedDaemon, ["hello"]);
  await page.keyboard.press("Meta+j");
  const terminal = page.locator(".terminal");
  await expect(terminal.locator(".terminal-run").first()).toBeVisible();
  await page.keyboard.type(
    `clear; i=0; while [ $i -lt 3000 ]; do if [ $((i % 1000)) = 7 ]; then echo "wal""rus $i"; else echo "row $i"; fi; i=$((i+1)); done; echo fini""shed`,
  );
  await page.keyboard.press("Enter");
  await expect(terminal).toContainText("finished", { timeout: 20_000 });
  const surface = page.locator(".surface", { has: terminal });
  const shortcut = process.platform === "darwin" ? "Meta+f" : "Control+Shift+F";
  await page.keyboard.press(shortcut);
  await expect(field(surface)).toBeFocused();
  await field(surface).fill("walrus");
  await expect(count(surface)).toHaveText("3/3");
  await expect(terminal).toContainText("walrus 2007");
  await field(surface).press("Shift+Enter");
  await expect(count(surface)).toHaveText("2/3");
  await expect(terminal).toContainText("walrus 1007");
  await field(surface).press("Enter");
  await field(surface).press("Enter");
  await expect(count(surface)).toHaveText("1/3");
  await expect(terminal).toContainText("walrus 7");
  const mark = await box(terminal.locator(".terminal-match[data-current]"));
  const text = await box(terminal.locator(".terminal-run", { hasText: "walrus 7" }));
  expect(mark.y).toBeCloseTo(text.y, 0);
  expect(mark.x).toBeCloseTo(text.x, 0);
  expect(mark.width).toBeCloseTo((text.width / "walrus 7".length) * "walrus".length, 0);

  await field(surface).press("Escape");
  await expect(terminal.locator(".terminal-match")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  await page.keyboard.type("echo back-to-shell");
  await expect(terminal).toContainText("echo back-to-shell");
});

test("the shortcut focuses the search of the settings", async ({ page, isolatedDaemon }) => {
  await converse(page, isolatedDaemon, ["hello"]);
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  await page.keyboard.press("ControlOrMeta+f");
  const input = page.getByRole("searchbox", { name: "Search settings" });
  await expect(input).toBeFocused();
  await expect(find(page)).toHaveCount(0);
  await input.fill("host");
  await page.getByRole("button", { name: "Hide sidebar" }).focus();
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("shortcut");
  await expect(input).toHaveValue("shortcut");
});

test("the selection becomes the search", async ({ page, isolatedDaemon }) => {
  test.skip(process.platform !== "darwin", "only macOS has a shortcut for the selection");
  await converse(page, isolatedDaemon, ["walrus and seal and walrus"]);
  await page
    .locator(".user-text")
    .evaluate((element) =>
      window.getSelection()?.setBaseAndExtent(element.firstChild!, 11, element.firstChild!, 15),
    );
  await page.keyboard.press("Meta+e");
  await expect(field(page)).toHaveValue("seal");
  await expect(count(page)).toHaveText("1/2");
});
