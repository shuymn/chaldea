import { expect } from "@playwright/test";

import { test } from "./daemon";
import { capture, command, composer, openSession, paneWith, prompt } from "./page";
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
  const footer = subagents.getByRole("group", { name: "Subagent" });
  await expect(footer).toContainText("Waiting for approval");
  await expect(footer).toContainText("Swift 1Medium");
  await expect(footer.getByRole("img", { name: "Context 25%" })).toBeVisible();
  await expect(subagents.locator(".composer")).toHaveCount(0);
  await expect(subagents.getByRole("textbox")).toHaveCount(0);
  const approval = subagents.getByRole("region", { name: "Approval request" });
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(subagents.locator(".answer")).toContainText("Counting");
  await expect(footer).toContainText("Working…");
  await capture(page, "read-only.png");
  await footer.getByRole("button", { name: "Stop" }).click();
  await expect(footer).toContainText("Completed");
  await expect(footer.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(paneWith(page, "Chat").locator(".answer")).toContainText("the child stopped");
  await expect(composer(page)).toHaveCount(1);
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
