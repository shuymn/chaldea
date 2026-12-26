import { tmpdir } from "node:os";

import { expect, type Locator, type Page } from "@playwright/test";

import { test } from "./daemon";
import { box, capture, command, openSession, pane, paneWith, prompt, startSession } from "./page";
import { observeProblems } from "./problems";

const slot = (page: Page) => page.locator(".slot");
const row = (page: Page, title: string) =>
  page.locator(".sidebar .session-row", {
    has: page.getByRole("button", { name: title, exact: true }),
  });
const terminalInput = (page: Page) => page.getByRole("textbox", { name: "Terminal input" });
const chatPane = (page: Page) =>
  pane(page).filter({ has: page.getByRole("heading", { name: /^Chat/ }) });
const preview = (page: Page) => page.locator(".drop-preview");
const pill = (page: Page) => page.locator(".drag-pill");

test.use({ agentEnvironment: { SHELL: "/bin/sh", PS1: "$ ", HOME: tmpdir() } });

type Point = { x: number; y: number };

async function within(target: Locator, across: number, down: number): Promise<Point> {
  const { x, y, width, height } = await box(target);
  return { x: x + width * across, y: y + height * down };
}

async function dragTo(page: Page, source: Locator, to: Point): Promise<void> {
  const from = await within(source, 0.4, 0.5);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 3, from.y + 3);
  await expect(pill(page)).toHaveCount(0);
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await expect(pill(page)).toBeVisible();
}

async function drop(page: Page, source: Locator, to: Point, zone: string): Promise<void> {
  await dragTo(page, source, to);
  await expect(preview(page)).toHaveAttribute("data-zone", zone);
  await page.mouse.up();
  await expect(pill(page)).toHaveCount(0);
}

async function finished(page: Page, ...texts: string[]): Promise<void> {
  for (const text of texts) {
    await startSession(page, text);
    await expect(page.locator(".answer")).toContainText(`echo: ${text}`);
    await expect(page.locator(".assistant-message .message-footer")).toBeVisible();
  }
}

const session = (page: Page) => new URL(page.url()).hash.split("/").at(-1);

test("splits sessions from the sidebar and keeps their panes", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const problems = await observeProblems(page);
  const sockets: string[] = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  const alpha = await openSession(page, daemon, "alpha work");
  await page.keyboard.press("Meta+j");
  await expect(terminalInput(page)).toBeFocused();
  await page.keyboard.type("echo kept-$((1+1))\n");
  await expect(page.locator(".terminal")).toContainText("kept-2");
  await chatPane(page).getByRole("button", { name: "Pane layout" }).click();
  await page.getByRole("menuitem", { name: "Split down" }).click();
  await expect(pane(page)).toHaveCount(2);
  await finished(page, "beta work");
  const beta = session(page);
  await finished(page, "gamma work");
  await expect(slot(page)).toHaveCount(1);

  await row(page, "alpha work").getByRole("button", { name: "alpha work" }).click();
  await expect(pane(page)).toHaveCount(2);
  await expect(page.locator(".terminal")).toContainText("kept-2");
  const opened = sockets.filter((url) => url.includes("/ws/pty?")).length;
  await page.locator(".terminal").evaluate((element) => Reflect.set(element, "canary", true));

  await dragTo(page, row(page, "beta work"), await within(slot(page), 0.9, 0.5));
  await expect(preview(page)).toHaveAttribute("data-zone", "right");
  await expect(pill(page)).toContainText("beta work");
  await expect(pill(page)).toContainText("Split right");
  await capture(page, "slot-drag.png");
  await page.keyboard.press("Escape");
  await expect(pill(page)).toHaveCount(0);
  await page.mouse.up();
  await expect(slot(page)).toHaveCount(1);
  expect(session(page)).toBe(alpha);

  await drop(page, row(page, "beta work"), await within(slot(page), 0.9, 0.5), "right");
  await expect(slot(page)).toHaveCount(2);
  expect(session(page)).toBe(beta);
  const left = slot(page).nth(0);
  const right = slot(page).nth(1);
  await expect(left.locator(".band-tab").first()).toHaveText("alpha work");
  await expect(right.locator(".band-tab")).toHaveText("beta work");
  await expect(left.locator(".band-tab .harness-glyph")).toHaveCount(1);
  await expect(row(page, "beta work")).toHaveAttribute("data-selected", "true");
  await expect(page.locator(".sidebar .session-row[data-selected]")).toHaveCount(1);
  await expect(page.locator(".sidebar [aria-current]")).toHaveCount(1);
  await expect(page.locator(".pane[data-focused]")).toHaveCount(1);
  await capture(page, "slot-split.png");

  await page.locator(".terminal").click();
  await page.keyboard.type("echo again-$((2+2))\n");
  await expect(page.locator(".terminal")).toContainText("again-4");
  await expect(row(page, "alpha work")).toHaveAttribute("data-selected", "true");
  expect(session(page)).toBe(alpha);
  await right.getByRole("textbox", { name: "Message" }).click();
  expect(session(page)).toBe(beta);

  await row(page, "gamma work").getByRole("button", { name: "gamma work" }).click();
  await expect(right.locator(".band-tab")).toHaveText("gamma work");
  await expect(left.locator(".pane")).toHaveCount(2);
  await row(page, "alpha work").getByRole("button", { name: "alpha work" }).click();
  await expect(slot(page)).toHaveCount(2);
  await expect(right.locator(".band-tab")).toHaveText("gamma work");
  expect(session(page)).toBe(alpha);

  await drop(page, left.locator(".band-tab").first(), await within(right, 0.5, 0.95), "bottom");
  await expect(slot(page)).toHaveCount(2);
  const [first, second] = [await box(slot(page).nth(0)), await box(slot(page).nth(1))];
  expect(first.width).toBe(second.width);
  await expect(slot(page).nth(0).locator(".band-tab")).toHaveText("gamma work");
  await expect(slot(page).nth(1).locator(".band-tab").first()).toHaveText("alpha work");
  const handle = page.getByRole("separator", { name: "Resize sessions" });
  await handle.press("ArrowDown");
  await expect.poll(async () => (await box(slot(page).nth(0))).height).not.toBe(first.height);
  expect(
    await page.locator(".terminal").evaluate((element) => Reflect.get(element, "canary")),
  ).toBe(true);
  expect(sockets.filter((url) => url.includes("/ws/pty?"))).toHaveLength(opened);

  await page.reload();
  await expect(slot(page)).toHaveCount(2);
  expect(session(page)).toBe(alpha);
  await page.getByRole("button", { name: "Close alpha work" }).click();
  await expect(slot(page)).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
  await expect(row(page, "alpha work")).toBeVisible();
  await expect(row(page, "gamma work")).toHaveAttribute("data-selected", "true");
  expect(problems).toEqual([]);
});

test("starts a session in its slot and closes the slot of an archived one", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const first = await openSession(page, daemon, "first");
  await finished(page, "second");
  await drop(page, row(page, "first"), await within(slot(page), 0.05, 0.5), "left");
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(slot(page).nth(0).getByRole("heading")).toHaveText("New session");
  await expect(slot(page).nth(1).locator(".band-tab")).toHaveText("second");
  await prompt(page).first().fill("third");
  await prompt(page).first().press("Enter");
  await expect(slot(page).nth(0).locator(".band-tab")).toHaveText("third");
  await expect(slot(page).nth(1).locator(".band-tab")).toHaveText("second");

  await page.evaluate((id) => {
    window.location.hash = `#/sessions/${id}`;
  }, first);
  await expect(slot(page).nth(0).locator(".band-tab")).toHaveText("first");
  await command(page, daemon, "session.lifecycle.set", { sessionId: first, lifecycle: "archived" });
  await expect(slot(page)).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
  await expect(row(page, "second")).toHaveAttribute("data-selected", "true");
});

test("drags tabs, new tabs and subagents into panes", async ({ isolatedDaemon: daemon, page }) => {
  const parentId = await openSession(page, daemon, "tabs");
  const addTab = page.getByRole("button", { name: "New tab" });
  const item = (name: string) => page.getByRole("menuitem", { name });

  await addTab.click();
  await item("New terminal").hover();
  await page.mouse.down();
  const popup = await box(page.getByRole("menu"));
  await page.mouse.move(popup.x + popup.width - 8, popup.y + 20, { steps: 4 });
  await expect(pill(page)).toHaveCount(0);
  const edge = await within(pane(page), 0.5, 0.95);
  await page.mouse.move(edge.x, edge.y, { steps: 6 });
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(preview(page)).toHaveAttribute("data-zone", "bottom");
  await page.mouse.up();
  await expect(pane(page)).toHaveCount(2);
  await expect(paneWith(page, "sh ·").locator(".band-tab")).toHaveCount(1);
  await expect(terminalInput(page)).toBeFocused();

  await chatPane(page).getByRole("button", { name: "New tab" }).click();
  await dragTo(page, item("New side chat"), await within(paneWith(page, "sh ·"), 0.5, 0.5));
  await expect(preview(page)).toHaveAttribute("data-zone", "center");
  await page.mouse.up();
  await expect(paneWith(page, "Side chat").locator(".band-tab")).toHaveText([
    /^sh ·/,
    "Side chats · 1",
  ]);

  const side = page.locator(".band-tab", { hasText: "Side chat" });
  await drop(page, side, await within(chatPane(page), 0.95, 0.5), "right");
  await expect(pane(page)).toHaveCount(3);
  await drop(page, side, await within(paneWith(page, "sh ·").locator(".band"), 0.6, 0.5), "center");
  await expect(pane(page)).toHaveCount(2);

  const child = crypto.randomUUID();
  await command(page, daemon, "session.create", {
    sessionId: child,
    kind: "subagent",
    parentId,
    title: "audit-firewall",
  });
  await command(page, daemon, "session.prompt", { sessionId: child, text: "wait" });
  const bar = page.locator(".subagent-bar");
  await expect(bar).toContainText("Watching the build");
  await drop(page, bar, await within(chatPane(page), 0.05, 0.4), "left");
  await expect(pane(page)).toHaveCount(3);
  await expect(paneWith(page, "audit-firewall").locator(".band-tab")).toHaveCount(1);

  const chat = page.getByRole("heading", { name: "Chat", exact: true });
  const from = await within(chat, 0.5, 0.5);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 200, from.y + 200, { steps: 4 });
  await expect(pill(page)).toHaveCount(0);
  await page.mouse.up();
  await command(page, daemon, "session.cancel", { sessionId: child });
});

test("fills an empty pane and closes it with a clean exit", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "launcher");
  const split = async () => {
    await page.getByRole("button", { name: "Pane layout" }).first().click();
    await page.getByRole("menuitem", { name: "Split right" }).click();
    await expect(pane(page)).toHaveCount(2);
  };
  await split();
  const launcher = page.getByRole("group", { name: "Open in this pane" });
  await expect(launcher.getByRole("button")).toHaveText([
    "New terminal",
    "New side chat",
    "Side chats",
    "Subagents",
  ]);
  await capture(page, "pane-launcher.png");
  await launcher.getByRole("button", { name: "New terminal" }).click();
  await expect(terminalInput(page)).toBeFocused();
  await expect(paneWith(page, "sh ·").locator(".band-tab")).toHaveCount(1);
  await page.keyboard.type("exit 0\n");
  await expect(pane(page)).toHaveCount(1);
  await expect(page.locator(".band-tab")).toHaveText(["Chat"]);

  await split();
  await launcher.getByRole("button", { name: "New terminal" }).click();
  await expect(terminalInput(page)).toBeFocused();
  await page.keyboard.type("exit 3\n");
  await expect(page.locator(".terminal-exit")).toHaveText("Process exited with code 3");
  await expect(pane(page)).toHaveCount(2);
});

test("discards an untouched side chat and briefs a used one", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "remember the walrus");
  await expect(page.locator(".answer")).toContainText("echo: remember the walrus");
  const add = async (name: string) => {
    await page.getByRole("button", { name: "New tab" }).click();
    await page.getByRole("menuitem", { name }).click();
  };
  await add("New side chat");
  await expect(page.locator(".handoff-armed")).toHaveText(
    "Branches from the main chat on your first message",
  );
  const sideChats = page.locator('.band-tab[data-tab="side-chats"]');
  const back = page.locator(".subagent-back");
  const header = page.locator(".subagent-header");
  await expect(header).toHaveText("Side chats/Side chat");
  await expect(prompt(page)).toBeFocused();
  await back.click();
  await expect(sideChats).toHaveText("Side chats");
  await expect(page.getByText("No active side chats")).toBeVisible();
  await expect(page.locator(".rail-list button")).toHaveCount(0);

  await add("New side chat");
  await expect(header).toHaveText("Side chats/Side chat");
  await page.getByRole("button", { name: /^Close Side chats/ }).click();
  await expect(page.locator(".band-tab")).toHaveText(["Chat"]);
  await add("Side chats");
  await expect(page.getByText("No active side chats")).toBeVisible();

  await add("New side chat");
  await header.getByRole("button", { name: "Open in a tab" }).click();
  await expect(page.locator(".band-tab")).toHaveText(["Chat", "Side chats · 1", "Side chat"]);
  await expect(header).toHaveCount(0);
  await page.getByRole("button", { name: "Close Side chat", exact: true }).click();
  await expect(page.locator(".band-tab")).toHaveText(["Chat", "Side chats"]);
  await page.getByRole("button", { name: "Close Side chats" }).click();
  await expect(page.locator(".band-tab")).toHaveText(["Chat"]);
  const closed = async (count: number) => {
    await page.getByRole("button", { name: "New tab" }).click();
    await expect(page.getByRole("menuitem", { name: "New terminal" })).toBeVisible();
    await expect(page.getByText("Closed tabs")).toHaveCount(count);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  };
  await closed(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
  await closed(0);

  await add("New side chat");
  await expect(page.locator(".handoff-armed")).toBeVisible();
  await prompt(page).fill("what animal?");
  await prompt(page).press("Enter");
  await expect(page.locator(".answer")).toContainText("remember the walrus");
  await expect(page.locator(".answer")).toContainText("history_search");
  await expect(page.locator(".handoff-trigger")).toHaveText("Context from the main chat (1 turn)");
  await expect(header).toHaveText("Side chats/what animal?");
  await back.click();
  await expect(page.locator(".rail-list .row-title")).toHaveText("what animal?");
  await page.locator(".rail-list .row-open").click();
  await header.getByRole("button", { name: "Open in a tab" }).click();
  await page.getByRole("button", { name: "Close what animal?" }).click();
  await closed(1);
});

test("opens a linked subagent inside the slot of its main session", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const main = await openSession(page, daemon, "family");
  const create = async (kind: string, parentId: string, title: string) => {
    const sessionId = crypto.randomUUID();
    await command(page, daemon, "session.create", { sessionId, kind, parentId, title });
    return sessionId;
  };
  const side = await create("side", main, "aside");
  const first = await create("subagent", side, "level one");
  const second = await create("subagent", first, "level two");
  await command(page, daemon, "session.prompt", { sessionId: second, text: "permit make" });
  const approval = page.getByRole("region", { name: "Approval request" });
  await expect(approval).toContainText("level two");
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(approval).toHaveCount(0);

  await finished(page, "elsewhere");
  await drop(page, row(page, "family"), await within(slot(page), 0.05, 0.5), "left");
  await expect(slot(page)).toHaveCount(2);
  await row(page, "elsewhere").getByRole("button", { name: "elsewhere" }).click();
  await page.evaluate((id) => {
    window.location.hash = `#/sessions/${id}`;
  }, second);
  const family = slot(page).nth(0);
  await expect(family.locator(".band-tab[data-active]")).toHaveText("level two");
  await expect(slot(page)).toHaveCount(2);
  await expect(slot(page).nth(1).locator(".band-tab")).toHaveText("elsewhere");
  expect(session(page)).toBe(main);

  await page.goto("about:blank");
  await page.goto(`${daemon.url}#/sessions/${first}`);
  await expect(page.locator(".slot").first().locator(".band-tab[data-active]")).toHaveText(
    "level one",
  );
  await expect.poll(() => session(page)).toBe(main);
});

test("answers a question after its turn has ended", async ({ isolatedDaemon: daemon, page }) => {
  await openSession(page, daemon, "ask later");
  const question = page.getByRole("region", { name: "Question" });
  await expect(page.locator(".assistant-message .message-footer")).toBeVisible();
  await expect(question).toBeVisible();
  await question.getByText("SQLite").click();
  const submit = question.getByRole("button", { name: "Answer" });
  await submit.click();
  await expect(question).toHaveCount(0);
  await expect(page.locator(".answer")).toContainText("echo: > Which store");
});
