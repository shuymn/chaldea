import { tmpdir } from "node:os";

import { expect, type Page } from "@playwright/test";

import { test } from "./daemon";
import {
  box,
  capture,
  command,
  openSession,
  pane,
  paneWith,
  prompt,
  spawn,
  startSession,
} from "./page";
import { observeProblems } from "./problems";

const terminal = (page: Page) => page.locator(".terminal");
const terminalInput = (page: Page) => page.getByRole("textbox", { name: "Terminal input" });

test.use({
  agentEnvironment: { SHELL: "/bin/sh", PS1: "$ ", HOME: tmpdir(), LC_ALL: "en_US.UTF-8" },
});

async function choose(page: Page, tab: string, menu: string, item: string): Promise<void> {
  await paneWith(page, tab).getByRole("button", { name: menu }).click();
  await page.getByRole("menuitem", { name: item }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
}

const octal = (text: string) =>
  [...Buffer.from(text)]
    .map((byte) => (byte < 0x80 ? String.fromCodePoint(byte) : `\\${byte.toString(8)}`))
    .join("");

async function openTerminal(page: Page): Promise<void> {
  await choose(page, "Chat", "New tab", "New terminal");
  await expect(terminalInput(page)).toBeFocused();
}

type TerminalTraffic = {
  input: string[];
  replies: string[];
  sizes: { cols: number; rows: number }[];
  sockets: number;
};

function recordTerminals(page: Page): TerminalTraffic {
  const traffic: TerminalTraffic = { input: [], replies: [], sizes: [], sockets: 0 };
  page.on("websocket", (socket) => {
    if (!socket.url().includes("/ws/pty?")) {
      return;
    }
    traffic.sockets++;
    socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string") {
        const control = JSON.parse(payload);
        if (control.type === "reply") {
          traffic.replies.push(control.data);
        } else {
          traffic.sizes.push(control);
        }
      } else {
        traffic.input.push(payload.toString("utf8"));
      }
    });
  });
  return traffic;
}

async function run(page: Page, text: string): Promise<void> {
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

test("runs a login shell in a DOM terminal", async ({ isolatedDaemon: daemon, page }) => {
  const problems = await observeProblems(page);
  const traffic = recordTerminals(page);
  await openSession(page, daemon, "terminal work");
  await openTerminal(page);
  await expect(page.locator(".terminal-cursor")).toHaveCSS(
    "background-color",
    "rgb(246, 246, 246)",
  );

  await run(page, "printf 'rendered %s\\n' $((40+2))");
  const output = page.locator(".terminal-row").filter({ hasText: /^rendered 42$/ });
  await expect(output).toBeVisible();
  await expect(output).toHaveCSS("font-size", "13px");
  await expect(output).toHaveCSS("line-height", "20px");
  await expect(output).toHaveCSS("font-family", /^"JetBrains Mono Variable"/);
  await expect(output).toHaveCSS("color", "rgb(198, 198, 198)");
  await expect(output).toHaveCSS("user-select", "text");
  await expect(terminal(page)).toHaveCSS("background-color", "rgb(27, 27, 27)");
  await expect(async () => {
    const size = traffic.sizes.at(-1);
    await run(page, "clear; stty size");
    await expect(terminal(page)).toContainText(`${size?.rows} ${size?.cols}`, { timeout: 1000 });
  }).toPass();

  await run(
    page,
    'old=$(stty -g); stty raw -echo; printf \'\\033[c\'; reply=$(dd bs=1 count=9 2>/dev/null); stty "$old"; echo "answered ${#reply}"',
  );
  await expect(terminal(page)).toContainText("answered 9");
  expect(traffic.replies).toEqual(["\x1b[?62;22c"]);

  await run(page, "clear; printf '%0400d\\nafter\\n' 7");
  await expect(page.locator(".terminal-row").filter({ hasText: /^after$/ })).toBeVisible();
  await expect(page.locator('.terminal-row[data-wrapped="true"]')).not.toHaveCount(0);
  const copied = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".terminal-row")];
    const first = rows.findIndex((row) => /^0+$/.test(row.textContent));
    const last = rows.findIndex((row) => row.textContent === "after");
    window.getSelection()?.setBaseAndExtent(rows[first]!, 0, rows[last]!, 1);
    let text = "";
    document.addEventListener(
      "copy",
      ({ clipboardData }) => {
        text = clipboardData?.getData("text/plain") ?? "";
      },
      { once: true },
    );
    document.execCommand("copy");
    return text;
  });
  expect(copied).toBe(`${"7".padStart(400, "0")}\nafter`);

  traffic.input.length = 0;
  for (const key of ["c", "k", "Backspace", "b", "b"]) {
    await page.keyboard.press(`Meta+${key}`);
  }
  await expect(page.locator(".sidebar")).toBeVisible();
  expect(traffic.input).toEqual([]);
  await terminalInput(page).focus();

  await run(page, "cat");
  await page.keyboard.type("echoed");
  await expect(terminal(page)).toContainText("echoed");
  traffic.input.length = 0;
  await page.keyboard.press("Control+c");
  await expect.poll(() => traffic.input).toEqual(["\x03"]);
  await run(page, "echo status-$?");
  await expect(terminal(page)).toContainText("status-130");

  await page.locator(".terminal").evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true }));
  });
  const grid = traffic.sizes.at(-1)?.rows ?? 0;
  await expect(page.locator(".terminal-row")).toHaveCount(grid);
  await run(page, "seq 1 3000");
  await expect(page.locator(".terminal-row").filter({ hasText: /^3000$/ })).toBeVisible();
  await expect(page.locator(".terminal-row")).toHaveCount(grid);
  await terminal(page).hover();
  await page.mouse.wheel(0, -20 * 1500);
  await expect(page.locator(".terminal-row").filter({ hasText: /^1500$/ })).toHaveCount(1);
  await expect(page.locator(".terminal-row")).toHaveCount(grid);
  await expect(page.locator(".terminal-cursor")).toHaveCount(0);
  await page.mouse.wheel(0, 20 * 1500);
  await expect(page.locator(".terminal-cursor")).toHaveCount(1);
  expect(problems).toEqual([]);
});

test("leaves compositions to the input method", async ({ isolatedDaemon: daemon, page }) => {
  const traffic = recordTerminals(page);
  await openSession(page, daemon, "input method");
  await openTerminal(page);
  await run(page, "stty -echo; cat > /dev/null");
  traffic.input.length = 0;

  const compose = (text: string, confirmation: string) =>
    terminalInput(page).evaluate(
      (element: HTMLTextAreaElement, [data, key]) => {
        const keydown = (init: KeyboardEventInit) =>
          element.dispatchEvent(
            new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
          );
        element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        keydown({ key: "Process", keyCode: 229, isComposing: true });
        element.value = data;
        element.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
        keydown({ key: key, isComposing: true });
        element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data }));
        keydown({ key: key });
        return element.value;
      },
      [text, confirmation] as const,
    );
  expect(await compose("日本語", "Enter")).toBe("");
  await expect.poll(() => traffic.input).toEqual(["日本語"]);
  expect(await compose("", "Escape")).toBe("");
  await page.waitForTimeout(50);
  await page.keyboard.press("Escape");
  await expect.poll(() => traffic.input).toEqual(["日本語", "\x1b"]);
});

test("replays a terminal without answering old queries", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "reload");
  await openTerminal(page);
  await run(page, "stty -echo; printf '\\033[c'; read -r ignored; echo settled-$((1+1))");
  await expect(terminal(page)).toBeVisible();
  await page.waitForTimeout(100);
  await page.keyboard.press("Enter");
  await expect(terminal(page)).toContainText("settled-2");

  const traffic = recordTerminals(page);
  await page.reload();
  await expect(terminal(page)).toContainText("settled-2");
  await expect(terminalInput(page)).toBeFocused();
  await run(page, "echo alive-$((2+2))");
  await expect(terminal(page)).toContainText("alive-4");
  expect(traffic.input.join("")).toBe("echo alive-$((2+2))\r");
  expect(traffic.replies).toEqual([]);

  await page.evaluate(() => {
    document.documentElement.dataset.windowFocused = "false";
  });
  const cursor = page.locator(".terminal-cursor");
  await expect(cursor).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(cursor).toHaveCSS("outline", "1px solid rgb(246, 246, 246)");
  await expect(page.locator(".band-tab[data-active]")).toHaveCSS(
    "border-top-color",
    "rgb(70, 70, 70)",
  );

  await page.keyboard.press("Meta+w");
  await expect(terminal(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
  await page.keyboard.press("Meta+w");
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
  await page.keyboard.press("Meta+j");
  await expect(terminalInput(page)).toBeFocused();
  await run(page, "sleep 0.4; echo background; exit 3");
  await page.getByRole("button", { name: "Chat" }).click();
  const unseen = page.getByRole("img", { name: "New activity" });
  await expect(unseen).toBeVisible();
  const tab = page.locator(".band-tab", { has: page.locator(".band-tab-select") });
  const { width } = await box(tab);
  await tab.hover();
  await expect(unseen).toBeHidden();
  expect((await box(tab)).width).toBe(width);
  await page.locator(".band-tab-select").click();
  await expect(page.getByRole("img", { name: "New activity" })).toHaveCount(0);
  await expect(page.locator(".terminal-exit")).toHaveText("Process exited with code 3");
});

test("answers a query once while two windows show the terminal", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "shared");
  await openTerminal(page);
  await run(page, "echo shared-$((1+1))");
  await expect(terminal(page)).toContainText("shared-2");
  const other = await page.context().newPage();
  const traffic = recordTerminals(other);
  await other.goto(page.url());
  await expect(terminal(other)).toContainText("shared-2");
  await page.bringToFront();
  await run(
    page,
    'old=$(stty -g); stty raw -echo min 0 time 10; printf \'\\033[c\'; reply=$(cat); stty "$old"; echo "answered ${#reply}"',
  );
  await expect(terminal(page)).toContainText(/answered \d+/);
  expect(traffic.replies).toEqual(["\x1b[?62;22c"]);
  await expect(terminal(page)).toContainText("answered 9");
});

const widget = `<!doctype html>
<link rel="stylesheet" href="../pi.css">
<body style="margin:0;background:#1b1b1b;color:#f6f6f6;font:14px sans-serif">
<p id="count">0</p>
<button onclick="count.textContent = Number(count.textContent) + 1">Add</button>`;

test("keeps live surfaces through every layout change", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const problems = await observeProblems(page);
  const traffic = recordTerminals(page);
  const sessionId = await openSession(page, daemon, "surfaces");
  await openTerminal(page);
  await run(page, "marker=kept; echo ready-$((1+1))");
  await expect(terminal(page)).toContainText("ready-2");
  await page.getByRole("button", { name: "Chat" }).click();
  await command(page, daemon, "artifact.register", {
    sessionId,
    kind: "widget",
    title: "Latency Widget",
    content: widget,
  });
  const card = page.getByRole("button", { name: "Latency Widget" });
  expect((await box(card)).height).toBe(32);
  await expect(card).toHaveCSS("border-color", "rgb(70, 70, 70)");
  await expect(card).toHaveCSS("border-radius", "3px");
  await card.click();
  await expect(pane(page)).toHaveCount(2);
  await choose(page, "Latency Widget", "Pane layout", "Close pane");
  await expect(pane(page)).toHaveCount(1);
  await page.locator('.band-tab[data-tab^="canvas:"] .band-tab-select').click();

  const frame = page.frameLocator('iframe[title="Latency Widget"]');
  await frame.getByRole("button", { name: "Add" }).click();
  await page.locator("iframe").evaluate((element: HTMLIFrameElement) => {
    Reflect.set(element.contentWindow!, "__canary", "alive");
    element.contentDocument!.body.append("mutated");
    Reflect.set(globalThis, "frameLoads", 0);
    element.addEventListener("load", () =>
      Reflect.set(globalThis, "frameLoads", Reflect.get(globalThis, "frameLoads") + 1),
    );
  });
  const survives = async () => {
    expect(
      await page.locator("iframe").evaluate((element: HTMLIFrameElement) => ({
        canary: Reflect.get(element.contentWindow!, "__canary"),
        body: element.contentDocument!.body.textContent.includes("mutated"),
        count: element.contentDocument!.querySelector("#count")?.textContent,
        loads: Reflect.get(globalThis, "frameLoads"),
      })),
    ).toEqual({ canary: "alive", body: true, count: "1", loads: 0 });
    expect(traffic.sockets).toBe(1);
    expect(traffic.sizes.filter(({ cols, rows }) => cols < 2 || rows < 2)).toEqual([]);
  };
  const aligned = async (surface: string, tab: string) => {
    const bounds = await box(page.locator(surface));
    const slot = await box(paneWith(page, tab).locator(".surface-slot"));
    expect(bounds).toEqual(slot);
  };
  await survives();

  await choose(page, "Chat", "Pane layout", "Split right");
  await expect(pane(page)).toHaveCount(2);
  await aligned("iframe", "Latency Widget");
  await survives();
  await terminal(page).click();
  await expect(terminalInput(page)).toBeFocused();
  await choose(page, "Chat", "Pane layout", "Split down");
  await expect(pane(page)).toHaveCount(3);
  await expect(terminalInput(page)).toBeFocused();
  await aligned(".terminal", "sh ·");
  await survives();

  const splitter = page.getByRole("separator", { name: "Resize panes" }).first();
  const handle = await box(splitter);
  expect(handle.width).toBe(9);
  const before = await box(page.locator("iframe"));
  await page.mouse.move(handle.x + 1, handle.y + 200);
  await page.mouse.down();
  await page.mouse.move(handle.x + 121, handle.y + 200, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(async () => Math.round((await box(page.locator("iframe"))).width - before.width))
    .toBe(-120);
  await splitter.press("ArrowLeft");
  await survives();

  await page.keyboard.press("Meta+b");
  await expect(page.locator(".sidebar")).toBeHidden();
  await expect(page.locator(".band-chrome")).toHaveCount(1);
  const chrome = await box(page.locator(".band-chrome"));
  expect(chrome).toMatchObject({ x: 0, y: 0 });
  const chat = await box(paneWith(page, "Chat").locator(".band-tab").first());
  expect(chat.x).toBe(chrome.width);
  expect(chrome.width).toBeGreaterThanOrEqual(106);
  for (const tab of ["Latency Widget", "sh ·"]) {
    const band = await box(paneWith(page, tab).locator(".band"));
    const first = await box(paneWith(page, tab).locator(".band-tab").first());
    expect(first.x).toBe(band.x);
  }
  await aligned("iframe", "Latency Widget");
  await survives();

  const settings = page.getByRole("region", { name: "Settings", exact: true });
  await page.keyboard.press("Meta+,");
  await expect(settings).toBeVisible();
  const settingsTab = settings.locator(".band-tab");
  const label = settingsTab.locator(".truncate");
  expect(await label.evaluate((text) => text.scrollWidth <= text.clientWidth)).toBe(true);
  expect((await box(settingsTab.locator(".band-tab-trailing"))).width).toBe(20);
  const [labelBox, closeBox] = [await box(label), await box(settingsTab.getByRole("button"))];
  expect(labelBox.width).toBeGreaterThan(50);
  expect(closeBox.x).toBeGreaterThanOrEqual(labelBox.x + labelBox.width);
  await expect(pane(page)).toHaveCount(0);
  await expect(terminal(page)).toBeHidden();
  expect(await box(settings)).toMatchObject({ x: 0, y: 0, width: 1440, height: 900 });
  await expect(page.locator(".band-chrome:visible")).toHaveCount(1);
  await settings.getByRole("button", { name: "Show sidebar" }).click();
  await expect(page.getByRole("button", { name: "Hide sidebar" })).toBeFocused();
  await page.keyboard.press("Meta+b");
  await expect(settings.getByRole("button", { name: "Show sidebar" })).toBeFocused();
  await survives();
  await page.keyboard.press("Meta+w");
  await expect(settings).toHaveCount(0);
  await page.keyboard.press("Meta+b");
  const gear = page.getByRole("button", { name: "Settings", exact: true });
  await expect(gear).toHaveAttribute("aria-pressed", "false");
  await gear.click();
  await expect(settings).toBeVisible();
  await expect(gear).toHaveAttribute("aria-pressed", "true");
  await gear.click();
  await expect(settings).toHaveCount(0);
  await page.keyboard.press("Meta+b");
  await expect(pane(page)).toHaveCount(3);
  await aligned("iframe", "Latency Widget");
  await survives();

  await choose(page, "Latency Widget", "Pane layout", "Maximize pane");
  await expect(pane(page)).toHaveCount(1);
  await expect(page.locator(".band-chrome:visible")).toHaveCount(1);
  expect(await box(page.locator("iframe"))).toMatchObject({ x: 0, y: 36, width: 1440 });
  await survives();
  await choose(page, "Latency Widget", "Pane layout", "Restore panes");
  await expect(pane(page)).toHaveCount(3);
  await survives();

  await page.keyboard.press("Meta+b");
  await expect(page.locator(".sidebar")).toBeVisible();
  await choose(page, "sh ·", "Pane layout", "Close pane");
  await choose(page, "Latency Widget", "Pane layout", "Close pane");
  await expect(pane(page)).toHaveCount(1);
  await expect(page.locator(".band-tab")).toHaveCount(3);
  await survives();
  await page.locator('.band-tab[data-tab^="terminal:"] .band-tab-select').click();
  await run(page, "echo $marker-$((3+3))");
  await expect(terminal(page)).toContainText("kept-6");
  await survives();

  await command(page, daemon, "artifact.register", {
    sessionId,
    kind: "widget",
    title: "Latency Widget",
    content: widget.replace(">0<", ">7<"),
  });
  await expect(frame.locator("#count")).toHaveText("7");
  await expect(page.locator("iframe")).toHaveCount(1);

  await page.getByRole("button", { name: "Close Latency Widget" }).click();
  await expect(page.locator("iframe")).toHaveCount(0);
  await choose(page, "Chat", "New tab", "Artifacts");
  await page.getByRole("button", { name: "Latency Widget" }).click();
  await expect(frame.locator("#count")).toHaveText("7");
  expect(problems).toEqual([]);
});

test("moves focus out of a collapsing sidebar", async ({ isolatedDaemon: daemon, page }) => {
  await page.goto(daemon.url);
  await page.getByRole("searchbox", { name: "Search sessions" }).focus();
  await page.keyboard.press("Meta+b");
  await expect(page.getByRole("button", { name: "Show sidebar" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Hide sidebar" })).toBeFocused();
});

test("shows subagents only once the conversation has loaded", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const sessionId = await openSession(page, daemon, "delegate");
  const log = page.getByRole("log");
  await expect(log).toContainText("echo: delegate");
  await spawn(page, daemon, sessionId, { title: "audit-firewall", prompt: "hi" });
  const bar = page.locator(".subagent-bar");
  await expect(bar).toContainText("audit-firewall");
  await prompt(page).fill("follow-up");
  await prompt(page).press("Enter");
  await expect(log).toContainText("echo: follow-up");
  await startSession(page, "elsewhere");
  await expect(log).toContainText("echo: elsewhere");

  const held = Promise.withResolvers<void>();
  await page.route("**/api/queries", async (route) => {
    const { type } = route.request().postDataJSON() as { type: string };
    if (type === "session.transcript") {
      await held.promise;
    }
    await route.continue();
  });
  await page.reload();
  await expect(log).toContainText("echo: elsewhere");
  await page.locator(".sidebar").getByRole("button", { name: "delegate", exact: true }).click();
  await expect(log).toHaveAttribute("aria-busy", "true");
  expect(await bar.count()).toBe(0);

  held.resolve();
  await expect(log).toHaveAttribute("aria-busy", "false");
  await expect(bar).toHaveCount(1);
  expect(
    await log.evaluate((column) =>
      [...column.children].map((child) =>
        child.classList.contains("subagent-bars") ? "subagents" : "turn",
      ),
    ),
  ).toEqual(["turn", "subagents", "turn"]);
});

test("collects subagents in one tab and pops them out", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const sessionId = await openSession(page, daemon, "delegate");
  await expect(page.getByRole("log")).toContainText("echo: delegate");
  const children = new Map<string, string>();
  for (const title of ["audit-firewall", "docs-table"]) {
    const text = title === "docs-table" ? "tour" : "wait";
    children.set(title, await spawn(page, daemon, sessionId, { title, prompt: text }));
  }
  const bar = page.locator(".subagent-bar").filter({ hasText: "audit-firewall" });
  await expect(bar).toContainText("Watching the build");
  expect((await box(bar)).height).toBe(32);
  await bar.click();
  await expect(pane(page)).toHaveCount(2);
  const subagents = paneWith(page, "Subagents");
  await expect(subagents.getByRole("heading", { name: "Subagents · 1" })).toBeVisible();
  const header = subagents.locator(".subagent-header");
  await expect(header).toContainText("audit-firewall");
  const nested = await spawn(page, daemon, children.get("audit-firewall") ?? "", {
    title: "read-rules",
    prompt: "rules",
  });
  await expect(subagents.locator(".subagent-bar")).toContainText("read-rules");
  await expect(paneWith(page, "Chat").locator(".subagent-bar")).toHaveCount(2);
  await command(page, daemon, "session.lifecycle.set", {
    sessionId: nested,
    lifecycle: "archived",
  });
  await expect(subagents.locator(".subagent-bar")).toHaveCount(0);
  expect((await box(header)).height).toBe(36);
  await expect(subagents.locator(".fold")).toContainText("Watching the build");

  await header.getByRole("button", { name: "Subagents" }).click();
  const row = subagents.locator(".session-row").filter({ hasText: "audit-firewall" });
  expect((await box(row)).height).toBe(48);
  await subagents.getByRole("button", { name: "Completed" }).click();
  await expect(subagents.locator(".session-row")).toHaveCount(2);
  await subagents.getByRole("button", { name: "docs-table", exact: true }).click();
  await expect(header).toContainText("docs-table");
  await header.getByRole("button", { name: "Open in a tab" }).click();
  await expect(subagents.getByRole("heading", { name: "docs-table" })).toBeVisible();
  await expect(subagents.locator(".answer")).toContainText("coalesces events");
  await expect(subagents.getByRole("button", { name: "Close docs-table" })).toBeVisible();

  await subagents.getByRole("button", { name: /^Subagents/ }).click();
  await row.locator(".row-open").click({ modifiers: ["Meta"] });
  await expect(subagents.getByRole("heading", { name: "audit-firewall" })).toBeVisible();
  await subagents.getByRole("button", { name: /^Subagents/ }).click();
  await command(page, daemon, "session.cancel", { sessionId: children.get("audit-firewall") });
  await expect(page.getByText("No active subagents")).toBeVisible();

  await choose(page, "Chat", "New tab", "New side chat");
  await expect(page.getByRole("heading", { name: "Side chats · 1" })).toBeVisible();
  const side = paneWith(page, "Side chats");
  await side.getByRole("textbox", { name: "Message" }).fill("aside");
  await side.getByRole("textbox", { name: "Message" }).press("Enter");
  await expect(side.locator(".subagent-title")).toHaveText("aside");
});

test("renders a registered document beside the conversation", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const sessionId = await openSession(page, daemon, "document");
  await command(page, daemon, "artifact.register", {
    sessionId,
    kind: "markdown",
    title: "resize.md",
    content: "# Resize\n\nFirst and *last* only.",
  });
  await page.getByRole("button", { name: "resize.md" }).click();
  const document = page.getByRole("article", { name: "resize.md" });
  await expect(document.getByRole("heading", { name: "Resize" })).toBeVisible();
  await expect(document).toContainText("First and last only.");
  await command(page, daemon, "artifact.register", {
    sessionId,
    kind: "markdown",
    title: "resize.md",
    content: "# Resize\n\nEvery size, coalesced.",
  });
  await expect(document).toContainText("Every size, coalesced.");
  await expect(page.locator('.band-tab[data-tab^="markdown:"]')).toHaveCount(1);
  await expect(page.locator(".file-card")).toHaveCount(1);
  await page.reload();
  await expect(document).toContainText("Every size, coalesced.");
});

test.describe("settings", () => {
  test.use({
    targets: {
      "claude-fixture": { hosts: ["local"] },
      "custom-agent": {},
      "ssh-agent": { hosts: ["build-server"] },
    },
  });

  test("configures each host on its own page", async ({ isolatedDaemon: daemon, page }) => {
    const problems = await observeProblems(page);
    await page.goto(daemon.url);
    await expect(page.locator(".host-chip")).toHaveCount(0);
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    const rail = page.getByRole("navigation", { name: "Settings categories" });
    const open = (name: string) => rail.getByRole("button", { name }).click();
    const section = (name: string) => page.getByRole("region", { name });
    const configuration = page.getByRole("button", { name: "Agent configuration" });
    const provider = (name: string) => page.getByRole("group", { name, exact: true });
    const configured = (name: string) =>
      provider(name).getByRole("button", { name: "Agent configuration" });
    const permission = (name: string) => provider(name).getByRole("button", { name: "Permission" });
    expect((await box(rail)).width).toBe(212);
    await expect(rail).toHaveCSS("border-right", "1px solid rgb(70, 70, 70)");
    await expect(rail.getByRole("group", { name: "Workspace" }).getByRole("button")).toHaveText([
      "General",
      "Shortcuts",
    ]);
    await expect(rail.locator(".settings-category").last()).toHaveText("LocalDefault");
    await expect(page.locator(".settings-label")).toHaveText([
      "Enter while running",
      "Default host",
    ]);
    await page.getByRole("button", { name: "Enter while running" }).click();
    await page.getByRole("menuitemradio", { name: "Queue follow-up" }).click();
    await page.getByRole("button", { name: "Pair mobile" }).click();
    await expect(page.getByRole("dialog", { name: "Pair mobile" })).toContainText("Not configured");
    await page.keyboard.press("Escape");
    await capture(page, "settings-general.png");

    await open("Shortcuts");
    await expect(page.locator(".settings-row")).toHaveText([
      "New terminal⌘J",
      "Find⌘F",
      "Toggle sidebar⌘B",
      "Settings⌘,",
      "Close tab⌘W",
      "Alternate send⌘↵",
    ]);

    await open("Local");
    await expect(page.locator(".settings-title")).toHaveText([
      "Local — Connection",
      "Defaults on Local",
      "Workspace & Git on Local",
      "Providers on Local",
    ]);
    const items = page.locator(".settings-item");
    await expect(items).toHaveCount(7);
    await expect(items.locator(".settings-badge")).toHaveCount(0);
    for (const item of await items.all()) {
      expect((await box(item)).height).toBe(40);
      await expect(item).toHaveCSS("border-radius", "0px");
      await expect(item).toHaveCSS("border-top-width", "0px");
      await expect(item).toHaveCSS("border-bottom", "1px solid rgb(70, 70, 70)");
    }
    await expect(section("Local — Connection")).toContainText("This Mac");
    const names = page.locator(".settings-provider-name");
    await expect(names).toHaveText(["claude-fixture", "custom-agent"]);
    await expect(section("Defaults on Local").locator(".settings-label")).toHaveText([
      "Default provider",
    ]);

    const discovery = page.getByRole("textbox", { name: "Repository discovery" });
    await expect(discovery).toHaveValue(/^printf "%s\\+n" /);
    await discovery.fill("printf '%s\\n' /workspace/local-only");
    await discovery.press("Enter");
    await expect(discovery).toHaveValue(/local-only$/);
    const worktree = page.getByRole("textbox", { name: "Worktree command" });
    await worktree.fill("example list");
    await worktree.press("Enter");
    await expect(page.getByRole("status")).toContainText("{branch}");
    await expect(worktree).toHaveValue(/\{branch\} \{path\}$/);
    const scratch = page.getByRole("textbox", { name: "Scratch directory" });
    await expect(scratch).toHaveValue(/\/data\/scratch$/);
    const original = await scratch.inputValue();
    await scratch.fill(`${original}-moved`);
    await scratch.press("Enter");
    await expect(scratch).toHaveValue(`${original}-moved`);
    await scratch.fill("");
    await scratch.press("Enter");
    await expect(scratch).toHaveValue(original);

    await configured("claude-fixture").click();
    const popover = page.getByRole("dialog", { name: "Agent configuration" });
    await expect(popover.getByRole("radiogroup")).toHaveCount(2);
    await expect(popover.getByRole("radiogroup", { name: "Provider" })).toHaveCount(0);
    await expect(popover.getByText("Permission")).toHaveCount(0);
    await popover.getByRole("radio", { name: "Orchestrator (Carbon)" }).click();
    await popover.getByRole("radio", { name: "Persistent" }).click();
    await page.keyboard.press("Escape");
    await expect(configured("claude-fixture")).toHaveText("Orchestrator (Carbon)Persistent");
    await configured("custom-agent").click();
    await page.getByRole("radio", { name: "Deep 2" }).click();
    await page.keyboard.press("Escape");
    await permission("custom-agent").click();
    await page.getByRole("menuitemradio", { name: "Auto-accept edits" }).click();
    await expect(permission("custom-agent")).toHaveText("Auto-accept edits");
    await expect(configured("custom-agent")).toHaveText("Deep 2Medium");
    await expect(configured("claude-fixture")).toHaveText("Orchestrator (Carbon)Persistent");
    await expect(permission("claude-fixture")).toHaveText("Ask first");
    await page.getByRole("button", { name: "Default provider" }).click();
    await page.getByRole("menuitemradio", { name: "custom-agent" }).click();
    await expect(page.getByRole("button", { name: "Default provider" })).toHaveText("custom-agent");
    await capture(page, "settings-local.png");

    await rail.getByRole("button", { name: "Add host" }).click();
    const form = page.getByRole("dialog", { name: "Add host" });
    await form.getByRole("textbox", { name: "Name" }).fill("Build server");
    await form.getByRole("textbox", { name: "SSH address" }).fill("-oProxyCommand=true");
    await form.getByRole("button", { name: "Add host" }).click();
    await expect(form.getByRole("alert")).toContainText("a host needs an SSH destination");
    await expect(form.getByRole("alert")).toHaveCSS("color", "rgb(232, 144, 137)");
    await capture(page, "settings-add-host.png");
    await form.getByRole("textbox", { name: "SSH address" }).fill("builder@host.invalid");
    await form.getByRole("button", { name: "Add host" }).click();
    await expect(form).toHaveCount(0);
    await expect(rail.getByRole("button", { name: "Build server" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await expect(page.getByRole("textbox", { name: "SSH address" })).toHaveValue(
      "builder@host.invalid",
    );
    await expect(scratch).toHaveValue(".chaldea/scratch");
    await expect(discovery).not.toHaveValue(/local-only/);
    await expect(names).toHaveText(["custom-agent", "ssh-agent"]);
    const failure = provider("ssh-agent").getByRole("alert");
    await expect(failure).not.toBeEmpty({ timeout: 20_000 });
    const probed = page.waitForRequest((request) =>
      Boolean(request.postData()?.includes("target.probe")),
    );
    await provider("ssh-agent").getByRole("button", { name: "Retry ssh-agent" }).click();
    expect((await probed).postDataJSON().payload).toEqual({
      host: "build-server",
      target: "ssh-agent",
    });
    await expect(failure).not.toBeEmpty({ timeout: 20_000 });
    await page.getByRole("button", { name: "Default provider" }).click();
    await page.getByRole("menuitemradio", { name: "ssh-agent" }).click();
    await expect(page.getByRole("button", { name: "Default provider" })).toHaveText("ssh-agent");
    await capture(page, "settings-remote.png");

    const search = page.getByRole("searchbox", { name: "Search settings" });
    await search.fill("shortcut nothing");
    await expect(page.getByText("No matching settings")).toBeVisible();
    await search.fill("worktree");
    await expect(page.locator(".settings-title")).toHaveText([
      "Workspace & Git on Local",
      "Workspace & Git on Build server",
    ]);
    await search.press("Escape");

    await page.locator(".new-session").click();
    const chip = page.getByRole("button", { name: "Host" });
    await expect(chip).toHaveText("Local");
    expect((await box(chip)).height).toBe(24);
    await expect(configuration).toHaveText("Deep 2Medium");
    await configuration.click();
    const chosen = page.getByRole("button", { name: "Permission" });
    await expect(chosen).toHaveText("Auto-accept edits");
    await page.getByRole("radio", { name: "claude-fixture" }).click();
    await expect(configuration).toHaveText("Orchestrator (Carbon)Persistent");
    await expect(chosen).toHaveText("Ask first");
    await page.getByRole("radio", { name: "custom-agent" }).click();
    await expect(configuration).toHaveText("Deep 2Medium");
    await expect(chosen).toHaveText("Auto-accept edits");
    await page.keyboard.press("Escape");
    await chip.click();
    await expect(page.getByRole("menuitemradio")).toHaveText(["Local", "Build server"]);
    await capture(page, "new-session-hosts.png");
    await page.getByRole("menuitemradio", { name: "Build server" }).click();
    await expect(configuration).toHaveText("ssh-agent");
    await configuration.click();
    await expect(page.getByRole("radiogroup", { name: "Provider" }).getByRole("radio")).toHaveText([
      "custom-agent",
      "ssh-agent",
    ]);
    await page.keyboard.press("Escape");
    await chip.click();
    await page.getByRole("menuitemradio", { name: "Local" }).click();
    await expect(configuration).toHaveText("Deep 2Medium");

    await page.keyboard.press("Meta+,");
    await open("Build server");
    await page.getByRole("button", { name: "Remove host" }).click();
    await expect(rail.getByRole("button", { name: "Build server" })).toHaveCount(0);
    await expect(rail.getByRole("button", { name: "General" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await page.getByRole("button", { name: "Close Settings" }).click();
    await expect(chip).toHaveCount(0);
    await expect(prompt(page)).toBeVisible();
    expect(problems.filter((problem) => !/status of [45]00/.test(problem))).toEqual([]);
  });
});

test("keeps terminal columns aligned and opens links", async ({ isolatedDaemon: daemon, page }) => {
  const problems = await observeProblems(page);
  await page.addInitScript(() => {
    Reflect.set(window, "open", (...opened: unknown[]) => {
      const { dataset } = document.documentElement;
      dataset.opened = `${dataset.opened ?? ""}${opened.join(" ")}\n`;
    });
  });
  await openSession(page, daemon, "terminal work");
  await openTerminal(page);
  const rows = [
    "0123456789|",
    "╭────────╮|",
    "\uf015 \ue0b0 \uf07b \u{f024b}   |",
    "日本語表示|",
    "\\033[31m│\\033[0m \uf015日é─  ▌|",
  ].map(octal);
  const symbols = page.waitForResponse((response) => response.url().includes("SymbolsNerdFont"));
  await run(page, `clear; printf '${rows.join("\\n")}\\n'`);
  expect((await symbols).status()).toBe(200);
  await expect(page.locator(".terminal-row").filter({ hasText: /^╭─+╮\|$/ })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const measured = await page.evaluate(() => {
    const right = [...document.querySelectorAll(".terminal-row")]
      .filter((row) => row.textContent.endsWith("|") && !row.textContent.includes("printf"))
      .map((row) => {
        const last = row.lastElementChild!.lastChild as Text;
        const range = document.createRange();
        range.setStart(last, last.length - 1);
        range.setEnd(last, last.length);
        return range.getBoundingClientRect().x;
      });
    return { right, loaded: document.fonts.check('13px "Symbols Nerd Font Mono"', "\uf015") };
  });
  expect(measured.loaded).toBe(true);
  expect(measured.right).toHaveLength(5);
  for (const right of measured.right) {
    expect(Math.abs(right - measured.right[0]!)).toBeLessThan(1);
  }
  await capture(page, "terminal-columns.png");

  await run(
    page,
    "clear; printf 'see https://example.com/plain.\\n\\033]8;;https://example.com/hidden\\033\\\\label\\033]8;;\\033\\\\ \\033]8;;file:///etc/hosts\\033\\\\local\\033]8;;\\033\\\\\\n'",
  );
  const link = (href: string) => page.locator(`.terminal-run[data-link="${href}"]`).last();
  const plain = link("https://example.com/plain");
  const hidden = link("https://example.com/hidden");
  await expect(plain).toHaveText("https://example.com/plain");
  await expect(hidden).toHaveText("label");
  await expect(page.locator('.terminal-run[data-link^="file:"]')).toHaveCount(0);
  await plain.hover();
  await expect(plain).toHaveCSS("text-decoration-line", "underline");
  await expect(plain).toHaveCSS("cursor", "pointer");
  await plain.click();
  await expect(page.locator("html")).not.toHaveAttribute("data-opened", /./);
  await plain.click({ modifiers: ["Meta"] });
  await hidden.click({ modifiers: ["Control"] });
  await hidden.click({ modifiers: ["Meta"] });
  await expect(page.locator("html")).toHaveAttribute(
    "data-opened",
    ["plain", "hidden", "hidden"]
      .map((path) => `https://example.com/${path} _blank noopener,noreferrer\n`)
      .join(""),
  );
  expect(problems).toEqual([]);
});

test("covers the workspace with one settings page", async ({ isolatedDaemon: daemon, page }) => {
  const sessionId = await openSession(page, daemon, "hello");
  await expect(page.locator(".answer")).toContainText("echo: hello");
  await command(page, daemon, "preferences.save", {
    key: `workbench:${sessionId}`,
    value: {
      panes: {
        "1": { tabs: [{ kind: "chat", sessionId }], activeTab: `chat:${sessionId}` },
        "2": { tabs: [{ kind: "settings" }], activeTab: "settings" },
      },
      splits: { id: "3", axis: "row", ratio: 0.5, first: "1", second: "2" },
      focusedPaneId: "2",
      maximizedPaneId: null,
      closedTabs: [{ kind: "settings" }],
    },
  });
  await page.reload();
  await expect(page.locator(".band-tab")).toHaveText(["Chat"]);
  await expect(pane(page)).toHaveCount(1);

  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const open = async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(settings.getByRole("heading", { name: "Settings" })).toBeVisible();
    await expect(pane(page)).toHaveCount(0);
  };
  await open();
  await page.keyboard.press("Meta+,");
  await expect(page.locator('.band-tab[data-tab="settings"]')).toHaveCount(1);
  await settings.getByRole("button", { name: "Close Settings" }).click();
  await expect(settings).toHaveCount(0);
  await expect(prompt(page)).toBeFocused();

  await open();
  const from = await box(page.locator(".sidebar .session-row"));
  const over = await box(settings);
  await page.mouse.move(from.x + 40, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(over.x + over.width / 2, over.y + over.height / 2, { steps: 4 });
  await page.mouse.move(over.x + 20, over.y + over.height / 2, { steps: 4 });
  await expect(page.locator(".drag-pill")).toBeVisible();
  await expect(page.locator(".drop-preview")).toHaveCount(0);
  await page.mouse.up();
  await expect(page.locator(".drag-pill")).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(page.locator(".slot")).toHaveCount(1);

  await page.locator(".sidebar .row-open").click();
  await expect(settings).toHaveCount(0);
  await expect(page.locator(".answer")).toContainText("echo: hello");
  await open();
  await page.getByRole("button", { name: "New session" }).click();
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
  await expect(prompt(page)).toBeFocused();
});

test("captures the split workbench", async ({ isolatedDaemon: daemon, page }) => {
  const sessionId = await openSession(page, daemon, "tour");
  await expect(page.locator(".answer")).toContainText("coalesces events");
  for (const [title, text] of [
    ["audit-firewall", "tour"],
    ["bench-latency", "wait"],
  ] as const) {
    await spawn(page, daemon, sessionId, { title, prompt: text });
  }
  await command(page, daemon, "artifact.register", {
    sessionId,
    kind: "widget",
    title: "Latency Widget",
    content: widget,
  });
  await page.getByRole("button", { name: "Latency Widget" }).click();
  await page.locator(".subagent-bar").filter({ hasText: "audit-firewall" }).click();
  await expect(paneWith(page, "Subagents").locator(".answer")).toContainText("coalesces");
  await choose(page, "Chat", "Pane layout", "Split down");
  await page.keyboard.press("Meta+j");
  await expect(terminalInput(page)).toBeFocused();
  await run(
    page,
    "clear; printf '\\033[33m M web/src/App.tsx\\033[0m\\nunchanged \\033[32mNo drift.\\033[0m\\n日本語 \\033[7minverse\\033[0m \\033[1;4;34mbold\\033[0m\\n'",
  );
  await expect(terminal(page)).toContainText("No drift.");
  await capture(page, "split.png");
  await page.keyboard.press("Meta+b");
  await expect(page.locator(".sidebar")).toBeHidden();
  await capture(page, "split-collapsed.png");
  await page.getByRole("button", { name: "New tab" }).first().click();
  await expect(page.getByRole("menuitem", { name: "New terminal" })).toBeVisible();
  await capture(page, "split-menu.png");
});
