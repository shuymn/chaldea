import { expect, type Browser, type Locator, type Page } from "@playwright/test";

import { test, type Daemon } from "./daemon";
import { box, capture, command, openSession, prompt, spawn, startSession } from "./page";
import { observeProblems } from "./problems";

const cover = { width: 416, height: 657 };
const unfolded = { width: 816, height: 616 };
const desktop = { width: 1440, height: 900 };

type Reports = { canGoBack: boolean[]; disconnected: boolean; clipboard: string };
type ReportingWindow = Window & { reports: Reports };

test.use({ viewport: cover, hasTouch: true, isMobile: true });

const back = (page: Page) => page.getByRole("button", { name: "Back" });
const title = (page: Page) => page.locator(".topbar-title");
const home = (page: Page) => page.getByRole("navigation", { name: "Sessions" });
const workspaceButton = (page: Page) => page.getByRole("button", { name: /^Workspace/ });
const drawer = (page: Page) => page.getByRole("dialog", { name: "Workspace" });
const rail = (page: Page) => page.getByRole("complementary", { name: "Workspace" });
const sheet = (page: Page, name: string) => page.getByRole("dialog", { name });
const composer = (page: Page) => page.locator(".composer");
const log = (page: Page) => page.getByRole("log");
const send = (page: Page) => page.getByRole("button", { name: "Send" });
const stop = (page: Page) => page.getByRole("button", { name: "Stop" });
const attach = (page: Page) => page.getByRole("button", { name: "Attach" });
const keys = (page: Page) => page.getByRole("toolbar", { name: "Terminal keys" });
const terminalInput = (page: Page) => page.getByRole("textbox", { name: "Terminal input" });
const citation = (page: Page) => page.getByRole("region", { name: "Citation" });
const comment = (page: Page) => page.getByRole("textbox", { name: "Comment" });
const passage = (page: Page) => page.locator(".answer li").first();
const highlighted = (page: Page) =>
  page.evaluate(() => [...(CSS.highlights.get("cite") ?? [])].map(String));
const hold = (locator: Locator) => locator.click({ delay: 600 });

async function installHost(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const reports: Reports = { canGoBack: [], disconnected: false, clipboard: "" };
    const host: Window["host"] = {
      androidShell: true,
      pairedHost: "workstation",
      disconnect: () => {
        reports.disconnected = true;
      },
      setCanGoBack: (canGoBack) => reports.canGoBack.push(canGoBack),
      readClipboardText: () => Promise.resolve(reports.clipboard),
    };
    Object.assign(window, { host, reports });
  });
}

const pressBack = (page: Page) => page.evaluate(() => window.host?.receive?.back?.());
const canGoBack = (page: Page) =>
  page.evaluate(() => (window as unknown as ReportingWindow).reports.canGoBack.at(-1));

async function start(page: Page, daemon: Daemon, text: string): Promise<string> {
  await page.goto(daemon.url);
  await home(page).getByRole("button", { name: "New session" }).click();
  await prompt(page).fill(text);
  await prompt(page).press("Enter");
  await expect(workspaceButton(page)).toBeVisible();
  return decodeURIComponent(new URL(page.url()).hash.split("/").at(-1) ?? "");
}

async function startFinished(page: Page, daemon: Daemon, text = "hello"): Promise<string> {
  const id = await start(page, daemon, text);
  await expect(log(page)).toContainText(`echo: ${text}`);
  await expect(send(page)).toBeVisible();
  return id;
}

const terminal = (page: Page) => page.locator(".surface[data-visible=true] .terminal-rows");

async function openTerminal(page: Page): Promise<void> {
  await workspaceButton(page).click();
  await page.getByRole("button", { name: "New terminal" }).click();
  await expect(terminalInput(page)).toBeFocused();
  await expect(terminal(page)).toHaveText(/\S/);
}

test.describe("cover", () => {
  test("starts at home and keeps one 52px bar over a full-width stage", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    const problems = await observeProblems(page);
    await startFinished(page, daemon, "Isolate the vhosts");
    await expect(page.locator(".band, .sidebar, .splitter")).toHaveCount(0);
    const bar = await box(page.locator(".topbar"));
    expect([bar.height, bar.width]).toEqual([52, cover.width]);
    const stage = await box(page.locator(".workspace-layout"));
    expect([stage.x, stage.y, stage.width]).toEqual([0, 52, cover.width]);
    await expect(title(page)).toHaveText("Isolate the vhosts");
    const menu = await box(workspaceButton(page));
    expect([menu.width, menu.height]).toEqual([44, 44]);
    await capture(page, "cover-chat.png");

    await back(page).click();
    await expect(home(page)).toBeVisible();
    await expect(home(page).getByRole("heading", { name: "Chaldea" })).toBeVisible();
    expect((await box(home(page))).width).toBe(cover.width);
    const row = home(page).locator(".session-row");
    expect((await box(row)).height).toBe(60);
    await expect(row).toHaveCSS("background-color", "rgb(34, 34, 34)");
    await expect(row).toHaveCSS("border-radius", "8px");
    const create = await box(home(page).getByRole("button", { name: "New session" }));
    expect([create.width, create.height]).toEqual([48, 48]);
    await capture(page, "cover-home.png");

    await home(page).getByRole("button", { name: "Isolate the vhosts" }).click();
    await expect(home(page)).toBeHidden();
    await expect(log(page)).toContainText("echo: Isolate the vhosts");
    expect(problems).toEqual([]);
  });

  test("searches in the footer", async ({ page, isolatedDaemon: daemon }) => {
    await startFinished(page, daemon, "alpha subject");
    await back(page).click();
    await home(page).getByRole("button", { name: "New session" }).click();
    await prompt(page).fill("beta subject");
    await prompt(page).press("Enter");
    await expect(log(page)).toContainText("echo: beta subject");
    await back(page).click();
    await expect(home(page).locator(".session-row")).toHaveCount(2);

    await home(page).getByRole("button", { name: "Search", exact: true }).click();
    const input = home(page).getByRole("searchbox", { name: "Search sessions" });
    await expect(input).toBeFocused();
    await expect(home(page).getByRole("button", { name: "Settings" })).toHaveCount(0);
    expect((await box(page.locator(".rail-search"))).height).toBe(48);
    await input.fill("alpha");
    await expect(home(page).locator(".session-row")).toHaveCount(1);
    await capture(page, "cover-search.png");
    await home(page).getByRole("button", { name: "Clear search" }).click();
    await expect(input).toHaveValue("");
    await expect(home(page).locator(".session-row")).toHaveCount(2);
    await home(page).getByRole("button", { name: "Cancel search" }).click();
    await expect(input).toHaveCount(0);
    await expect(home(page).getByRole("button", { name: "Settings" })).toBeVisible();
  });

  test("acts on a session from a sheet", async ({ page, isolatedDaemon: daemon }) => {
    await startFinished(page, daemon, "quarterly report");
    await back(page).click();
    const row = home(page).locator(".session-row");
    await hold(row);
    const actions = sheet(page, "Session actions");
    await expect(actions.getByRole("button")).toHaveText(["", "Settle", "Rename", "Archive"]);
    await expect(actions).toHaveCSS("border-radius", "12px 12px 0px 0px");
    await actions.getByRole("button", { name: "Rename" }).click();
    await page.getByRole("textbox", { name: "Session title" }).fill("annual report");
    await page.keyboard.press("Enter");
    await expect(home(page).getByRole("button", { name: "annual report" })).toBeVisible();

    await hold(row);
    await actions.getByRole("button", { name: "Settle" }).click();
    await home(page)
      .getByRole("button", { name: /^Settled/ })
      .click();
    await hold(row);
    await actions.getByRole("button", { name: "Unsettle" }).click();
    await expect(home(page).getByRole("button", { name: /^Settled/ })).toHaveCount(0);

    await home(page).getByRole("button", { name: "Filter" }).click();
    await sheet(page, "Filter sessions").getByText("Include Archived").click();
    await expect(sheet(page, "Filter sessions").getByRole("checkbox").last()).toBeChecked();
  });

  test("gathers a session in the workspace drawer", async ({ page, isolatedDaemon: daemon }) => {
    const id = await startFinished(page, daemon);
    await command(page, daemon, "artifact.register", {
      sessionId: id,
      kind: "markdown",
      title: "Findings",
      content: "# Findings\n\nThe divider is stable.",
    });
    await spawn(page, daemon, id, { title: "Finished child", prompt: "hi" });
    await expect(log(page).getByRole("button", { name: /Finished child/ })).toContainText("Worked");
    await expect(page.locator(".workspace-dot")).toHaveCount(0);
    await spawn(page, daemon, id, { title: "Running child", prompt: "hold" });
    await expect(page.locator(".workspace-dot")).toHaveCSS(
      "background-color",
      "rgb(120, 181, 212)",
    );
    await spawn(page, daemon, id, { title: "Waiting child", prompt: "permit deploy" });
    await expect(page.locator(".workspace-dot")).toHaveCSS("background-color", "rgb(214, 162, 47)");

    await workspaceButton(page).click();
    expect((await box(drawer(page))).width).toBe(320);
    await expect(drawer(page).locator(".rail-section-title")).toHaveText([
      "Chats",
      "Terminals",
      "Subagents",
      "Artifacts",
    ]);
    const subagents = drawer(page).getByRole("region", { name: "Subagents" });
    await expect(subagents.locator(".rail-item-title")).toHaveText([
      "Running child",
      "Waiting child",
    ]);
    await expect(subagents.locator(".row-status")).toHaveText("Approval");
    await capture(page, "cover-drawer.png");
    await subagents.getByRole("button", { name: /^Completed/ }).click();
    await expect(subagents.locator(".rail-item-title")).toHaveText([
      "Running child",
      "Waiting child",
      "Finished child",
    ]);

    await subagents.getByRole("button", { name: "Finished child" }).click();
    await expect(drawer(page)).toHaveCount(0);
    await expect(title(page)).toHaveText("Finished child");
    await workspaceButton(page).click();
    await drawer(page).getByRole("button", { name: "Findings" }).click();
    await expect(page.getByRole("article", { name: "Findings" })).toContainText(
      "divider is stable",
    );
    await expect(title(page)).toHaveText("Findings");

    await workspaceButton(page).click();
    await drawer(page).getByRole("button", { name: "New side chat" }).click();
    await expect(title(page)).toHaveText("Side chat");
    await expect(prompt(page)).toBeVisible();
    await workspaceButton(page).click();
    await expect(
      drawer(page).getByRole("button", { name: "Side chat", exact: true }),
    ).toBeVisible();
    await drawer(page).getByRole("button", { name: "Main chat" }).click();
    await expect(title(page)).toHaveText("hello");
    await workspaceButton(page).click();
    await expect(drawer(page).getByRole("button", { name: "Side chat", exact: true })).toHaveCount(
      0,
    );
    await page.locator(".scrim").click({ position: { x: 20, y: 300 } });
    await expect(drawer(page)).toHaveCount(0);
  });

  test("opens files and artifacts without splitting the saved layout", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    const layouts: { panes: Record<string, { tabs: { kind: string }[] }> }[] = [];
    page.on("request", (request) => {
      const { type, payload } = request.method() === "POST" ? request.postDataJSON() : {};
      if (type === "preferences.save" && payload.key.startsWith("mobile:workbench:")) {
        layouts.push(payload.value);
      }
    });
    const id = await start(page, daemon, "links");
    await command(page, daemon, "artifact.register", {
      sessionId: id,
      kind: "markdown",
      title: "Findings",
      content: "The divider is stable.",
    });
    await page.locator(".file-link").first().click();
    await expect(page.locator(".file-pane")).toBeVisible();
    await expect(log(page)).toHaveCount(0);
    await back(page).click();
    await page.getByRole("button", { name: "Findings" }).click();
    await expect(page.getByRole("article", { name: "Findings" })).toBeVisible();
    await back(page).click();
    await expect(log(page)).toBeVisible();

    const saved = () => Object.values(layouts.at(-1)?.panes ?? {});
    await expect
      .poll(() => saved()[0]?.tabs.map(({ kind }) => kind))
      .toEqual(["chat", "file", "markdown"]);
    expect(layouts.map(({ panes }) => Object.keys(panes).length)).toEqual(layouts.map(() => 1));
    await page.setViewportSize(desktop);
    await expect(page.getByRole("region", { name: "Pane" })).toHaveCount(1);
  });
});

test.describe("composer", () => {
  test("stays on one line until the text needs more", async ({ page, isolatedDaemon: daemon }) => {
    await start(page, daemon, "tour");
    await expect(page.locator(".answer")).toContainText("最後のサイズだけを送信します。");
    await expect(send(page)).toBeVisible();
    await expect(composer(page)).toHaveCSS("border-radius", "8px");
    expect((await box(composer(page))).height).toBe(52);
    const placeholderRow = await Promise.all([attach(page), prompt(page), send(page)].map(box));
    expect(placeholderRow.every(({ y }) => y >= 590 && y < 643)).toBe(true);
    await expect(composer(page).getByRole("img", { name: "Context 24%" })).toBeVisible();

    await prompt(page).fill("short");
    expect((await box(composer(page))).height).toBe(52);
    await prompt(page).fill("a much longer message that has to wrap onto a second line of text");
    await expect.poll(async () => (await box(composer(page))).height).toBeGreaterThan(90);
    await capture(page, "composer-expanded.png");
    await prompt(page).fill("");
    await expect.poll(async () => (await box(composer(page))).height).toBe(52);

    await page.evaluate(() => {
      document.documentElement.style.setProperty("--bottom-dock-inset", "240px");
      document.documentElement.style.setProperty("--safe-top", "24px");
    });
    const raised = await box(composer(page));
    expect(raised.y + raised.height).toBe(cover.height - 240 - 14);
    expect((await box(page.locator(".topbar"))).y).toBe(24);
  });

  for (const [name, viewport, gutter] of [
    ["cover", cover, 20],
    ["unfolded", unfolded, 24],
  ] as const) {
    test(`keeps message actions within a thumb's reach when ${name}`, async ({
      page,
      isolatedDaemon: daemon,
    }) => {
      await page.setViewportSize(viewport);
      await startFinished(page, daemon);
      await expect(log(page)).toHaveCSS("padding-left", `${gutter}px`);
      await expect(log(page)).toHaveCSS("padding-right", `${gutter}px`);
      await expect(page.locator(".answer")).toHaveCSS("font-size", "16px");
      await expect(page.locator(".user-bubble")).toHaveCSS("font-size", "16px");
      const actions = page.locator(".assistant-message .message-action");
      const [copy, quote] = [await box(actions.nth(0)), await box(actions.nth(1))];
      expect([copy.width, copy.height, quote.width, quote.height]).toEqual([36, 36, 36, 36]);
      expect(quote.x - copy.x).toBeGreaterThanOrEqual(44);
      const prose = await box(page.locator(".answer"));
      expect((await box(actions.nth(0).locator("svg"))).x).toBeCloseTo(prose.x, 1);
      const reached = await page.evaluate(
        ([x, y]) => document.elementFromPoint(x, y)?.closest("button")?.ariaLabel,
        [copy.x - 3, copy.y - 3] as const,
      );
      expect(reached).toBe("Copy message");
    });
  }

  test("reorders queued messages by the height of their rows", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    const sessionId = await start(page, daemon, "hold");
    for (const text of ["one", "two", "three"]) {
      await command(page, daemon, "session.queue.add", { sessionId, text });
    }
    const texts = page.locator(".queue-text");
    await expect(texts).toHaveText(["one", "two", "three"]);
    const row = await box(page.locator(".queue-row").first());
    expect(row.height).toBe(36);
    const grip = await box(page.locator(".queue-grip").first());
    const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + row.height * 1.45, { steps: 5 });
    await page.mouse.up();
    await expect(texts).toHaveText(["two", "one", "three"]);
  });

  test("lines up its controls and fills in Send once there is text", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await start(page, daemon, "tour");
    await expect(page.locator(".answer")).toContainText("最後のサイズだけを送信します。");
    await expect(send(page)).toBeVisible();
    await expect(attach(page)).toBeEnabled();
    await expect(page.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);

    const agent = page.getByRole("button", { name: "Agent configuration" });
    await expect(agent.locator(".harness-glyph")).toBeVisible();
    await expect(agent.locator(".chevron")).toBeVisible();
    const ring = await box(page.locator(".context-ring"));
    expect([ring.width, ring.height]).toEqual([16, 16]);
    const [left, picker, right] = [
      await box(attach(page)),
      await box(agent),
      await box(send(page)),
    ];
    expect([left.width, left.height, right.width, right.height]).toEqual([36, 36, 36, 36]);
    expect(picker.height).toBe(36);
    expect(picker.width).toBeGreaterThan(picker.height);
    expect([left.y, picker.y, right.y]).toEqual([left.y, left.y, left.y]);
    expect(picker.x - (ring.x + ring.width)).toBe(8);

    await expect(send(page)).not.toHaveAttribute("data-ready");
    await expect(send(page)).toHaveCSS("background-color", "rgb(34, 34, 34)");
    await prompt(page).fill("   ");
    await expect(send(page)).not.toHaveAttribute("data-ready");
    await prompt(page).fill("hold");
    await expect(send(page)).toHaveAttribute("data-ready", "true");
    await expect(send(page)).toHaveCSS("background-color", "rgb(42, 101, 129)");
    await expect(send(page)).toHaveCSS("opacity", "1");
    await capture(page, "composer-ready.png");
    await send(page).click();
    await expect(stop(page)).toBeVisible();
    await expect(stop(page)).toHaveCSS("background-color", "rgb(34, 34, 34)");
    await expect(stop(page)).toHaveCSS("color", "rgb(120, 181, 212)");
    expect(await box(stop(page))).toEqual(right);
    await capture(page, "composer-running.png");
  });

  test("chooses the scope and the agent of a new session in sheets", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await page.goto(daemon.url);
    await home(page).getByRole("button", { name: "New session" }).click();
    await expect(title(page)).toHaveText("New session");
    await expect(workspaceButton(page)).toHaveCount(0);
    const project = page.getByRole("button", { name: /^Project/ });
    await expect(project).toHaveText("No project");
    expect((await box(page.locator(".scope-chip"))).height).toBe(34);
    await expect(attach(page)).toBeEnabled();
    const add = page.getByRole("button", { name: "Add directory" });
    await expect(add).toHaveCount(0);
    await project.click();
    const scope = sheet(page, "Project");
    await scope.getByRole("searchbox").fill("demo-app");
    await scope.getByRole("radio", { name: "repositories/demo-app" }).click();
    await expect(scope.getByRole("radio", { name: "main (Local)" })).toBeChecked();
    await capture(page, "cover-scope.png");
    await scope.getByRole("radio", { name: "feature/divider" }).click();
    await expect(scope).toHaveCount(0);
    await expect(project).toHaveText("demo-app · feature/divider");
    await project.click();
    await scope.getByRole("radio", { name: "New worktree" }).click();
    await expect(project).toHaveText("demo-app · New worktree");

    await expect(page.locator(".scope-bar").getByRole("button").last()).toHaveAccessibleName(
      "Add directory",
    );
    expect((await box(add)).height).toBe(34);
    await add.click();
    const directories = sheet(page, "Add directory");
    await directories.getByRole("checkbox", { name: "repositories/demo-library" }).click();
    await page.keyboard.press("Escape");
    await expect(add).toHaveText("+1");
    await expect(project).toHaveText("demo-app · New worktree");
    await expect(attach(page)).toBeEnabled();
    await capture(page, "cover-new-session.png");

    await page.getByRole("button", { name: "Agent configuration" }).click();
    const agent = sheet(page, "Agent configuration");
    await agent.getByRole("radio", { name: "Deep 2" }).click();
    await agent.getByRole("radio", { name: "High" }).click();
    await expect(agent.getByRole("radio", { name: "Deep 2" })).toBeChecked();
    await agent.getByRole("button", { name: "Permission" }).click();
    await sheet(page, "Permission").getByRole("radio", { name: "Auto-accept edits" }).click();
    await expect(agent.getByRole("button", { name: "Permission" })).toHaveText("Auto-accept edits");
    await capture(page, "cover-agent.png");
    await agent.getByRole("button", { name: "Close" }).click();

    await page.getByRole("button", { name: "Work without a project" }).click();
    await expect(project).toHaveText("No project");
    await expect(add).toHaveCount(0);
  });

  test("offers steering or queueing after a long press", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await start(page, daemon, "hold");
    await expect(stop(page)).toBeVisible();
    await prompt(page).fill("queued follow-up");
    await expect(stop(page)).toHaveCount(0);
    await hold(send(page));
    const choices = sheet(page, "Send while running");
    await expect(choices.locator(".sheet-row")).toHaveText(["Steer", "Queue"]);
    await expect(composer(page)).toContainText("queued follow-up");
    await choices.getByRole("button", { name: "Queue" }).click();
    await expect(page.locator(".queue-text")).toHaveText("queued follow-up");
    await expect(stop(page)).toBeVisible();
    await capture(page, "cover-queue.png");
    await stop(page).click();
    await expect(prompt(page)).toHaveText("queued follow-up");
  });

  test("answers a question from the composer slot", async ({ page, isolatedDaemon: daemon }) => {
    await start(page, daemon, "question");
    const question = page.getByRole("region", { name: "Question" });
    await expect(question).toBeVisible();
    await expect(composer(page)).toBeHidden();
    await expect(question.getByRole("button", { name: "Attach" })).toBeDisabled();
    const answer = question.getByRole("button", { name: "Answer" });
    await expect(answer).toBeDisabled();
    await question.getByRole("radio", { name: /SQLite/ }).click();
    await capture(page, "cover-question.png");
    await answer.click();
    await expect(composer(page)).toBeVisible();
    await expect(log(page)).toContainText("sqlite");
  });

  test("keeps a question of a read-only subagent out of the composer slot", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await start(page, daemon, "native question");
    await workspaceButton(page).click();
    await drawer(page).getByRole("button", { name: "Counter" }).click();
    await expect(title(page)).toHaveText("Counter");
    const question = page.getByRole("region", { name: "Question" });
    await expect(question).toBeVisible();
    await expect(question).not.toHaveAttribute("data-docked");
    await expect(question.locator(".dock-actions").getByRole("button")).toHaveText([
      "Skip",
      "Answer",
    ]);
    await expect(page.locator(".composer-dock .subagent-status")).toBeVisible();
    await capture(page, "cover-question-read-only.png");
    await question.getByRole("radio", { name: /SQLite/ }).click();
    await question.getByRole("button", { name: "Answer" }).click();
    await expect(question).toHaveCount(0);
  });

  test("answers several questions from the composer slot", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await start(page, daemon, "form");
    const question = page.getByRole("region", { name: "Question" });
    const actions = question.locator(".dock-actions");
    const surface = question.locator(".question-surface");
    const header = surface.locator(".question-form-header");
    const progress = header.locator(".question-progress");
    await expect(progress).toHaveText("0/2");
    await expect(composer(page)).toBeHidden();
    await expect(header.locator(".question-form-title")).toHaveText("Questions");
    await expect(header.locator("svg")).toBeVisible();
    await expect(actions.getByRole("button", { name: "Attach" })).toBeDisabled();
    await expect(actions).toHaveCSS("border-top-width", "1px");
    expect((await box(actions)).height).toBe(52);
    await expect(surface).toHaveCSS("border-top-width", "1px");
    await expect(question.locator(".question-fields-scroll")).toHaveCSS(
      "border-bottom-width",
      "0px",
    );
    await expect(question.locator(".question-eyebrow")).toHaveText(["Channel", "Notes"]);
    await expect(question.locator(".question-index")).toHaveText(["1.", "2."]);
    await question.getByRole("radio", { name: "Beta" }).click();
    await expect(progress).toHaveText("1/2");
    await question.getByRole("textbox", { name: "Custom answer" }).fill("Faster resizing");
    await expect(progress).toHaveText("2/2");
    await capture(page, "cover-questions.png");
    await actions.getByRole("button", { name: "Answer" }).click();
    await expect(composer(page)).toBeVisible();
    await expect(log(page)).toContainText("Faster resizing");
  });
});

async function cite(page: Page, text: string): Promise<void> {
  await passage(page).selectText();
  await page.getByRole("region", { name: "Selection" }).getByRole("button").click();
  await expect(comment(page)).toBeFocused();
  await comment(page).fill(text);
}

test.describe("citations", () => {
  for (const [name, viewport] of [
    ["cover", cover],
    ["unfolded", unfolded],
  ] as const) {
    test(`replace the composer without moving the chat when ${name}`, async ({
      page,
      isolatedDaemon: daemon,
    }) => {
      await page.setViewportSize(viewport);
      await start(page, daemon, "tour");
      await expect(page.locator(".answer")).toContainText("最後のサイズだけを送信します。");
      await expect(send(page)).toBeVisible();
      const scroll = page.locator(".conversation-scroll");
      const [place, chat, cited] = [
        await box(composer(page)),
        await box(scroll),
        await box(passage(page)),
      ];

      await page.mouse.move(0, 0);
      await passage(page).selectText();
      const picked = page.locator(".cite-picked");
      await expect(picked).toBeVisible();
      await expect(composer(page)).toBeHidden();
      expect(await box(picked)).toEqual(place);
      expect(await box(scroll)).toEqual(chat);
      expect(await box(passage(page))).toEqual(cited);
      await expect(picked.getByRole("button", { name: "Cite" })).toHaveCSS(
        "background-color",
        "rgb(42, 101, 129)",
      );
      await capture(page, `${name}-picked.png`);

      await page.evaluate(() => getSelection()?.removeAllRanges());
      await expect(picked).toHaveCount(0);
      expect(await box(composer(page))).toEqual(place);
      expect(await box(scroll)).toEqual(chat);
    });
  }

  test("leave a waiting approval in reach", async ({ page, isolatedDaemon: daemon }) => {
    const id = await start(page, daemon, "tour");
    await expect(page.locator(".answer")).toContainText("最後のサイズだけを送信します。");
    await spawn(page, daemon, id, { title: "Waiting child", prompt: "permit deploy" });
    const approve = page.getByRole("button", { name: "Approve" });
    await expect(approve).toBeVisible();
    await passage(page).selectText();
    await expect(page.locator(".cite-picked")).toBeVisible();
    await expect(composer(page)).toBeHidden();
    await expect(approve).toBeVisible();
  });

  test("are edited in the composer slot and saved on every way out", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await installHost(page);
    await start(page, daemon, "tour");
    await expect(page.locator(".answer")).toContainText("最後のサイズだけを送信します。");
    await expect(send(page)).toBeVisible();
    await prompt(page).fill("keep this draft");
    const place = await box(composer(page));

    await cite(page, "first");
    await expect(page.locator(".floating, .cite-popover")).toHaveCount(0);
    await expect(composer(page)).toBeHidden();
    const slot = await box(page.locator(".cite-editor"));
    expect(slot.y + slot.height).toBeCloseTo(place.y + place.height, 0);
    await expect.poll(() => highlighted(page)).toEqual(["First size is sent at once."]);
    await capture(page, "cover-cite.png");
    await comment(page).press("Enter");
    await expect(citation(page)).toHaveCount(0);
    const chip = page.locator(".quote-chip");
    await expect(chip).toHaveText("first");
    await expect(prompt(page)).toContainText("keep this draft");
    await expect(prompt(page)).toBeFocused();

    await chip.click();
    await expect(comment(page)).toHaveValue("first");
    await comment(page).fill("second");
    await citation(page).getByRole("button", { name: "Save citation" }).click();
    await expect(chip).toHaveText("second");

    await chip.click();
    await comment(page).fill("third");
    await page.locator(".conversation-viewport").click({ position: { x: 200, y: 20 } });
    await expect(citation(page)).toHaveCount(0);
    await expect(chip).toHaveText("third");

    await chip.click();
    await comment(page).fill("fourth");
    expect(await pressBack(page)).toBe(true);
    await expect(citation(page)).toHaveCount(0);
    await expect(chip).toHaveText("fourth");
    await expect(title(page)).not.toHaveText("");
    await expect(prompt(page)).toContainText("keep this draft");

    await chip.click();
    await citation(page).getByRole("button", { name: "Remove citation" }).click();
    await expect(chip).toHaveCount(0);
    await expect(prompt(page)).toHaveText("keep this draft");
    await expect.poll(() => highlighted(page)).toEqual([]);
  });

  test("of a document return to the chat", async ({ page, isolatedDaemon: daemon }) => {
    await installHost(page);
    const id = await startFinished(page, daemon);
    await command(page, daemon, "artifact.register", {
      sessionId: id,
      kind: "markdown",
      title: "Findings",
      content: "- The divider is stable.",
    });
    await page.getByRole("button", { name: "Findings" }).click();
    await cite(page, "prove it");
    await comment(page).press("Enter");
    await expect(title(page)).toHaveText("hello");
    await page.locator(".quote-chip", { hasText: "prove it" }).click();
    await expect(title(page)).toHaveText("Findings");
    await expect(comment(page)).toHaveValue("prove it");

    await comment(page).fill("prove it twice");
    expect(await pressBack(page)).toBe(true);
    await expect(title(page)).toHaveText("hello");
    const chip = page.locator(".quote-chip");
    await expect(chip).toHaveText("prove it twice");
    await chip.click();
    await comment(page).fill("prove it again");
    await page.locator(".document-scroll").click({ position: { x: 200, y: 200 } });
    await expect(title(page)).toHaveText("hello");
    await expect(chip).toHaveText("prove it again");
  });
});

test.describe("terminal", () => {
  test("sends latched keys without losing the keyboard", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await installHost(page);
    await startFinished(page, daemon);
    await openTerminal(page);
    const bar = await box(keys(page));
    expect([bar.height, bar.width]).toEqual([44, cover.width]);
    expect(bar.y + bar.height).toBe(cover.height);
    await expect(keys(page).getByRole("button")).toHaveText([
      "Esc",
      "Ctrl",
      "Alt",
      "Tab",
      "←",
      "↓",
      "↑",
      "→",
      "Paste",
    ]);
    const widths = await keys(page)
      .getByRole("button")
      .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().width));
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(0.1);

    await page.keyboard.insertText(
      `sh -c 'trap "printf cau%s ght; exit" INT; printf rea%s dy; while :; do sleep 0.05; done'`,
    );
    await page.keyboard.press("Enter");
    await expect(terminal(page)).toContainText("ready");
    const control = keys(page).getByRole("button", { name: "Ctrl" });
    await control.tap();
    await expect(control).toHaveAttribute("aria-pressed", "true");
    await expect(control).toHaveCSS("color", "rgb(120, 181, 212)");
    await expect(terminalInput(page)).toBeFocused();
    await capture(page, "cover-terminal.png");
    await control.tap();
    await expect(control).toHaveAttribute("aria-pressed", "false");
    await control.tap();
    await page.keyboard.insertText("c");
    await expect(terminal(page)).toContainText("caught");
    await expect(control).toHaveAttribute("aria-pressed", "false");
    await expect(terminalInput(page)).toBeFocused();

    await page.evaluate(() => {
      (window as unknown as ReportingWindow).reports.clipboard = "printf 'pas%s\\n' ted";
    });
    await keys(page).getByRole("button", { name: "Paste" }).tap();
    await expect(terminal(page)).toContainText("printf 'pas%s");
    await page.keyboard.press("Enter");
    await expect(terminal(page)).toContainText("pasted");
    await keys(page).getByRole("button", { name: "Up" }).tap();
    await expect(terminalInput(page)).toBeFocused();
  });

  test("sends a latched key while an input method composes", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await startFinished(page, daemon);
    await openTerminal(page);
    await page.keyboard.insertText("sh -c 'printf rea%s dy; exec cat -v'");
    await page.keyboard.press("Enter");
    await expect(terminal(page)).toContainText("ready");
    const control = keys(page).getByRole("button", { name: "Ctrl" });
    await control.tap();
    const devtools = await page.context().newCDPSession(page);
    const compose = (text: string) =>
      devtools.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    await compose("b");
    await expect(control).toHaveAttribute("aria-pressed", "false");
    await compose("bo");
    await devtools.send("Input.insertText", { text: "bones" });
    await page.keyboard.press("Enter");
    await expect(terminal(page)).toContainText("^Bones");
    await expect(terminal(page)).not.toContainText("^Bbones");
  });

  test("scrolls back under one finger", async ({ page, isolatedDaemon: daemon }) => {
    await startFinished(page, daemon);
    await openTerminal(page);
    await page.keyboard.insertText("sh -c 'seq -f line-%03g 200; printf en%s d; sleep 100'");
    await page.keyboard.press("Enter");
    await expect(terminal(page)).toContainText("end");
    const first = async () =>
      Number(/line-(\d+)/.exec((await terminal(page).textContent()) ?? "")?.[1]);
    const live = await first();
    const devtools = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...points: number[][]) =>
      devtools.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: points.map(([x = 0, y = 0], id) => ({ x, y, id })),
      });
    const drag = async (from: number, to: number) => {
      await touch("touchStart", [200, from]);
      for (let step = 1; step <= 10; step++) {
        await touch("touchMove", [200, from + ((to - from) * step) / 10]);
      }
      await touch("touchEnd");
    };
    await drag(200, 420);
    await expect.poll(first).toBe(live - 10);
    await drag(420, 310);
    await expect.poll(first).toBe(live - 5);

    await touch("touchStart", [150, 200], [250, 200]);
    await touch("touchMove", [150, 400], [250, 400]);
    await touch("touchEnd");
    expect(await first()).toBe(live - 5);

    await page.locator(".terminal-row").nth(3).selectText();
    await drag(200, 400);
    expect(await first()).toBe(live - 5);
    await page.evaluate(() => getSelection()?.removeAllRanges());
    await drag(400, 100);
    await expect.poll(first).toBe(live);
  });

  test("returns to the main chat when its shell ends", async ({ page, isolatedDaemon: daemon }) => {
    await startFinished(page, daemon);
    await openTerminal(page);
    await openTerminal(page);
    await workspaceButton(page).click();
    await expect(
      drawer(page).getByRole("region", { name: "Terminals" }).locator(".rail-item"),
    ).toHaveCount(2);
    await page.keyboard.press("Escape");
    await terminalInput(page).last().focus();
    await page.keyboard.insertText("exit 0");
    await page.keyboard.press("Enter");
    await expect(title(page)).toHaveText("hello");

    await workspaceButton(page).click();
    const remaining = drawer(page).getByRole("region", { name: "Terminals" }).locator(".rail-item");
    await expect(remaining).toHaveCount(1);
    await hold(remaining);
    await sheet(page, "Terminal actions").getByRole("button", { name: "Close terminal" }).click();
    await expect(remaining).toHaveCount(0);
  });
});

test.describe("unfolded", () => {
  test.use({ viewport: unfolded });

  test("opens one rail at a time beside a floating stage", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await page.goto(daemon.url);
    await expect(home(page)).toBeVisible();
    await startFinished(page, daemon);
    expect((await box(home(page))).width).toBe(288);
    const layout = page.locator(".workspace-layout");
    await expect(layout).toHaveCSS("border-radius", "12px");
    const stage = await box(layout);
    expect([stage.x, stage.y]).toEqual([288, 52]);
    expect(stage.x + stage.width).toBe(unfolded.width - 8);
    expect(stage.y + stage.height).toBe(unfolded.height - 12);
    await expect(back(page)).toHaveCount(0);
    await capture(page, "unfolded-sessions.png");

    await workspaceButton(page).click();
    await expect(home(page)).toBeHidden();
    expect((await box(rail(page))).width).toBe(272);
    const narrowed = await box(layout);
    expect([narrowed.x, narrowed.width]).toEqual([8, 536]);
    await capture(page, "unfolded-workspace.png");

    await page.getByRole("button", { name: "Sessions" }).click();
    await expect(rail(page)).toHaveCount(0);
    await expect(home(page)).toBeVisible();
    await page.getByRole("button", { name: "Sessions" }).click();
    await expect(home(page)).toBeHidden();
    expect((await box(layout)).width).toBe(unfolded.width - 16);
  });
});

test("folding keeps widgets and terminals alive", async ({ page, isolatedDaemon: daemon }) => {
  const streams: string[] = [];
  const sizes: { cols: number; rows: number }[] = [];
  page.on("websocket", (socket) => {
    if (socket.url().includes("/ws/pty")) {
      streams.push(socket.url());
      socket.on("framesent", ({ payload }) => {
        if (typeof payload === "string" && payload.includes('"resize"')) {
          sizes.push(JSON.parse(payload) as { cols: number; rows: number });
        }
      });
    }
  });
  let loads = 0;
  page.on("framenavigated", (frame) => {
    loads += frame.url().includes("/widgets/") ? 1 : 0;
  });
  const id = await startFinished(page, daemon);
  await command(page, daemon, "artifact.register", {
    sessionId: id,
    kind: "widget",
    title: "Latency Widget",
    content: "<!doctype html><p>p99 1.48 ms</p>",
  });
  await page.getByRole("button", { name: "Latency Widget" }).click();
  const frame = page.locator('iframe[title="Latency Widget"]');
  await expect(frame.contentFrame().locator("p")).toHaveText("p99 1.48 ms");
  await openTerminal(page);
  await page.evaluate(() => {
    const [widget, terminals] = [
      document.querySelector("iframe"),
      document.querySelector(".terminal"),
    ];
    Object.assign(window, { widget, terminals });
    Object.assign(widget?.contentWindow ?? {}, { marked: true });
  });
  const kept = () =>
    page.evaluate(() => {
      const { widget, terminals } = window as unknown as {
        widget: HTMLIFrameElement;
        terminals: Element;
      };
      return (
        widget === document.querySelector("iframe") &&
        terminals === document.querySelector(".terminal") &&
        Reflect.get(widget.contentWindow ?? {}, "marked") === true
      );
    });

  await page.evaluate(() => document.fonts.ready);
  const coverCols = await page.evaluate(() => {
    const screen = document.querySelector<HTMLElement>(".terminal-screen");
    const probe = document.querySelector<HTMLElement>(".terminal-probe");
    if (!screen || !probe) {
      return 0;
    }
    return Math.floor(screen.clientWidth / (probe.getBoundingClientRect().width / 64));
  });
  await expect.poll(() => sizes.at(-1)?.cols).toBe(coverCols);

  for (const posture of [unfolded, cover, unfolded, cover]) {
    await page.setViewportSize(posture);
    await expect(page.locator("html")).toHaveAttribute(
      "data-posture",
      posture === cover ? "compact" : "unfolded",
    );
    await expect(page.locator(".terminal")).toBeVisible();
    const slot = page.locator(".surface-slot");
    await expect(async () => {
      expect(await box(page.locator(".surface[data-visible=true]").last())).toEqual(
        await box(slot.last()),
      );
    }).toPass();
    if (posture === cover) {
      await expect.poll(() => sizes.at(-1)?.cols).toBe(coverCols);
    } else {
      await expect.poll(() => sizes.at(-1)?.cols ?? 0).toBeGreaterThan(coverCols);
    }
    expect(await kept()).toBe(true);
  }
  await terminalInput(page).focus();
  await page.keyboard.insertText("printf 'sti%s\\n' ll");
  await page.keyboard.press("Enter");
  await expect(terminal(page)).toContainText("still");
  expect(loads).toBe(1);
  expect(streams).toHaveLength(1);
  expect(sizes.length).toBeGreaterThanOrEqual(5);
  expect(sizes.every(({ cols, rows }) => cols > 0 && rows > 0)).toBe(true);
});

test("the Android shell goes back in four steps", async ({ page, isolatedDaemon: daemon }) => {
  await installHost(page);
  await startFinished(page, daemon);
  await openTerminal(page);
  await workspaceButton(page).click();
  await expect(drawer(page)).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(drawer(page)).toHaveCount(0);
  await expect(keys(page)).toBeVisible();

  expect(await pressBack(page)).toBe(true);
  await expect(title(page)).toHaveText("hello");
  await page.getByRole("button", { name: "Agent configuration" }).click();
  const agent = sheet(page, "Agent configuration");
  await agent.getByRole("button", { name: "Permission" }).click();
  expect(await pressBack(page)).toBe(true);
  await expect(sheet(page, "Permission")).toHaveCount(0);
  await expect(agent).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(agent).toHaveCount(0);

  expect(await canGoBack(page)).toBe(true);
  expect(await pressBack(page)).toBe(true);
  await expect(home(page)).toBeVisible();
  expect(await canGoBack(page)).toBe(false);
  expect(await pressBack(page)).toBe(false);

  await home(page).getByRole("button", { name: "Settings" }).click();
  await expect(title(page)).toHaveText("Settings");
  expect(await canGoBack(page)).toBe(true);
  expect(await pressBack(page)).toBe(true);
  await expect(title(page)).toHaveText("hello");
  await page.setViewportSize(unfolded);
  await expect.poll(() => canGoBack(page)).toBe(false);
  expect(await pressBack(page)).toBe(false);
});

test("the Android shell attaches a picture and goes back out of its preview", async ({
  page,
  isolatedDaemon: daemon,
}) => {
  await installHost(page);
  await page.goto(daemon.url);
  await home(page).getByRole("button", { name: "New session" }).click();
  const picture = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(400, 300);
    canvas.getContext("2d")?.fillRect(0, 0, 400, 300);
    const blob = await canvas.convertToBlob();
    return [...new Uint8Array(await blob.arrayBuffer())];
  });
  const upload = Promise.withResolvers<void>();
  await page.route("**/api/attachments?*", async (route) => {
    await upload.promise;
    await route.continue();
  });
  const choosing = page.waitForEvent("filechooser");
  await attach(page).click();
  const chooser = await choosing;
  expect(chooser.isMultiple()).toBe(true);
  await chooser.setFiles(
    ["one.png", "two.png"].map((name) => ({
      name,
      mimeType: "image/png",
      buffer: Buffer.from(picture),
    })),
  );
  await expect(composer(page).locator("[data-upload-chip]")).toHaveCount(2);
  await expect(send(page)).toBeDisabled();
  await expect(send(page)).not.toHaveAttribute("data-ready");
  upload.resolve();
  const chips = composer(page).locator("[data-attachment-chip]");
  await expect(chips).toHaveText(["one.png", "two.png"]);
  expect((await box(chips.first())).height).toBe(30);
  await expect(send(page)).toHaveAttribute("data-ready", "true");
  await capture(page, "cover-attachments.png");

  await send(page).click();
  await expect(log(page)).toContainText("blocks:");
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--safe-top", "40px");
    document.documentElement.style.setProperty("--bottom-dock-inset", "32px");
  });
  await page.getByRole("button", { name: "Preview two.png" }).click();
  const viewer = page.getByRole("dialog", { name: "two.png" });
  await expect(viewer.getByRole("img", { name: "two.png" })).toBeVisible();
  const place = viewer.getByText("2 of 2", { exact: true });
  const count = await box(place);
  expect([count.x, count.y]).toEqual([16, 40]);
  const zoom = await box(viewer.getByRole("button", { name: "Zoom in" }));
  expect(zoom.y + zoom.height / 2).toBeLessThan(cover.height - 32);
  await capture(page, "cover-preview.png");

  expect(await canGoBack(page)).toBe(true);
  expect(await pressBack(page)).toBe(true);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(log(page)).toBeVisible();
  await expect(home(page)).toBeHidden();
  expect(await pressBack(page)).toBe(true);
  await expect(home(page)).toBeVisible();
});

test("settings hold only the paired desktop and the busy choice", async ({
  page,
  isolatedDaemon: daemon,
}) => {
  await installHost(page);
  await page.goto(daemon.url);
  await home(page).getByRole("button", { name: "Settings" }).click();
  const paired = page.getByRole("region", { name: "Paired Desktop" });
  await expect(paired).toContainText("workstation");
  await expect(paired.getByRole("status")).toHaveText("Connected");
  const general = page.getByRole("region", { name: "General" });
  await expect(general.getByRole("button")).toHaveText(["When busySteer"]);
  const busy = general.getByRole("button", { name: /^When busy/ });
  expect((await box(busy)).height).toBe(52);

  const saved: { key: string; value: unknown }[] = [];
  page.on("request", (request) => {
    const { type, payload } = request.method() === "POST" ? request.postDataJSON() : {};
    if (type === "preferences.save") {
      saved.push(payload);
    }
  });
  await command(page, daemon, "preferences.save", { key: "enterWhileRunning", value: "queue" });
  await expect(busy).toContainText("Queue");
  await busy.click();
  await sheet(page, "When busy").getByRole("radio", { name: "Steer" }).click();
  await expect(busy).toContainText("Steer");
  await expect.poll(() => saved).toEqual([{ key: "mobile:enterWhileRunning", value: "steer" }]);
  await page.reload();
  await home(page).getByRole("button", { name: "Settings" }).click();
  await expect(busy).toContainText("Steer");
  await capture(page, "cover-settings.png");

  await paired.getByRole("button", { name: "Disconnect" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as ReportingWindow).reports.disconnected))
    .toBe(true);
});

const slots = (page: Page) => page.locator(".slot");
const sidebarRow = (page: Page, name: string) =>
  page.locator(".sidebar").getByRole("button", { name, exact: true });
const arrangement = async (page: Page) => ({
  route: new URL(page.url()).hash,
  slots: await slots(page).evaluateAll((all) =>
    all.map((slot) => ({
      focused: slot.hasAttribute("data-focused"),
      panes: [...slot.querySelectorAll(".pane")].map((pane) => ({
        focused: pane.hasAttribute("data-focused"),
        tabs: [...pane.querySelectorAll<HTMLElement>(".band-tab")].map(
          ({ dataset }) => `${dataset.tab}${dataset.active === undefined ? "" : " (active)"}`,
        ),
      })),
    })),
  ),
  shelves: await page
    .locator(".sidebar .shelf-trigger")
    .evaluateAll((all) => all.map((shelf) => `${shelf.textContent} ${shelf.ariaExpanded}`)),
});
type Arrangement = Awaited<ReturnType<typeof arrangement>>;
const expectArrangement = (page: Page, expected: Arrangement) =>
  expect.poll(() => arrangement(page)).toEqual(expected);

async function openDesktop(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    viewport: desktop,
    hasTouch: false,
    isMobile: false,
  });
  return context.newPage();
}

async function split(page: Page, name: string): Promise<void> {
  const row = await box(sidebarRow(page, name));
  const slot = await box(slots(page));
  await page.mouse.move(row.x + 40, row.y + 8);
  await page.mouse.down();
  await page.mouse.move(slot.x + slot.width * 0.9, slot.y + slot.height / 2, { steps: 8 });
  await expect(page.locator(".drop-preview")).toHaveAttribute("data-zone", "right");
  await page.mouse.up();
  await expect(slots(page)).toHaveCount(2);
}

async function finish(page: Page, name: string): Promise<string> {
  await startSession(page, name);
  await expect(page.locator(".answer")).toContainText(`echo: ${name}`);
  await expect(page.locator(".assistant-message .message-footer")).toBeVisible();
  return decodeURIComponent(new URL(page.url()).hash.split("/").at(-1) ?? "");
}

test.describe("beside a desktop", () => {
  for (const [name, viewport] of [
    ["cover", cover],
    ["unfolded", unfolded],
  ] as const) {
    test(`navigates on its own when ${name}`, async ({
      browser,
      page: phone,
      isolatedDaemon: daemon,
    }) => {
      const window = await openDesktop(browser);
      const alpha = await openSession(window, daemon, "alpha work");
      await expect(window.locator(".answer")).toContainText("echo: alpha work");
      await command(window, daemon, "artifact.register", {
        sessionId: alpha,
        kind: "markdown",
        title: "Findings",
        content: "The divider is stable.",
      });
      await window.keyboard.press("Meta+j");
      await expect(terminalInput(window)).toBeFocused();
      await window.getByRole("button", { name: "Pane layout" }).click();
      await window.getByRole("menuitem", { name: "Split down" }).click();
      await expect(window.getByRole("region", { name: "Pane" })).toHaveCount(2);
      await finish(window, "beta work");
      const gamma = await finish(window, "gamma work");
      await command(window, daemon, "session.lifecycle.set", {
        sessionId: gamma,
        lifecycle: "settled",
      });
      await expect(window.locator(".sidebar .shelf-trigger")).toHaveText("Settled1");
      await sidebarRow(window, "alpha work").click();
      await expect(window.getByRole("region", { name: "Pane" })).toHaveCount(2);
      await split(window, "beta work");
      const arranged = await arrangement(window);
      expect(arranged.slots.map(({ panes }) => panes.length)).toEqual([2, 1]);
      expect(arranged.shelves).toEqual(["Settled1 false"]);

      const saved = new Set<string>();
      phone.on("request", (request) => {
        const { type, payload } = request.method() === "POST" ? request.postDataJSON() : {};
        if (type === "preferences.save") {
          saved.add(payload.key);
        }
      });
      const reach = async (session: string) => {
        if (viewport === cover) {
          while (!(await home(phone).isVisible())) {
            await back(phone).click();
          }
        } else if (!(await home(phone).isVisible())) {
          await phone.getByRole("button", { name: "Sessions" }).click();
        }
        await home(phone).getByRole("button", { name: session, exact: true }).click();
      };
      await phone.setViewportSize(viewport);
      await phone.goto(daemon.url);
      await home(phone)
        .getByRole("button", { name: /^Settled/ })
        .click();
      await reach("gamma work");
      await expect(title(phone)).toHaveText("gamma work");
      await reach("alpha work");
      await phone.getByRole("button", { name: "Findings" }).click();
      await expect(phone.getByRole("article", { name: "Findings" })).toBeVisible();

      await reach("beta work");
      await prompt(phone).fill("typed on the phone");
      const desktopDraft = slots(window).nth(1).getByRole("textbox", { name: "Message" });
      await expect(desktopDraft).toHaveText("typed on the phone");
      await send(phone).click();
      await expect(slots(window).nth(1).getByRole("log")).toContainText("echo: typed on the phone");

      await reach("alpha work");
      await workspaceButton(phone).click();
      await phone
        .getByRole("region", { name: "Terminals" })
        .getByRole("button")
        .filter({ hasNotText: /^$/ })
        .click();
      await terminalInput(phone).focus();
      await phone.keyboard.insertText("printf 'sha%s\\n' red");
      await phone.keyboard.press("Enter");
      await expect(terminal(phone)).toContainText("shared");
      await expect(window.locator(".terminal-rows")).toContainText("shared");
      expect([...saved].toSorted().map((key) => key.replace(/[^:]+$/, ""))).toContain(
        "mobile:workspace:",
      );
      expect([...saved].filter((key) => !key.startsWith("mobile:"))).toEqual([]);

      await expectArrangement(window, arranged);
      await window.reload();
      await expectArrangement(window, arranged);
      await window.goto("about:blank");
      await window.goto(daemon.url);
      await expectArrangement(window, arranged);

      await phone.reload();
      await expect(terminal(phone)).toContainText("shared");
      await expect(title(phone)).not.toHaveText("alpha work");
      expect(decodeURIComponent(new URL(phone.url()).hash)).toBe(`#/sessions/${alpha}`);
      await reach("beta work");
      await expect(log(phone)).toContainText("echo: typed on the phone");
      await expect(prompt(phone)).toHaveText("");
      await desktopDraft.fill("typed on the desktop");
      await expect(prompt(phone)).toHaveText("typed on the desktop");
      await window.context().close();
    });
  }

  test("keeps an untouched side chat that the other still shows", async ({
    browser,
    page: phone,
    isolatedDaemon: daemon,
  }) => {
    const window = await openDesktop(browser);
    const id = await openSession(window, daemon, "alpha work");
    await expect(window.locator(".answer")).toContainText("echo: alpha work");
    await window.getByRole("button", { name: "New tab" }).click();
    await window.getByRole("menuitem", { name: "New side chat" }).click();
    const header = window.locator(".subagent-header");
    await expect(header).toHaveText("Side chats/Side chat");

    await phone.goto(`${daemon.url}#/sessions/${id}`);
    const choose = async (name: string) => {
      await workspaceButton(phone).click();
      await drawer(phone).getByRole("button", { name, exact: true }).click();
      await expect(drawer(phone)).toHaveCount(0);
    };
    await choose("Side chat");
    await expect(title(phone)).toHaveText("Side chat");
    await choose("Main chat");
    await expect(title(phone)).toHaveText("alpha work");
    await workspaceButton(phone).click();
    const listed = drawer(phone).getByRole("button", { name: "Side chat", exact: true });
    await expect(listed).toBeVisible();
    await expect(header).toHaveText("Side chats/Side chat");

    await window.getByRole("button", { name: "Close Side chats" }).click();
    await expect(listed).toHaveCount(0);
    await window.context().close();
  });

  test("keeps its own sessions when one window changes size", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    await page.setViewportSize(desktop);
    await openSession(page, daemon, "alpha work");
    await expect(page.locator(".answer")).toContainText("echo: alpha work");
    await finish(page, "beta work");
    await finish(page, "gamma work");
    await sidebarRow(page, "alpha work").click();
    await split(page, "beta work");
    const arranged = await arrangement(page);

    await page.setViewportSize(cover);
    await expect(title(page)).toHaveText("beta work");
    await back(page).click();
    await home(page).getByRole("button", { name: "gamma work" }).click();
    await expect(title(page)).toHaveText("gamma work");
    const { hash } = new URL(page.url());

    await page.setViewportSize(desktop);
    await expectArrangement(page, arranged);
    await page.setViewportSize(unfolded);
    await expect(title(page)).toHaveText("gamma work");
    await expect.poll(() => new URL(page.url()).hash).toBe(hash);
    await page.reload();
    await expect(title(page)).toHaveText("gamma work");
    await page.setViewportSize(desktop);
    await expectArrangement(page, arranged);
    await page.reload();
    await expectArrangement(page, arranged);
  });
});
