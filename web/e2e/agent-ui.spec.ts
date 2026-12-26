import { expect, type Locator } from "@playwright/test";

import { test } from "./daemon";
import { box, capture, command, composer, openSession, paneWith, prompt } from "./page";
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

test("answers a question from the keyboard, apart from the composer", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "noted");
  const card = page.getByRole("region", { name: "Question" });
  const options = card.getByRole("radio");
  await expect(options).toHaveText(["1East", "2West"]);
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
  await custom.click();
  await page.keyboard.type("12");
  await expect(custom).toHaveValue("12");
  await expect(options.last()).toBeChecked();
  await capture(page, "question-card.png");
  await custom.fill("");
  await options.last().click();
  await expect(options.last()).not.toBeChecked();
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
  const compaction = page.getByRole("button", { name: "Compacted context" });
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
  ]);
  await expect(page.getByText("Closed tabs")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test.describe("context reset", () => {
  test.use({ agentEnvironment: { FAKE_AGENT_ANTIGRAVITY: "1" } });

  test("follows the turn that was cleared", async ({ isolatedDaemon: daemon, page }) => {
    const sessionId = await openSession(page, daemon, "wait");
    await expect(page.locator(".fold")).toContainText("Watching the build");
    for (const text of ["check the logs", "check the tests"]) {
      await prompt(page).fill(text);
      await prompt(page).press("Enter");
      await expect(page.locator(".user-bubble").last()).toHaveText(text);
    }
    await expect(page.locator(".turn")).toHaveCount(1);
    await expect(page.locator(".queue-row")).toHaveCount(0);
    await command(page, daemon, "session.cancel", { sessionId });
    await expect(composer(page).getByRole("button", { name: "Send" })).toBeVisible();
    await prompt(page).fill("/clear");
    await prompt(page).press("Enter");

    const reset = page.locator(".context-reset");
    const turns = page.locator(".turn");
    const settled = async () => {
      await expect(turns).toHaveCount(2);
      await expect(turns.first().locator(".user-bubble")).toHaveCount(3);
      await expect(turns.first().locator(".context-reset")).toHaveCount(0);
      await expect(turns.last()).toHaveText("Context reset — started a new agent session");
    };
    await settled();
    await page.reload();
    await settled();
    await prompt(page).fill("start over");
    await prompt(page).press("Enter");
    await expect(turns).toHaveCount(3);
    await expect(turns.last()).toContainText("echo: start over");
    await expect(turns.nth(1)).toHaveText("Context reset — started a new agent session");
    await expect(reset).toHaveCount(1);
  });
});

test("collects side chats in one tab, settles them and reopens closed ones", async ({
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
  await page.getByRole("button", { name: "New side chat" }).click();
  await expect(page.locator(".band-tab[data-active]")).toHaveText("Side chat");
  await expect(prompt(page)).toBeFocused();
  await prompt(page).fill("compare caches");
  await prompt(page).press("Enter");
  await expect(page.locator(".answer")).toContainText("compare caches");
  await expect(page.locator(".band-tab[data-active]")).toHaveText("compare caches");
  await expect(tab).toHaveText("Side chats · 1");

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
  const header = page.locator(".subagent-header");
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
  await page.getByRole("button", { name: "New tab" }).first().click();
  const closed = page.getByRole("group", { name: "Closed tabs" }).getByRole("menuitem");
  await expect(closed).toHaveText(["compare caches"]);
  await expect(page.getByRole("menuitem", { name: "Side chats" })).toHaveText("Side chats2");
  await capture(page, "closed-tabs.png");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await row("compare caches").hover();
  await row("compare caches").getByRole("button", { name: "Settle" }).click();
  await expect(tab).toHaveText("Side chats · 1");
  const shelf = page.getByRole("button", { name: "Settled" });
  await expect(shelf).toHaveText("Settled1");
  await page.getByRole("button", { name: "New tab" }).first().click();
  await expect(page.getByRole("menuitem", { name: "New terminal" })).toBeVisible();
  await expect(closed).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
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
