import { expect, type Page } from "@playwright/test";

import { test } from "./daemon";
import { box, capture, command, composer, prompt, startSession } from "./page";
import { observeProblems } from "./problems";

const trigger = (page: Page) => page.getByRole("button", { name: "Agent configuration" });
const configuration = (page: Page) => page.getByRole("dialog", { name: "Agent configuration" });
const row = (page: Page, title: string) =>
  page.locator(".session-row", { has: page.getByRole("button", { name: title, exact: true }) });
const column = (page: Page, name: string) => configuration(page).getByRole("radiogroup", { name });
const option = (page: Page, name: string) => configuration(page).getByRole("radio", { name });

async function horizontal(page: Page, name: string) {
  const { x, width } = await box(page.getByRole("dialog", { name }));
  return { x, width };
}

test("configures a new session", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);
  await expect(prompt(page)).toBeFocused();

  expect((await box(composer(page))).width).toBe(720);
  await expect(composer(page)).toHaveCSS("background-color", "rgb(46, 46, 46)");
  await expect(composer(page)).toHaveCSS("border-radius", "3px");
  await expect(page.locator(".context-ring")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New session" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await expect(trigger(page)).toContainText("Swift 1");
  await trigger(page).click();
  await expect.poll(async () => (await box(configuration(page))).width).toBe(560);
  await configuration(page).getByRole("radio", { name: "custom-agent" }).click();
  await expect(configuration(page).getByRole("radio", { name: "custom-agent" })).toBeChecked();
  await configuration(page).getByRole("radio", { name: "claude-fixture" }).click();
  await configuration(page).getByRole("radio", { name: "Deep 2" }).click();
  await configuration(page).getByRole("radio", { name: "High" }).click();
  await configuration(page).getByRole("button", { name: "Permission" }).click();
  await page.getByRole("menuitemradio", { name: "Auto-accept edits" }).click();
  await expect(configuration(page).getByRole("button", { name: "Permission" })).toHaveText(
    "Auto-accept edits",
  );
  await page.keyboard.press("Escape");
  await expect(configuration(page)).toBeHidden();
  await expect(trigger(page)).toHaveText("Deep 2High");
  expect(problems).toEqual([]);
});

test("chooses and clears the project scope", async ({ daemon, page }) => {
  await page.goto(daemon.url);
  const project = page.getByRole("combobox", { name: "Project" });
  await expect(page.getByRole("button", { name: /^Worktree/ })).toHaveCount(0);

  await project.click();
  await page.getByPlaceholder("Search repositories").fill("demo-app");
  await expect(page.getByRole("option")).toHaveText([/demo-app$/]);
  await page.getByPlaceholder("Search repositories").press("Enter");
  await expect(project).toHaveText("demo-app");
  expect((await box(page.locator(".chip"))).height).toBe(24);

  const worktree = page.getByRole("button", { name: /^Worktree/ });
  await expect(worktree).toHaveText("main");
  await worktree.click();
  await expect(page.getByRole("menuitemradio")).toHaveText([
    "main (Local)",
    "feature/divider",
    "New worktree",
  ]);
  await expect(page.getByRole("menu").getByRole("textbox")).toHaveCount(0);
  await page.getByRole("menuitemradio", { name: "feature/divider" }).click();
  await expect(worktree).toHaveText("feature/divider");
  await worktree.click();
  await page.getByRole("menuitemradio", { name: "New worktree" }).click();
  await expect(worktree).toHaveText("New worktree");

  await page.locator(".chip").hover();
  const clear = page.getByRole("button", { name: "Work without a project" });
  await clear.hover();
  await expect(page.locator(".tooltip")).toHaveText("Work without a project");
  await clear.click();
  await expect(project).toHaveText("No project");
  await expect(worktree).toHaveCount(0);
});

test("follows the selected model's effort choices", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);
  await trigger(page).click();
  const models = configuration(page).getByRole("radiogroup", { name: "Model" });
  const efforts = configuration(page).getByRole("radiogroup", { name: "Effort" });
  await models.getByRole("radio", { name: "Swift 1" }).click();
  await efforts.getByRole("radio", { name: "Persistent" }).click();
  await expect(trigger(page)).toHaveText("Swift 1Persistent");

  await models.getByRole("radio", { name: "Deep 2" }).click();
  await expect(efforts.getByRole("radio")).toHaveText(["Medium", "High"]);
  await expect(efforts.getByRole("radio", { name: "Medium" })).toBeChecked();
  await expect(trigger(page)).toHaveText("Deep 2Medium");

  await models.getByRole("radio", { name: "Swift 1" }).click();
  await expect(efforts.getByRole("radio", { name: "Persistent" })).not.toBeChecked();
  await models.getByRole("radio", { name: "Deep 2" }).click();
  await expect(efforts.getByRole("radio")).toHaveCount(2);
  await page.keyboard.press("Escape");

  await prompt(page).fill("follow the model");
  await prompt(page).press("Enter");
  await expect(page.getByRole("log")).toContainText("echo: follow the model");
  await expect(trigger(page)).toHaveText("Deep 2Medium");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("shows every option in full in a popup that never shifts", async ({ daemon, page }) => {
  await page.goto(daemon.url);
  await trigger(page).click();
  await expect(option(page, "Orchestrator (Carbon)")).toBeVisible();
  await expect(option(page, "Claude Sonnet 5.5")).toBeVisible();
  await expect.poll(async () => (await box(configuration(page))).width).toBe(560);
  const clipped = () =>
    configuration(page)
      .locator(".agent-option .truncate")
      .evaluateAll((labels) =>
        labels
          .filter(({ scrollWidth, clientWidth }) => scrollWidth > clientWidth)
          .map(({ textContent }) => textContent),
      );
  expect(await clipped()).toEqual([]);

  const before = await horizontal(page, "Agent configuration");
  for (const provider of ["custom-agent", "claude-fixture"]) {
    await option(page, provider).click();
    await expect(option(page, provider)).toBeChecked();
    await expect(option(page, "Orchestrator (Carbon)")).toBeVisible();
    expect(await horizontal(page, "Agent configuration")).toEqual(before);
    expect(await clipped()).toEqual([]);
  }
  await option(page, "Orchestrator (Carbon)").click();
  await expect(trigger(page)).toHaveText("Orchestrator (Carbon)Medium");
  await expect(column(page, "Effort").getByRole("radio")).toHaveCount(3);
  await capture(page, "05-agent-config-wide.png");
  await option(page, "Swift 1").click();
  await page.keyboard.press("Escape");

  await page.getByRole("combobox", { name: "Project" }).click();
  const search = page.getByPlaceholder("Search repositories");
  await expect(search).toBeVisible();
  const unfiltered = await horizontal(page, "Project");
  expect(unfiltered.width).toBe(384);
  for (const query of ["demo", "no such repository"]) {
    await search.fill(query);
    await expect(page.getByRole("option")).toHaveCount(query === "demo" ? 2 : 0);
    expect(await horizontal(page, "Project")).toEqual(unfiltered);
  }
  await page.keyboard.press("Escape");
});

test("filters efforts of a session whose agent is not running", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await page.goto(daemon.url);
  await trigger(page).click();
  await option(page, "Swift 1").click();
  await option(page, "Persistent").click();
  await page.keyboard.press("Escape");
  await startSession(page, "survive the restart");
  await expect(page.getByRole("log")).toContainText("echo: survive the restart");
  await expect(trigger(page)).toHaveText("Swift 1Persistent");

  await daemon.restart();
  await page.goto(daemon.url);
  await row(page, "survive the restart").click();
  await expect(trigger(page)).toHaveText("Swift 1Persistent");
  await trigger(page).click();
  const providers = column(page, "Provider").getByRole("radio");
  await expect(providers).toHaveText(["claude-fixture", "custom-agent"]);
  await expect(providers.filter({ hasText: "claude-fixture" })).toBeChecked();
  await option(page, "Deep 2").click();
  await expect(option(page, "Persistent")).toHaveCount(0);
  await expect(column(page, "Effort").getByRole("radio")).toHaveText(["Medium", "High"]);
  await expect(option(page, "Medium")).toBeChecked();
  await expect(trigger(page)).toHaveText("Deep 2Medium");
  await expect(configuration(page)).not.toHaveAttribute("aria-busy");
  await capture(page, "06-session-composer-effort.png");

  await option(page, "Swift 1").click();
  await expect(option(page, "Persistent")).not.toBeChecked();
  await expect(trigger(page)).toHaveText("Swift 1Medium");
});

test.describe("with a slow agent", () => {
  test.use({ agentEnvironment: { FAKE_AGENT_INIT_DELAY_MS: "900" } });

  test("announces loading once and starts from the cache afterwards", async ({
    isolatedDaemon: daemon,
    page,
  }) => {
    await page.goto(daemon.url);
    await trigger(page).click();
    await expect(column(page, "Model").getByRole("status")).toHaveText("Loading…");
    await expect(column(page, "Effort").getByRole("status")).toHaveText("Loading…");
    await expect(configuration(page)).toHaveAttribute("aria-busy", "true");
    await expect(option(page, "Orchestrator (Carbon)")).toBeVisible();
    await expect(option(page, "Persistent")).toBeVisible();
    await expect(configuration(page).getByRole("status")).toHaveCount(0);
    await expect(configuration(page)).not.toHaveAttribute("aria-busy");

    await daemon.restart({ FAKE_AGENT_INIT_DELAY_MS: "4000" });
    await page.goto(daemon.url);
    await trigger(page).click();
    await expect(option(page, "Orchestrator (Carbon)")).toBeVisible({ timeout: 500 });
    await expect(option(page, "Swift 1")).toBeVisible({ timeout: 500 });
  });
});

test("keeps column titles in place while choices scroll", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await trigger(page).click();
  const models = configuration(page).getByRole("radiogroup", { name: "Model" });
  const title = models.getByText("Model", { exact: true });
  const last = models.getByRole("radio", { name: "Archived 12" });
  const before = await box(title);
  await expect(last).not.toBeInViewport();
  await expect(last).toHaveCSS("color", "rgb(246, 246, 246)");
  await expect(last).toHaveCSS("font-weight", "400");
  await expect(title).toHaveCSS("color", "rgb(171, 171, 171)");
  await models.getByRole("radio", { name: "Archived 1", exact: true }).hover();
  await page.mouse.wheel(0, 1000);
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(title).toBeInViewport({ ratio: 1 });
  expect(await box(title)).toEqual(before);
  expect((await box(models)).height).toBeLessThanOrEqual(310);
  expect(problems).toEqual([]);
});

test("keeps the project chip still while it is hovered", async ({ daemon, page }) => {
  await page.goto(daemon.url);
  await page.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: "acme/webapp" }).click();
  const chip = page.locator(".chip");
  const slot = page.getByRole("button", { name: "Work without a project" });
  const worktree = page.getByRole("button", { name: /^Worktree/ });
  await expect(worktree).toHaveText("main");
  await expect(page.locator(".chip-label")).toHaveCSS("font-weight", "400");
  await prompt(page).hover();
  await expect(slot.locator(".chip-icon")).toBeVisible();
  await expect(slot.locator(".chip-clear-icon")).toBeHidden();
  const before = { chip: await box(chip), slot: await box(slot), worktree: await box(worktree) };
  expect(before.slot).toMatchObject({ width: 16, height: 16 });

  await chip.hover();
  await expect(slot.locator(".chip-icon")).toBeHidden();
  await expect(slot.locator(".chip-clear-icon")).toBeVisible();
  const after = { chip: await box(chip), slot: await box(slot), worktree: await box(worktree) };
  expect(after.chip.width - before.chip.width).toBe(0);
  expect(after).toEqual(before);
  await slot.click();
});

test("collects additional directories in one chip", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);
  const project = page.getByRole("combobox", { name: "Project" });
  const additional = page.getByRole("combobox", { name: "Additional directories" });
  await expect(project).toHaveText("No project");
  await expect(additional).toHaveCount(0);
  await project.click();
  await page.getByRole("option", { name: "acme/webapp" }).click();
  const bar = page.locator(".scope-bar");
  const height = (await box(bar)).height;
  expect(height).toBeLessThanOrEqual(26);
  expect(await box(additional)).toMatchObject({ width: 24, height: 24 });

  await additional.click();
  await expect(page.getByRole("option", { name: "acme/webapp" })).toHaveCount(0);
  for (const name of ["acme/api-server", "demo-app", "demo-library"]) {
    await page.getByRole("option", { name }).click();
  }
  const added = page.getByRole("group", { name: "Added repositories" });
  await expect(added).toContainText("Added · 3");
  await expect(additional).toHaveText("+3");
  expect((await box(additional)).height).toBe(24);
  expect((await box(bar)).height).toBe(height);
  const search = await box(page.locator(".picker-search"));
  expect((await box(added)).y).toBe(search.y + search.height);

  await added.getByRole("button", { name: "Remove acme/api-server" }).click();
  await expect(additional).toHaveText("+2");
  await expect(page.getByPlaceholder("Search repositories")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(added).toHaveCount(0);
  await prompt(page).hover();
  await additional.hover();
  await expect(page.locator(".tooltip")).toHaveText(/demo-app · .*demo-library$/);

  await additional.click();
  await added.getByRole("button", { name: "Clear all" }).click();
  await expect(added).toHaveCount(0);
  await expect(additional).toHaveText("");
  await page.getByRole("option", { name: "demo-library" }).click();
  await expect(additional).toHaveText("+1");
  await page.keyboard.press("Escape");
  await page.locator(".chip").hover();
  await page.getByRole("button", { name: "Work without a project" }).click();
  await expect(additional).toHaveCount(0);
  await project.click();
  await page.getByRole("option", { name: "acme/webapp" }).click();
  await expect(additional).toHaveText("");
  await page.getByRole("button", { name: "Work without a project" }).click();
  expect(problems).toEqual([]);
});

test("starts an isolated worktree session with an additional directory", async ({
  daemon,
  page,
}) => {
  await page.goto(daemon.url);
  await page.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: "demo-app" }).click();
  await page.getByRole("button", { name: /^Worktree/ }).click();
  await page.getByRole("menuitemradio", { name: "New worktree" }).click();
  await page.getByRole("combobox", { name: "Additional directories" }).click();
  await page.getByRole("option", { name: "demo-library" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("combobox", { name: "Additional directories" })).toHaveText("+1");

  await prompt(page).fill("isolated work");
  await prompt(page).press("Enter");
  await expect(page.getByRole("log")).toContainText("echo: isolated work");
  await expect(row(page, "isolated work").locator(".row-location")).toHaveText(
    "Local · demo-app +1",
  );
});

test("renders a finished conversation on the reading keylines", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);
  await startSession(page, "tour");

  const fold = page.getByRole("button", { name: /^Read 2 files, edited 1 file, ran 1 command · / });
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("run-1 finished")).toHaveCount(0);
  await fold.click();
  const step = page.getByRole("button", { name: /^Ran pnpm test divider/ });
  await expect(step).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("run-1 finished")).toHaveCount(0);
  await step.click();
  await expect(page.getByText("run-1 finished")).toBeVisible();
  expect((await box(fold)).height).toBe(32);
  await page.getByRole("button", { name: /^Thought/ }).click();
  const thought = page.locator(".step-thought");
  await expect(thought).toHaveCSS("font-size", "14px");
  await expect(thought).toHaveCSS("font-family", /^"Atkinson Hyperlegible Next Variable"/);
  const target = step.locator(".step-target");
  await expect(target).toHaveCSS("font-size", "13px");
  await expect(target).toHaveCSS("font-family", /^"JetBrains Mono Variable"/);
  const loadedFonts = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts]
      .filter(({ status }) => status === "loaded")
      .map(({ family }) => family.replaceAll('"', ""));
  });
  expect(loadedFonts).toContain("Atkinson Hyperlegible Next Variable");
  expect(loadedFonts).toContain("JetBrains Mono Variable");
  await fold.click();
  await expect(page.getByText("run-1 finished")).toBeHidden();

  const keyword = page.locator(".answer pre span", { hasText: /^const$/ }).first();
  const code = page.locator(".answer pre code");
  await expect(code).toHaveCSS("font-size", "13px");
  const plain = await code.evaluate((element) => getComputedStyle(element).color);
  await expect(keyword).not.toHaveCSS("color", plain);

  expect((await box(page.locator(".sidebar"))).width).toBe(276);
  expect((await box(page.locator(".band"))).height).toBe(36);
  const answer = await box(page.locator(".answer"));
  const surface = await box(composer(page));
  expect(answer.width).toBe(768);
  expect(surface.width).toBe(800);
  expect(surface.x).toBe(answer.x - 16);
  await expect(page.locator(".answer p").first()).toHaveCSS("font-size", "14px");
  await expect(page.locator(".user-bubble")).toHaveCSS("font-size", "14px");
  await expect(page.locator(".user-bubble")).toHaveCSS("border-radius", "3px");
  const tab = page.locator(".band-tab");
  await expect(tab).toHaveCSS("border-radius", "0px");
  await expect(tab).toHaveCSS("border-top-color", "rgb(51, 128, 164)");

  const ring = page.getByRole("img", { name: "Context 24%" });
  expect(await box(ring)).toMatchObject({ width: 15, height: 15 });
  await expect(ring.locator(".context-ring-value")).toHaveCSS("stroke", "rgb(51, 128, 164)");

  expect((await box(page.locator(".answer p").first())).y).toBe(answer.y);

  await trigger(page).click();
  await configuration(page).getByRole("radio", { name: "Medium" }).click();
  await expect(trigger(page)).toContainText("Medium");
  await page.keyboard.press("Escape");
  await expect(row(page, "Coalesce resize events")).toBeVisible();
  expect(problems).toEqual([]);
});

test("stops a running turn and reports a failed one", async ({ daemon, page }) => {
  await page.goto(daemon.url);
  await expect(page.getByRole("button", { name: "Working" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Settled" })).toHaveCount(0);
  await startSession(page, "wait");
  await expect(page.locator(".fold")).toContainText("Watching the build");
  await expect(page.getByRole("button", { name: "Working" })).toContainText("1");
  await expect(page.locator(".shelves")).toHaveCSS("border-top-width", "0px");
  const running = row(page, "wait");
  const shelf = page.getByRole("button", { name: "Working" });
  await expect(shelf).toHaveAttribute("aria-expanded", "false");
  await expect(running).toHaveAttribute("data-selected", "true");
  await page.getByRole("button", { name: "New session" }).click();
  await expect(running).toHaveCount(0);
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  await search.fill("wait");
  await expect(shelf).toHaveAttribute("aria-expanded", "true");
  await expect(running).toBeVisible();
  await search.fill("");
  await expect(shelf).toHaveAttribute("aria-expanded", "false");
  await expect(running).toHaveCount(0);
  await shelf.click();
  await expect(running).toHaveCount(1);
  await running.getByRole("button", { name: "wait" }).click();
  await running.hover();
  await expect(running).toHaveCSS("background-color", "rgba(246, 246, 246, 0.14)");
  await expect(running.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(running.locator(".row-status")).toBeVisible();
  await composer(page).getByRole("button", { name: "Stop" }).click();
  await expect(composer(page).getByRole("button", { name: "Send" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Working" })).toHaveCount(0);
  await expect(page.locator(".fold")).toContainText(/^Stopped · Ran Watching the build · /);

  await prompt(page).fill("fail");
  await prompt(page).press("Enter");
  await expect(page.getByRole("alert")).toContainText("agent exited");
  await expect(row(page, "wait")).toContainText("Failed");

  await prompt(page).fill("recovered");
  await prompt(page).press("Enter");
  const recovered = page.locator(".turn").last();
  const settled = async () => {
    await expect(recovered.locator(".answer")).toContainText(/another agent session.*recovered$/s);
    await expect(recovered.locator(".handoff-trigger")).toHaveText(
      /^(.+) → \1 · Context handed off \(2 turns\)$/,
    );
    await expect(page.locator(".handoff-trigger")).toHaveCount(1);
  };
  await settled();
  await page.reload();
  await settled();
});

test("keeps Enter and Escape with the input method across delayed compositions", async ({
  daemon,
  page,
}) => {
  await page.goto(daemon.url);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Add host" }).click();
  const popover = page.getByRole("dialog", { name: "Add host" });
  const hostName = popover.getByRole("textbox", { name: "Name" });
  await hostName.fill("build-server");
  const prevented = await hostName.evaluate(async (element) => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      keyCode: 27,
      bubbles: true,
      cancelable: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 45));
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    element.dispatchEvent(escape);

    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    element.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: "build-server" }),
    );
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    element.dispatchEvent(enter);
    return { escape: escape.defaultPrevented, enter: enter.defaultPrevented };
  });
  expect(prevented).toEqual({ escape: true, enter: true });
  await expect(popover).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await page.getByRole("button", { name: "Close Settings" }).click();

  await prompt(page).fill("変換確定");
  await prompt(page).evaluate(async (element) => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const delayedConfirm = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 13,
      bubbles: true,
      cancelable: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    element.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: "変換確定" }),
    );
    element.dispatchEvent(delayedConfirm);
  });
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
  await expect(prompt(page)).toHaveText("変換確定");

  await prompt(page).press("Enter");
  await expect(page.getByRole("log")).toContainText("echo: 変換確定");
});

test("copies a session link without the capability", async ({ daemon, page }) => {
  await page.addInitScript(() => {
    window.host = {
      copyText: async (text) => {
        document.documentElement.dataset.copied = text;
      },
    };
  });
  await page.goto(daemon.url);
  await startSession(page, "link target");
  await expect(page.getByRole("log")).toContainText("echo: link target");
  const target = row(page, "link target");
  const sessionId = await target.getAttribute("data-session");
  await target.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy session link" }).click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-copied",
    `chaldea://sessions/${sessionId}`,
  );

  await startSession(page, "hold");
  await expect(page.getByRole("log")).toContainText("streamed before the end");
  const workingShelf = page.getByRole("button", { name: "Working" });
  if ((await workingShelf.getAttribute("aria-expanded")) !== "true") {
    await workingShelf.click();
  }
  const running = page.locator(".shelves .session-row[data-selected]");
  const runningId = await running.getAttribute("data-session");
  await running.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy session link" })).toBeVisible();
  await page.evaluate(async (id) => {
    await fetch("./api/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        type: "session.cancel",
        payload: { sessionId: id },
      }),
    });
  }, runningId);
  await expect(page.locator('.composer [aria-label="Send"]')).toBeVisible();
  await page.getByRole("menuitem", { name: "Copy session link" }).click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-copied",
    `chaldea://sessions/${runningId}`,
  );
  await expect(page.getByRole("button", { name: "Working" })).toHaveCount(0);
});

test("searches, settles, and restores the workspace", async ({ daemon, page }) => {
  await page.goto(daemon.url);
  await startSession(page, "コンテキスト圧縮を調べる");
  await expect(page.getByRole("log")).toContainText("echo: コンテキスト圧縮を調べる");
  await startSession(page, "rename parseWorktreeList");
  await expect(page.getByRole("log")).toContainText("echo: rename parseWorktreeList");

  const list = page.getByRole("group", { name: "Active sessions" });
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  await search.fill("圧縮");
  await expect(page.locator(".search-bar")).toHaveCSS("border-color", "rgb(51, 128, 164)");
  await expect(list.locator(".row-title")).toHaveText(["コンテキスト圧縮を調べる"]);
  await search.fill("WorktreeLi");
  await expect(list.locator(".row-title")).toHaveText(["rename parseWorktreeList"]);
  await search.fill("");

  const japanese = row(page, "コンテキスト圧縮を調べる");
  expect((await box(japanese)).height).toBe(48);
  await japanese.hover();
  const settle = japanese.getByRole("button", { name: "Settle" });
  expect(await box(settle)).toMatchObject({ width: 20, height: 20 });
  await expect(settle).toHaveCSS("border-top-width", "0px");
  await expect(settle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await settle.hover();
  await expect(settle).toHaveCSS("background-color", "rgba(246, 246, 246, 0.08)");
  await japanese.getByRole("button", { name: "Settle" }).click();
  await expect(list.getByRole("button", { name: "コンテキスト圧縮を調べる" })).toHaveCount(0);
  const shelf = page.getByRole("button", { name: "Settled" });
  await expect(shelf).toContainText("1");
  await shelf.click();
  await expect(japanese).toBeVisible();

  await row(page, "rename parseWorktreeList").click({ button: "right" });
  await expect(page.getByRole("menuitem")).toHaveText(["Rename", "Copy session link", "Archive"]);
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const title = page.getByRole("textbox", { name: "Session title" });
  await expect(title).toBeFocused();
  await title.fill("Parser cleanup");
  await title.press("Enter");
  await expect(row(page, "Parser cleanup")).toBeVisible();

  await page.getByRole("button", { name: "Filter" }).click();
  await page.getByRole("checkbox", { name: "Include Archived" }).click();
  await page.keyboard.press("Escape");
  const filter = page.getByRole("button", { name: "Filter" });
  await expect(filter).toHaveCSS("color", "rgb(120, 181, 212)");

  const saved = page.waitForResponse(
    (response) => response.request().postData()?.includes("unsent 下書き") ?? false,
  );
  await prompt(page).fill("unsent 下書き");
  await saved;
  await page.reload();

  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
  await expect(page.getByRole("log")).toContainText("echo: rename parseWorktreeList");
  await expect(prompt(page)).toHaveText("unsent 下書き");
  await expect(filter).toHaveCSS("color", "rgb(120, 181, 212)");
  await expect(shelf).toHaveAttribute("aria-expanded", "true");
  await expect(japanese).toBeVisible();
  expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);

  await row(page, "Parser cleanup").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(row(page, "Parser cleanup")).toContainText("Archived");
  await filter.click();
  await page.getByRole("button", { name: "Reset all" }).click();
  await expect(row(page, "Parser cleanup")).toHaveCount(0);
});

test("collapses the sidebar without moving the band", async ({ daemon, page }) => {
  await page.goto(daemon.url);
  const tab = page.locator(".band-tab");
  const before = await box(tab);
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await expect(page.locator(".sidebar")).toBeHidden();
  const after = await box(tab);
  expect(after.y).toBe(before.y);
  expect(after.height).toBe(before.height);
  const saved = page.waitForResponse(
    (response) =>
      response.request().postDataJSON()?.payload.key === "sidebar.collapsed" &&
      response.request().postDataJSON()?.payload.value === false,
  );
  await page.getByRole("button", { name: "Show sidebar" }).click();
  await expect(page.locator(".sidebar")).toBeVisible();
  await saved;
});

test("follows a growing conversation until the reader scrolls up", async ({ daemon, page }) => {
  await page.setViewportSize({ width: 1440, height: 480 });
  await page.goto(daemon.url);
  await startSession(page, "tour");
  const viewport = page.locator(".conversation-viewport");
  const remaining = () =>
    viewport.evaluate(
      ({ scrollHeight, clientHeight, scrollTop }) => scrollHeight - clientHeight - scrollTop,
    );
  const send = async (text: string) => {
    await prompt(page).fill(text);
    await prompt(page).press("Enter");
    await expect(page.getByRole("log")).toContainText(`echo: ${text}`);
  };
  await expect(page.locator(".assistant-message .message-footer")).toHaveCount(1);
  await send("followed");
  await expect.poll(remaining).toBeLessThanOrEqual(1);
  await expect(page.getByText("echo: followed")).toBeInViewport();

  await viewport.hover();
  await page.mouse.wheel(0, -1000);
  await expect.poll(() => viewport.evaluate(({ scrollTop }) => scrollTop)).toBe(0);
  await command(page, daemon, "session.prompt", {
    sessionId: decodeURIComponent(new URL(page.url()).hash.split("/").at(-1) ?? ""),
    text: "detached",
  });
  await expect(page.getByRole("log")).toContainText("echo: detached");
  expect(await viewport.evaluate(({ scrollTop }) => scrollTop)).toBe(0);
  await send("pinned again");
  await expect.poll(remaining).toBeLessThanOrEqual(1);
});

test("resumes the stream from the last event after a disconnect", async ({ daemon, page }) => {
  const sockets: { url: string; close: () => Promise<void> }[] = [];
  await page.routeWebSocket(/\/ws\?since=/, (socket) => {
    socket.connectToServer();
    sockets.push({ url: socket.url(), close: () => socket.close() });
  });
  await page.goto(daemon.url);
  await startSession(page, "before the disconnect");
  await expect(page.getByRole("log")).toContainText("echo: before the disconnect");

  await sockets[0]?.close();
  await expect.poll(() => sockets.length).toBe(2);
  expect(Number(new URL(sockets[1]!.url).searchParams.get("since"))).toBeGreaterThan(0);
  await prompt(page).fill("after the disconnect");
  await prompt(page).press("Enter");
  await expect(page.getByRole("log")).toContainText("echo: after the disconnect");
  await expect(page.locator(".user-bubble")).toHaveText([
    "before the disconnect",
    "after the disconnect",
  ]);
});

type Received = { type: string; [key: string]: unknown };

function recordFrames(page: Page): Received[] {
  const frames: Received[] = [];
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => frames.push(JSON.parse(String(payload)))),
  );
  return frames;
}

const transcriptRequests = (page: Page): string[] => {
  const requests: string[] = [];
  page.on("request", (request) => {
    const body = request.postData();
    if (body?.includes('"session.transcript"')) {
      requests.push(body);
    }
  });
  return requests;
};

test("loads only the opened conversation and keeps it in memory", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await page.goto(daemon.url);
  const log = page.getByRole("log");
  const ids: Record<string, string> = {};
  for (const text of ["first session", "second session", "newest session"]) {
    await startSession(page, text);
    await expect(log).toContainText(`echo: ${text}`);
    ids[text] = (await row(page, text).getAttribute("data-session")) ?? "";
  }
  await prompt(page).fill("follow-up");
  await prompt(page).press("Enter");
  await expect(log).toContainText("echo: follow-up");
  await expect(composer(page).getByRole("button", { name: "Send" })).toBeVisible();

  const problems = await observeProblems(page);
  const frames = recordFrames(page);
  const requests = transcriptRequests(page);
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (document.querySelector(".sidebar")) {
        document.documentElement.dataset.firstAnswers = String(
          document.querySelectorAll(".answer").length,
        );
        observer.disconnect();
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await page.goto("about:blank");
  await page.goto(`${daemon.url}#/sessions/${ids["newest session"]}`);
  await expect(page.locator(".answer")).toHaveText(["echo: newest session", "echo: follow-up"]);
  await expect(page.locator("html")).toHaveAttribute("data-first-answers", "2");
  await page.waitForTimeout(300);
  const [{ sessions: _sessions, ...bootstrap } = { type: "" }, ...later] = frames;
  expect(bootstrap.type).toBe("bootstrap");
  const received = JSON.stringify([bootstrap, later]);
  expect(received).toContain(ids["newest session"]);
  expect(received).not.toContain(ids["first session"]);
  expect(received).not.toContain(ids["second session"]);
  expect(requests).toEqual([]);

  await row(page, "first session").click();
  await expect(page.locator(".answer")).toHaveText(["echo: first session"]);
  expect(requests).toHaveLength(1);
  for (const [title, answers] of [
    ["newest session", 2],
    ["first session", 1],
  ] as const) {
    const rendered = await row(page, title)
      .locator(".row-open")
      .evaluate(async (button: HTMLButtonElement) => {
        button.click();
        await Promise.resolve();
        return document.querySelectorAll(".answer").length;
      });
    expect(rendered).toBe(answers);
  }
  await page.goBack();
  await expect(page.locator(".answer")).toHaveCount(2);
  expect(requests).toHaveLength(1);
  expect(problems).toEqual([]);
});

test("streams before a turn ends and settles without repeating", async ({ daemon, page }) => {
  await page.goto(daemon.url);
  const frames = recordFrames(page);
  await startSession(page, "hold");
  const answer = page.locator(".answer");
  await expect(answer).toHaveText(["streamed before the end"]);
  await expect(composer(page).getByRole("button", { name: "Stop" })).toBeVisible();

  await page.reload();
  await expect(answer).toHaveText(["streamed before the end"]);
  await answer.evaluate((element) => element.setAttribute("data-kept", ""));
  await composer(page).getByRole("button", { name: "Stop" }).click();
  await expect(composer(page).getByRole("button", { name: "Send" })).toBeVisible();
  await expect(answer).toHaveText(["streamed before the end"]);
  await expect(answer).toHaveAttribute("data-kept", "");
  expect(JSON.stringify(frames)).toContain('"acp/agent.message"');

  await page.reload();
  await expect(answer).toHaveText(["streamed before the end"]);
});
