import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, type Locator } from "@playwright/test";

import { test } from "./daemon";
import { box, callTool, capture, command, composer, openSession, paneWith, prompt } from "./page";
import { observeProblems } from "./problems";

test("answers or skips a form with several questions", async ({ isolatedDaemon: daemon, page }) => {
  await openSession(page, daemon, "form");
  const form = page.getByRole("region", { name: "Question" });
  await expect(form.locator(".question-title")).toHaveText(["Which channel?", "What changed?"]);
  const answer = form.getByRole("button", { name: "Answer" });
  await expect(answer).toBeDisabled();
  await form.getByRole("radio", { name: "Beta" }).click();
  await expect(answer).toBeDisabled();
  await form.getByRole("textbox", { name: "Custom answer" }).fill("Faster resizing");
  await capture(page, "question-form.png");
  await answer.click();
  await expect(form).toHaveCount(0);
  await expect(page.locator(".answer").last()).toContainText(
    '{"action":"accept","content":{"channel":"beta","notes":"Faster resizing"}}',
  );

  await prompt(page).fill("form");
  await prompt(page).press("Enter");
  await form.getByRole("button", { name: "Skip" }).click();
  await expect(form).toHaveCount(0);
  await expect(page.locator(".answer").last()).toContainText('{"action":"decline"}');
  await expect(page.locator(".question-trace")).toHaveText([
    "↳ Answered · Which channel? — Beta · What changed? — Faster resizing",
    "↳ Skipped question · Which channel? · What changed?",
  ]);
});

const customAnswer = (field: Locator) => field.getByRole("textbox", { name: "Custom answer" });
const activeKeys = (field: Locator) => field.locator(".question-key:not([data-inactive])");
const inactiveKeys = (field: Locator) => field.locator(".question-key[data-inactive]");

test("divides a form and walks it from the keyboard", async ({ isolatedDaemon: daemon, page }) => {
  await openSession(page, daemon, "survey");
  const form = page.getByRole("region", { name: "Question" });
  const fields = form.locator(".question-field");
  const progress = form.locator(".question-form-header .question-progress");
  await expect(form.locator(".question-form-title")).toHaveText("Questions");
  await expect(progress).toHaveText("0/5");
  await expect(form.locator(".question-index")).toHaveText(["1.", "2.", "3.", "4.", "5."]);
  await expect(form.locator(".question-index").first()).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  const eyebrows = form.locator(".question-eyebrow");
  await expect(eyebrows).toHaveText(["Owner", "Region", "Window", "Notes"]);
  await expect(form.locator(".question-title")).toHaveText([
    "Who approves the rollout?",
    "Who is on call?",
    "Which region goes first?",
    "When should it start?",
    "Anything else?",
  ]);
  const region = fields.nth(2);
  const start = fields.nth(3);
  const [index, heading, option] = [
    await box(region.locator(".question-index")),
    await box(region.locator(".question-prompt")),
    await box(region.getByRole("radio").first()),
  ];
  expect(index.x + index.width).toBeLessThan(heading.x);
  expect(Math.abs(index.y - heading.y)).toBeLessThan(4);
  expect(option.x).toBeCloseTo(heading.x, 0);

  await expect(activeKeys(region)).toHaveText(["1", "2"]);
  await expect(inactiveKeys(start)).toHaveText(["1", "2", "3"]);
  await expect(inactiveKeys(start).first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await customAnswer(fields.nth(0)).fill("Release team");
  await customAnswer(fields.nth(0)).press("Enter");
  await expect(customAnswer(fields.nth(1))).toBeFocused();
  await expect(progress).toHaveText("1/5");
  await page.keyboard.type("Platform");
  await page.keyboard.press("Enter");
  await expect(region.getByRole("radio", { name: "East" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(region.getByRole("radio", { name: "East" })).toBeChecked();
  await page.keyboard.press("2");
  await expect(region.getByRole("radio", { name: "West" })).toBeChecked();

  const morning = start.getByRole("radio", { name: "Morning" });
  await start.scrollIntoViewIfNeeded();
  const label = morning.locator(".question-label");
  const before = await box(label);
  await start.locator(".question-title").click();
  await expect(inactiveKeys(region)).toHaveText(["1", "2"]);
  await expect(activeKeys(start)).toHaveText(["1", "2", "3"]);
  expect(await box(label)).toEqual(before);
  await page.keyboard.press("3");
  await expect(start.getByRole("radio", { name: "Night" })).toBeChecked();
  await expect(region.getByRole("radio", { name: "West" })).toBeChecked();
  await expect(progress).toHaveText("4/5");
  await capture(page, "question-divided.png");

  await customAnswer(fields.nth(4)).fill("Watch latency");
  await customAnswer(fields.nth(4)).press("Enter");
  await expect(form).toHaveCount(0);
  await expect(page.locator(".answer").last()).toContainText(
    '{"action":"accept","content":{"contact":"Platform","notes":"Watch latency",' +
      '"owner":"Release team","region":"west","window":"night"}}',
  );
});

test("returns to a required question or submits with the modifier", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "form");
  const form = page.getByRole("region", { name: "Question" });
  const custom = form.getByRole("textbox", { name: "Custom answer" });
  await custom.fill("Faster resizing");
  await custom.press("Enter");
  await expect(form.getByRole("radio", { name: "Stable" })).toBeFocused();
  await page.keyboard.press("2");
  await expect(form.getByRole("radio", { name: "Beta" })).toBeChecked();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(form).toHaveCount(0);
  await expect(page.locator(".answer").last()).toContainText(
    '{"action":"accept","content":{"channel":"beta","notes":"Faster resizing"}}',
  );
});

test("answers a question from the keyboard, apart from the composer", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "noted");
  const card = page.getByRole("region", { name: "Question" });
  const options = card.getByRole("radio");
  await expect(options).toHaveText(["1East", "2West"]);
  await expect(card.locator(".question-eyebrow")).toHaveText("Region");
  const [cardBox, composerBox] = [await box(card), await box(composer(page))];
  expect(composerBox.y - cardBox.y - cardBox.height).toBeCloseTo(8, 0);
  await prompt(page).fill("a draft");
  const custom = card.getByRole("textbox", { name: "Custom answer" });
  await expect(custom).toHaveAttribute("placeholder", "Or type your own answer…");
  const [optionBox, customBox] = [await box(options.last()), await box(custom)];
  expect(customBox.y).toBeGreaterThan(optionBox.y + optionBox.height);
  expect(customBox.width).toBeCloseTo(optionBox.width, 0);
  expect(customBox.height).toBe(32);
  await expect(card.locator(".dock-actions").getByRole("button")).toHaveText(["Skip", "Answer"]);
  await card.locator(".question-title").click();
  await page.keyboard.press("2");
  await expect(options.last()).toBeChecked();
  await options.first().focus();
  await page.keyboard.press("Enter");
  await expect(options.first()).toBeChecked();
  await expect(options.last()).not.toBeChecked();
  await page.keyboard.press("Enter");
  await expect(options.first()).not.toBeChecked();
  await options.last().focus();
  await page.keyboard.press("Enter");
  await expect(options.last()).toBeChecked();
  await expect(card).toBeVisible();
  await custom.click();
  await page.keyboard.type("12");
  await expect(custom).toHaveValue("12");
  await expect(options.last()).not.toBeChecked();
  await options.last().click();
  await expect(options.last()).toBeChecked();
  await expect(custom).toHaveValue("");
  await capture(page, "question-card.png");
  await custom.fill("Both");
  await custom.press("Enter");
  await expect(card).toHaveCount(0);
  await expect(page.locator(".answer")).toContainText(
    '{"action":"accept","content":{"region":"None of the above","region_note":"Both"}}',
  );
  await expect(page.locator(".question-trace")).toHaveText("↳ Answered · Which region? — Both");
  await expect(prompt(page)).toHaveText("a draft");
  await page.reload();
  await expect(page.locator(".question-trace")).toHaveText("↳ Answered · Which region? — Both");
});

test("shows the warning of a lasting approval", async ({ isolatedDaemon: daemon, page }) => {
  await openSession(page, daemon, "permit curl https://example.com");
  const approval = page.getByRole("region", { name: "Approval request" });
  await expect(approval.locator(".approval-warning")).toHaveText(
    "Later requests to any address run unasked.",
  );
  await approval.getByRole("button", { name: "Allow for session" }).click();
  await expect(page.locator(".answer")).toContainText('"optionId":"always"');
});

test("follows plans and a compaction through a turn", async ({ isolatedDaemon: daemon, page }) => {
  const problems = await observeProblems(page);
  const sessionId = await openSession(page, daemon, "plan");
  const plans = page.locator(".plan");
  await expect(plans).toHaveCount(2);
  await expect(plans.first().locator(".fold-trigger")).toHaveText("Plan1/3");
  await expect(plans.first().locator(".plan-item")).toHaveText([
    "Read the parser",
    "Fix the parser",
    "Run the tests",
  ]);
  await expect(plans.first().getByRole("img")).toHaveCount(3);
  await expect(plans.first().getByRole("img", { name: "In progress" })).toHaveCount(1);
  await expect(plans.last().getByRole("heading", { name: "Rollout" })).toBeVisible();
  await expect(page.getByText("Compacting context…")).toBeVisible();
  await capture(page, "plan.png");

  await command(page, daemon, "session.cancel", { sessionId });
  const compaction = page.getByRole("button", { name: "Context compacted" });
  await compaction.click();
  await expect(page.getByText("Kept the parser notes")).toBeVisible();
  await expect(plans).toHaveCount(1);
  await expect(plans.locator(".fold-trigger")).toHaveText("Plan3/3");
  await expect(plans.locator(".plan-item")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("watches and stops a subagent that its parent runs", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const problems = await observeProblems(page);
  await openSession(page, daemon, "native");
  const bar = page.locator(".subagent-bar").filter({ hasText: "Counter" });
  await bar.click();
  const subagents = paneWith(page, "Subagents");
  const header = subagents.locator(".subagent-header");
  await expect(header).toContainText("Waiting for approval");
  await expect(header).toContainText("Swift 1Medium");
  await expect(header.getByRole("img", { name: "Context 25%" })).toBeVisible();
  expect((await box(header)).height).toBe(36);
  const status = header.locator(".subagent-status > *");
  await expect(status.nth(0)).toHaveAccessibleName("Context 25%");
  await expect(status.nth(1)).toHaveText("Swift 1Medium");
  await expect(subagents.locator(".composer")).toHaveCount(0);
  await expect(subagents.getByRole("textbox")).toHaveCount(0);
  const approval = subagents.getByRole("region", { name: "Approval request" });
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(subagents.locator(".answer")).toContainText("Counting");
  await expect(header).toContainText("Working…");
  await expect(subagents.locator(".composer-dock")).toBeHidden();
  await capture(page, "read-only.png");
  await header.getByRole("button", { name: "Open in a tab" }).click();
  await expect(subagents.locator(".band-tab[data-active]")).toHaveText("Counter");
  await expect(header).toContainText("Swift 1Medium");
  await expect(header).toContainText("Working…");
  await expect(header.locator(".subagent-title")).toHaveCount(0);
  await expect(header.locator(".subagent-state")).toHaveCSS("font-size", "12px");
  await expect(header.locator(".agent-model")).toHaveCSS("color", "rgb(246, 246, 246)");
  await expect(header.getByRole("button", { name: "Subagents" })).toHaveCount(0);
  await expect(header.getByRole("button", { name: "Open in a tab" })).toHaveCount(0);
  await capture(page, "read-only-tab.png");
  await header.getByRole("button", { name: "Stop" }).click();
  await expect(header).toContainText("Completed");
  await expect(header.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(paneWith(page, "Chat").locator(".answer")).toContainText("the child stopped");
  await expect(composer(page)).toHaveCount(1);
  await subagents.getByRole("button", { name: "Close Counter" }).click();
  await page.getByRole("button", { name: "New tab" }).first().click();
  await expect(page.getByRole("menuitem")).toHaveText([
    "New terminal",
    "New side chat",
    "Side chats",
    "Subagents",
    "Artifacts",
  ]);
  expect(problems).toEqual([]);
});

test("shows only the compaction of a silent command", async ({ isolatedDaemon: daemon, page }) => {
  await openSession(page, daemon, "main work");
  await expect(page.locator(".answer")).toContainText("echo: main work");
  await prompt(page).fill("/compact");
  await prompt(page).press("Enter");
  const turn = page.locator(".turn").last();
  await expect(turn.locator(".fold-status")).toContainText("Compacting context…");
  const settled = async () => {
    await expect(turn.locator(".assistant-message")).toHaveText(/^Context compacted\d\d:\d\d$/);
    await expect(turn.locator(".fold-status")).toHaveCount(0);
    await expect(turn.locator(".assistant-message .message-footer")).toHaveCount(0);
  };
  await settled();
  await page.reload();
  await settled();
});

test("cites a subagent that its parent runs", async ({ isolatedDaemon: daemon, page }) => {
  await openSession(page, daemon, "native");
  await page.locator(".subagent-bar").filter({ hasText: "Counter" }).click();
  const subagents = paneWith(page, "Subagents");
  await subagents.getByRole("button", { name: "Approve" }).click();
  const counting = subagents.locator(".answer").getByText("Counting");
  await counting.dblclick({ position: { x: 12, y: 10 } });
  await page.getByRole("button", { name: "Cite", exact: true }).click();
  const citation = page.getByRole("dialog", { name: "Citation" });
  await expect(citation.locator(".quote-summary")).toHaveText("Counter · Counting");
  await citation.getByRole("textbox", { name: "Comment" }).fill("How many?");
  await page.keyboard.press("Enter");
  await expect(composer(page).locator(".quote-chip")).toHaveText("How many?");
  await expect(prompt(page)).toBeFocused();
  await subagents.locator(".subagent-header").getByRole("button", { name: "Stop" }).click();
  await expect(composer(page).getByRole("button", { name: "Send" })).toBeVisible();
  await prompt(page).press("Enter");
  const quote = page.locator(".user-bubble .message-quote");
  await expect(quote).toContainText("Counter · Counting");
  await expect(page.locator(".answer").filter({ hasText: "Quote 1 from" })).toContainText(
    'from subagent "Counter"',
  );
  await subagents.getByRole("button", { name: "Subagents", exact: true }).click();
  await expect(counting).toHaveCount(0);
  await quote.click();
  await expect(counting).toBeVisible();
  await page.getByRole("button", { name: "Close Subagents" }).click();
  await quote.click();
  await expect(counting).toBeVisible();
  await subagents.getByRole("button", { name: "Open in a tab" }).click();
  await expect(page.locator('.band-tab[data-active][data-tab^="chat:"]')).toHaveCount(2);
  await quote.click();
  await expect(page.locator(".band-tab[data-active]").last()).toHaveText("Counter");
  await expect(counting).toBeVisible();
});

test("opens linked files beside the chat", async ({ isolatedDaemon: daemon, page }) => {
  const problems = await observeProblems(page);
  await page.addInitScript(() => {
    window.host = {
      copyText: async (text) => {
        document.documentElement.dataset.copied = text;
      },
    };
  });
  const root = daemon.repositories.app;
  const archive = Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.alloc(2048, 0xff)]);
  const files = {
    "dist/app one.zip": archive,
    "src/parser.ts": Array.from({ length: 80 }, (_, index) => `const line${index + 1} = 1;`).join(
      "\n",
    ),
    "docs/notes.md": "# Notes\n\nSee [the parser](../src/parser.ts:70).\n",
    "logo.svg":
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="red"/></svg>',
  };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  await page.goto(daemon.url);
  await command(page, daemon, "session.create", {
    sessionId: "files",
    repository: root,
    title: "file work",
  });
  await command(page, daemon, "session.prompt", { sessionId: "files", text: "links" });
  await page.locator(".sidebar .row-open").click();
  await expect(page.locator(".answer p > code")).toHaveText("src/parser.ts");
  await page.locator(".fold-trigger").click();
  const thought = page.locator(".step-row");
  await expect(thought).toContainText("Choosing the files");
  await expect(thought).not.toContainText("**");
  await thought.click();
  await expect(page.locator(".step-thought")).toContainText("**Choosing the `files`**");

  const link = (name: string) => page.locator(".file-link").filter({ hasText: name });
  await expect(page.locator(".file-link")).toHaveCount(7);
  const zip = link("配布用の書庫");
  const located = `${realpathSync(root)}/dist/app one.zip`;
  await expect(zip).toHaveAttribute("title", /\/dist\/app one\.zip$/);
  await expect(zip).toHaveCSS("text-decoration-line", "none");
  await expect(zip).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await zip.hover();
  await expect(zip).toHaveCSS("text-decoration-line", "underline");
  await capture(page, "file-links.png");
  let downloads = 0;
  page.on("download", () => downloads++);
  await zip.click();
  await expect(page.locator(".pane")).toHaveCount(2);
  const shown = page.locator(".file-pane");
  await expect(page.locator(".band-tab[data-active]").last()).toHaveText("app one.zip");
  await expect(shown.locator(".file-summary")).toContainText(
    "2.0 KB — Binary file cannot be previewed as text",
  );
  const header = shown.locator(".file-header");
  await expect(header).toHaveText(/\/dist\/app one\.zip·2\.0 KB$/);
  await expect(header.getByRole("button")).toHaveCount(1);
  const copied = (text: string) =>
    expect(page.locator("html")).toHaveAttribute("data-copied", text);
  const tooltip = page.locator(".tooltip");
  const copyPath = header.getByRole("button", { name: "Copy path" });
  const copyContents = header.getByRole("button", { name: "Copy contents" });
  const pathBox = await box(copyPath);
  await copyPath.click();
  await copied(join(root, "dist/app one.zip"));
  await expect(tooltip).toHaveText("Copied path");
  expect(await box(copyPath)).toEqual(pathBox);
  const tooltipBox = await box(tooltip);
  expect(tooltipBox.y).toBeGreaterThanOrEqual(pathBox.y + pathBox.height);
  await capture(page, "file-copied-path.png");
  await expect(tooltip).toHaveText("Copy path");
  await expect(copyContents).toHaveCount(0);
  await expect(shown.locator("footer")).toHaveCount(0);
  const [headerBox, paneBox] = [await box(header), await box(shown)];
  expect(headerBox).toMatchObject({ x: paneBox.x, y: paneBox.y, height: 36 });
  await expect(header).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect(downloads).toBe(0);
  expect(await box(shown.locator(".file-summary-icon"))).toMatchObject({ width: 24, height: 24 });
  await expect(shown.locator(".file-download")).toHaveCSS(
    "border-color",
    "rgba(246, 246, 246, 0.12)",
  );
  await capture(page, "file-binary.png");
  const pending = page.waitForEvent("download");
  await expect(header.getByRole("link")).toHaveCount(0);
  await shown.getByRole("link", { name: "Download" }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("app one.zip");
  expect(readFileSync(await download.path()).equals(archive)).toBe(true);
  const served = await page.request.get(
    `${daemon.url}files/files?download=1&path=${encodeURIComponent(located)}`,
  );
  expect(served.headers()["content-disposition"]).toBe('attachment; filename="app one.zip"');

  await link("the parser").click();
  await expect(page.locator(".pane")).toHaveCount(2);
  const line = shown.locator(".code-line");
  await expect(line).toHaveCount(80);
  await expect(line.nth(2)).toHaveAttribute("data-current", "true");
  await expect(line.nth(2)).toHaveCSS("background-color", "rgb(30, 49, 59)");
  await expect(line.nth(2).locator("span").nth(1)).toBeVisible();
  await copyContents.click();
  await copied(files["src/parser.ts"]);
  await line.nth(2).getByText("line3").dblclick();
  await page.getByRole("button", { name: "Cite", exact: true }).click();
  await expect(page.locator(".quote-summary")).toHaveText("parser.ts · line3");
  await page.keyboard.press("Enter");
  await expect(composer(page).locator(".quote-chip")).toHaveText("line3");
  await capture(page, "file-code.png");

  await link("the notes").click();
  await expect(shown.getByRole("heading", { name: "Notes" })).toBeVisible();
  const view = (name: string) => shown.getByRole("button", { name });
  await expect(view("View rendered")).toHaveCount(0);
  expect(await box(view("View source"))).toMatchObject({ width: 24, height: 24 });
  await expect(header.getByRole("link", { name: "Download notes.md" })).toBeVisible();
  const contentsBox = await box(copyContents);
  await copyContents.click();
  await copied(files["docs/notes.md"]);
  await expect(tooltip).toHaveText("Copied");
  await expect(copyContents.locator(".lucide-check")).toBeVisible();
  expect(await box(copyContents)).toEqual(contentsBox);
  await capture(page, "file-rendered.png");
  await expect(copyContents.locator(".lucide-copy")).toBeVisible();
  await view("View source").hover();
  await expect(tooltip).toHaveText("View source");
  await view("View source").click();
  await expect(view("View source")).toHaveCount(0);
  await expect(line).toHaveCount(3);
  await expect(shown.locator(".code-line[data-current]")).toHaveCount(0);
  await view("View rendered").click();
  await link("the plan").click();
  await expect(view("View rendered")).toBeVisible();
  await expect(shown.locator(".code-line[data-current]")).toHaveText([
    "",
    "See [the parser](../src/parser.ts:70).",
  ]);
  await capture(page, "file-source.png");
  await view("View rendered").click();
  await expect(shown.getByRole("heading", { name: "Notes" })).toBeVisible();
  await link("the plan").click();
  await expect(view("View rendered")).toBeVisible();
  await view("View rendered").click();
  await shown.locator(".file-link").click();
  await expect(line.nth(69)).toHaveAttribute("data-current", "true");
  await expect(line.nth(69)).toBeInViewport();
  await expect(page.locator('.band-tab[data-tab$="/src/parser.ts"]')).toHaveCount(1);

  await link("the logo").click();
  const image = shown.getByRole("img", { name: "logo.svg" });
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBe(20);
  await expect(copyContents).toHaveCount(0);
  await link("docs").last().click();
  await expect(shown).toContainText("This path is a directory");
  await expect(copyContents).toHaveCount(0);
  await expect(shown.getByRole("link")).toHaveCount(0);

  await page.getByRole("button", { name: "Close parser.ts" }).click();
  await prompt(page).press("Enter");
  const quote = page.locator(".user-bubble .message-quote");
  await expect(quote).toHaveText("parser.ts · line3");
  await quote.click();
  await expect(page.locator(".band-tab[data-active]").last()).toHaveText("parser.ts");
  await expect(line.nth(2)).toBeInViewport();
  expect(problems).toEqual([]);

  await link("Gone").click();
  await expect(shown.getByRole("alert")).toContainText("file not found");
  await expect(shown.getByRole("alert")).toHaveCSS("color", "rgb(232, 144, 137)");
  await expect(page.locator(".band-status")).toHaveText("");
  await expect(header).toContainText("/missing.txt");
  expect(downloads).toBe(1);
});

test("collects side chats in one tab, settles them and reopens them", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const problems = await observeProblems(page);
  await page.addInitScript(() => {
    window.host = {
      copyText: async (text) => {
        document.documentElement.dataset.copied = text;
      },
    };
  });
  const main = await openSession(page, daemon, "main work");
  await expect(page.locator(".answer")).toContainText("echo: main work");
  const menu = async (item: string) => {
    await page.getByRole("button", { name: "New tab" }).first().click();
    await page.getByRole("menuitem", { name: item, exact: true }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
  };
  await menu("Side chats");
  const tab = page.locator('.band-tab[data-tab="side-chats"]');
  await expect(tab).toHaveText("Side chats");
  await expect(page.getByText("No active side chats")).toBeVisible();
  await expect(page.locator(".rail-list").getByRole("button")).toHaveCount(0);
  await menu("New side chat");
  const header = page.locator(".subagent-header");
  await expect(header).toHaveText("Side chats/Side chat");
  await expect(prompt(page)).toBeFocused();
  await prompt(page).fill("compare caches");
  await prompt(page).press("Enter");
  await expect(page.locator(".answer")).toContainText("compare caches");
  await expect(header).toHaveText("Side chats/compare caches");
  await expect(tab).toHaveText("Side chats · 1");
  await header.getByRole("button", { name: "Open in a tab" }).click();
  await expect(page.locator(".band-tab[data-active]")).toHaveText("compare caches");

  const second = crypto.randomUUID();
  await command(page, daemon, "session.create", {
    sessionId: second,
    kind: "side",
    parentId: main,
    title: "name the flag",
  });
  await tab.locator(".band-tab-select").click();
  await expect(tab).toHaveText("Side chats · 2");
  const active = page.getByRole("group", { name: "Active side chats" });
  const row = (title: string) => page.locator(".rail-list .session-row").filter({ hasText: title });
  await expect(active.locator(".row-title")).toHaveText(["compare caches", "name the flag"]);
  await expect(row("compare caches").locator(".row-location")).toHaveText("Swift 1");
  expect((await box(row("compare caches"))).height).toBe(48);
  await row("compare caches").hover();
  const actions = row("compare caches").locator(".row-actions").getByRole("button");
  await expect(actions).toHaveCount(2);
  await expect(actions.first()).toHaveAccessibleName("Settle");
  await expect(actions.last()).toHaveAccessibleName("Open in a tab");
  for (const action of await actions.all()) {
    expect(await box(action)).toMatchObject({ width: 20, height: 20 });
  }
  await capture(page, "side-chats.png");

  await row("compare caches").getByRole("button", { name: "compare caches" }).click();
  await expect(header).toHaveText("Side chats/compare caches");
  await expect(composer(page)).toHaveCount(1);
  await capture(page, "side-chat-drilled.png");
  await header.getByRole("button", { name: "Side chats" }).click();

  await row("name the flag").click({ button: "right" });
  await expect(page.getByRole("menuitem")).toHaveText(["Rename", "Copy session link", "Archive"]);
  await page.getByRole("menuitem", { name: "Copy session link" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-copied", `chaldea://sessions/${second}`);
  await row("name the flag").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: "Session title" }).fill("pick a flag");
  await page.keyboard.press("Enter");
  await expect(row("pick a flag")).toHaveCount(1);

  await page.getByRole("button", { name: "Close compare caches" }).click();
  await row("compare caches").hover();
  await row("compare caches").getByRole("button", { name: "Settle" }).click();
  await expect(tab).toHaveText("Side chats · 1");
  const shelf = page.getByRole("button", { name: "Settled" });
  await expect(shelf).toHaveText("Settled1");
  await shelf.click();
  await row("compare caches").hover();
  await row("compare caches").getByRole("button", { name: "Unsettle" }).click();
  await expect(shelf).toHaveCount(0);
  await expect(tab).toHaveText("Side chats · 2");

  await row("pick a flag").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(active.locator(".row-title")).toHaveText(["compare caches"]);
  await row("compare caches")
    .locator(".row-open")
    .click({ modifiers: ["Meta"] });
  await expect(page.locator(".band-tab[data-active]")).toHaveText("compare caches");
  await expect(header).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("lists the artifacts of a session and its side chats", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const main = await openSession(page, daemon, "main work");
  const side = crypto.randomUUID();
  await command(page, daemon, "session.create", { sessionId: side, kind: "side", parentId: main });
  const register = (sessionId: string, kind: string, title: string, path?: string) =>
    command(page, daemon, "artifact.register", {
      sessionId,
      kind,
      title,
      content: `<p>${title}</p>`,
      ...(path !== undefined && { path }),
    });
  const add = async (item: string) => {
    await page.getByRole("button", { name: "New tab" }).first().click();
    const entry = page.getByRole("menuitem", { name: item });
    const text = await entry.textContent();
    await entry.click();
    return text;
  };
  expect(await add("Artifacts")).toBe("Artifacts");
  const tab = page.locator('.band-tab[data-tab="artifacts"]');
  await expect(tab).toHaveText("Artifacts");
  await expect(page.getByText("No artifacts")).toBeVisible();
  await register(main, "widget", "Latency");
  await register(side, "markdown", "Notes", "docs/notes.md");
  const rows = page.locator(".rail-list .session-row");
  await expect(rows).toHaveText(["NotesMarkdown · notes.md", "LatencyWidget · Revision 1"]);
  await register(main, "widget", "Latency");
  const listed = async () => {
    await expect(rows).toHaveText(["LatencyWidget · Revision 2", "NotesMarkdown · notes.md"]);
    await expect(tab).toHaveText("Artifacts · 2");
  };
  await listed();
  expect((await box(rows.first())).height).toBe(48);
  await capture(page, "artifacts.png");
  await page.reload();
  await listed();

  const pane = await box(page.locator(".pane"));
  const row = await box(rows.first());
  await page.mouse.move(row.x + 40, row.y + 20);
  await page.mouse.down();
  await page.mouse.move(pane.x + pane.width * 0.95, pane.y + pane.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator(".pane")).toHaveCount(2);
  await expect(page.locator(".pane").last().locator(".band-tab")).toHaveText(["Latency"]);
  await page.locator(".rail-list").getByRole("button", { name: "Latency", exact: true }).click();
  await expect(page.locator('.band-tab[data-tab^="canvas:"]')).toHaveCount(1);
  await rows.last().hover();
  await rows.last().getByRole("button", { name: "Open in a tab" }).click();
  await expect(page.getByRole("article", { name: "Notes" })).toBeVisible();
  await page.getByRole("button", { name: "Close Notes" }).click();
  expect(await add("Artifacts")).toBe("Artifacts2");
});

test("drags a side chat out of its list and a view out of the menus", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const main = await openSession(page, daemon, "main work");
  await command(page, daemon, "session.create", {
    sessionId: crypto.randomUUID(),
    kind: "side",
    parentId: main,
    title: "aside",
  });
  const dragTo = async (source: Locator, edge: number) => {
    const from = await box(source);
    const to = await box(page.locator(".pane").first());
    await page.mouse.move(from.x + 40, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width * edge, to.y + to.height / 2, { steps: 8 });
    await expect(page.locator(".drop-preview")).toBeVisible();
    await page.mouse.up();
  };
  await page.getByRole("button", { name: "New tab" }).click();
  await dragTo(page.getByRole("menuitem", { name: "Side chats" }), 0.95);
  await expect(page.locator(".pane")).toHaveCount(2);
  const list = page.locator(".rail-list");
  await dragTo(list.locator(".session-row"), 0.05);
  await expect(page.locator(".pane")).toHaveCount(3);
  await expect(page.locator(".pane").first().locator(".band-tab")).toHaveText(["aside"]);
  await expect(list).toBeVisible();
});

test("opens a created session from its link", async ({ isolatedDaemon: daemon, page }) => {
  const main = await openSession(page, daemon, "main work");
  await expect(page.locator(".answer")).toContainText("echo: main work");
  const created = await callTool(page, daemon, main, "session_create", {
    prompt: "carry on",
    title: "Created work",
    handoff: true,
  });
  await prompt(page).fill(
    `see [the new session](chaldea://sessions/${created}) and [a lost one](chaldea://sessions/gone)`,
  );
  await prompt(page).press("Enter");
  const links = page.locator(".answer .file-link");
  await expect(links).toHaveText(["the new session", "a lost one"]);
  await expect(links.first().locator(".harness-glyph")).toHaveCount(1);
  await expect(links.last().locator(".lucide-message-square")).toHaveCount(1);
  await capture(page, "session-links.png");
  await links.first().focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/sessions/${created}$`));
  await expect(page.locator(".handoff-row")).toContainText("Context from main work");
  await capture(page, "created-session.png");
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`#/sessions/${main}$`));
  await links.first().click();
  await expect(page).toHaveURL(new RegExp(`#/sessions/${created}$`));
});

test.describe("forking", () => {
  test.use({ agentEnvironment: { FAKE_AGENT_FORK: "1" } });

  test("forks a side chat from its main chat", async ({ isolatedDaemon: daemon, page }) => {
    const main = await openSession(page, daemon, "main work");
    await expect(page.locator(".answer")).toContainText("echo: main work");
    await command(page, daemon, "session.config.set", {
      sessionId: main,
      configId: "model",
      value: "deep",
    });
    await command(page, daemon, "session.config.set", { sessionId: main, modeId: "edit" });
    const trigger = page.getByRole("button", { name: "Agent configuration" });
    await expect(trigger).toHaveText("Deep 2Medium");
    await page.getByRole("button", { name: "New tab" }).click();
    await page.getByRole("menuitem", { name: "New side chat" }).click();
    await expect(page.locator(".handoff-armed")).toHaveText(
      "Branches from the main chat on your first message",
    );
    await expect(trigger).toHaveText("Deep 2Medium");
    await prompt(page).fill("what now?");
    await prompt(page).press("Enter");
    await expect(page.locator(".answer")).toHaveText("echo: what now?");
    const divider = page.locator(".handoff-row");
    const settled = async () => {
      await expect(divider).toHaveText(/^Forked from the main chat\d\d:\d\d$/);
      await expect(divider.getByRole("button")).toHaveCount(0);
      await expect(page.locator(".handoff-armed")).toHaveCount(0);
    };
    await settled();
    await trigger.click();
    await expect(page.getByRole("button", { name: "Permission" })).toHaveText("Auto-accept edits");
    await page.keyboard.press("Escape");
    await capture(page, "forked.png");
    await page.reload();
    await settled();
  });
});

test("offers modes the target gained to an idle session once its settings open", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const session = await openSession(page, daemon, "hello");
  await expect(page.locator(".answer")).toContainText("echo: hello");
  await daemon.restart({ FAKE_AGENT_FULL_ACCESS: "1" });
  let probes = 0;
  page.on("request", (request) => {
    probes += Number(request.postData()?.includes("target.probe") ?? false);
  });
  await page.goto(`${daemon.url}#/sessions/${encodeURIComponent(session)}`);
  const trigger = page.getByRole("button", { name: "Agent configuration" });
  await expect(trigger).toHaveText("Swift 1Medium");
  expect(probes).toBe(0);
  await trigger.click();
  const permission = page.getByRole("button", { name: "Permission" });
  await expect(permission).toHaveText("Ask first");
  await expect.poll(() => probes).toBeGreaterThan(0);
  await permission.click();
  await page.getByRole("menuitemradio", { name: "Full access" }).click();
  await expect(permission).toHaveText("Full access");
  await expect(trigger).toHaveText("Swift 1Medium");
});
