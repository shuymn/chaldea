import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { expect, type Page } from "@playwright/test";

import { test } from "./daemon";
import { box, composer, prompt, startSession } from "./page";
import { observeProblems } from "./problems";

const shots = "/tmp/chaldea-golden-shots";
const positive = "rgb(117, 190, 149)";
const negative = "rgb(232, 144, 137)";

const footer = (page: Page) => page.locator(".assistant-message .message-footer");
const steps = (page: Page) => page.locator(".step-row");

async function capture(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(shots, name), animations: "disabled" });
}

async function expectSingleLineSteps(page: Page, count: number): Promise<void> {
  await expect(steps(page)).toHaveCount(count);
  for (const step of await steps(page).all()) {
    expect((await box(step)).height).toBeLessThanOrEqual(30);
    expect(await step.locator(".step-target").textContent()).not.toContain("\n");
  }
  expect(await page.locator("body").innerText()).not.toContain("```");
}

async function headingGaps(page: Page, name: string) {
  return page.getByRole("heading", { name, level: 2 }).evaluate((heading) => {
    const { top, bottom } = heading.getBoundingClientRect();
    return {
      above: top - (heading.previousElementSibling?.getBoundingClientRect().bottom ?? NaN),
      below: (heading.nextElementSibling?.getBoundingClientRect().top ?? NaN) - bottom,
    };
  });
}

test.beforeAll(() => {
  mkdirSync(shots, { recursive: true });
});

test("discloses a claude turn in two stages", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);
  await startSession(page, "trace:claude");
  await expect(footer(page)).toHaveCount(1);

  for (const name of ["動く仕組み", "中身の構成"]) {
    await expect(page.getByRole("heading", { name, level: 2 })).toHaveCSS("font-size", "18px");
    const { above, below } = await headingGaps(page, name);
    expect(above).toBeGreaterThanOrEqual(below);
    expect(below).toBeGreaterThanOrEqual(10);
  }
  await expect(page.locator(".answer table")).toBeVisible();
  await expect(page.getByRole("img", { name: "Context 21%" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("0.0412");

  const fold = page.getByRole("button", { name: /^Read 1 file, edited 1 file, ran 1 command · / });
  expect((await box(fold)).height).toBe(32);
  await fold.click();
  await expectSingleLineSteps(page, 3);
  await expect(page.locator(".step-detail")).toHaveCount(0);
  await expect(page.locator(".diff-added")).toHaveText("+3");
  await expect(page.locator(".diff-added")).toHaveCSS("color", positive);
  await expect(page.locator(".diff-removed")).toHaveText("−2");
  await expect(page.locator(".diff-removed")).toHaveCSS("color", negative);
  await fold.scrollIntoViewIfNeeded();
  await capture(page, "01-claude-markdown-and-stage1.png");

  await steps(page).filter({ hasText: "Edited" }).click();
  await expect(page.locator(".step-detail")).toHaveCount(1);
  await expect(page.locator(".diff-row[data-type=added]")).toHaveCount(3);
  await expect(page.locator(".diff-row[data-type=removed]")).toHaveCount(2);
  await expect(page.locator(".diff-row[data-type=added]").first()).toHaveCSS("color", positive);

  await steps(page).filter({ hasText: "Ran" }).click();
  await expect(page.locator(".step-detail")).toHaveCount(2);
  await expect(page.locator(".step-output")).toHaveText(
    "src/hooks/useSession.ts:14:export function useSession()\nsrc/views/Home.tsx\nsrc/views/Detail.tsx",
  );
  expect(await page.locator("body").innerText()).not.toContain("```");
  await fold.scrollIntoViewIfNeeded();
  await capture(page, "02-claude-stage2-diff-and-bash.png");
  expect(problems).toEqual([]);
});

test("keeps a codex turn in order and quotes only its answer", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);
  await startSession(page, "trace:codex");
  await expect(footer(page)).toHaveCount(1);

  const segments = page.locator(".assistant-message > *");
  await expect(segments).toHaveClass([
    /^turn-notice$/,
    /^answer$/,
    /^fold$/,
    /^answer$/,
    /^fold$/,
    /^answer$/,
    /^message-footer$/,
  ]);
  const first = page.locator(".answer").first();
  await expect(first).toHaveText("README とエントリポイントを先に確認します。");
  const firstBox = await box(first);
  expect(firstBox.y + firstBox.height).toBeLessThanOrEqual(
    (await box(page.locator(".fold").first())).y,
  );
  const notice = page.getByRole("note");
  await expect(notice).toContainText("Under-development features enabled");
  await expect(notice).not.toHaveCSS("color", "rgb(214, 162, 47)");
  await expect(page.locator(".answer", { hasText: "Under-development" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Connected to local sandbox");

  for (const fold of await page.locator(".fold-trigger").all()) {
    await fold.click();
  }
  await page.mouse.move(0, 0);
  await expectSingleLineSteps(page, 3);
  await expect(page.locator(".step-exit")).toHaveText("exit 1");
  await expect(page.locator(".step-exit")).toHaveCSS("color", negative);
  await capture(page, "03-codex-interleaved-heredoc-notice.png");

  await steps(page).filter({ hasText: "python3" }).click();
  await expect(page.locator(".step-output")).toHaveText("line 1\nline 2");
  const command = page.locator(".step-command");
  expect((await command.innerText()).split("\n")).toHaveLength(12);
  await page.getByRole("button", { name: "Show full command" }).click();
  expect((await command.innerText()).split("\n").length).toBeGreaterThan(40);

  await footer(page).getByRole("button", { name: "Quote message" }).click();
  await expect(prompt(page).locator(".quote-chip")).toHaveText([
    /^認証ミドルウェアの初期化順序が原因でした。結果は以下のとおりです。$/,
  ]);
  await expect(prompt(page)).not.toContainText(">");
  await prompt(page).fill("");
  expect(problems).toEqual([]);
});

test("answers an antigravity approval above the composer", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);
  await startSession(page, "trace:antigravity");
  const approval = page.getByRole("region", { name: "Approval request" });
  await expect(approval).toContainText("Run command");
  await expect(approval).toContainText("cwd: /");
  await expect(approval.locator(".approval-command")).toHaveText(
    "go test ./internal/...\ngo vet ./...",
  );
  await expect(approval.locator(".approval-count")).toHaveCount(0);
  const actions = approval.getByRole("button");
  await expect(actions).toHaveText(["Decline", "Allow for session", "Approve"]);
  const positions = await Promise.all((await actions.all()).map((action) => box(action)));
  expect(positions.map(({ height }) => height)).toEqual([32, 32, 32]);
  expect(positions.map(({ x }) => x)).toEqual(
    positions.map(({ x }) => x).toSorted((a, b) => a - b),
  );
  await expect(page.locator(".fold")).toContainText("Running go test ./internal/... …");
  const dock = await box(approval);
  const surface = await box(composer(page));
  expect(dock).toMatchObject({ x: surface.x, width: surface.width });
  expect(dock.y + dock.height + 8).toBe(surface.y);
  await capture(page, "04-antigravity-approval-dock.png");

  const answered = page.waitForRequest((request) =>
    Boolean(request.postData()?.includes("permission.respond")),
  );
  await actions.filter({ hasText: "Approve" }).click();
  expect((await answered).postDataJSON().payload).toMatchObject({ optionId: "allow" });
  await expect(approval).toHaveCount(0);
  await expect(page.getByRole("log")).toContainText("テストと vet はすべて成功しました。");
  await expect(footer(page)).toHaveCount(1);
  await expect(page.locator(".fold")).toContainText("Ran go test ./internal/... … · ");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(problems).toEqual([]);
});
