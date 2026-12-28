import { expect, type Locator, type Page } from "@playwright/test";

import { test, type Daemon } from "./daemon";
import { box, capture, command, composer, openSession, paneWith, prompt, spawn } from "./page";
import { observeProblems } from "./problems";

const chips = (page: Page) => composer(page).locator(".quote-chip");
const citation = (page: Page) => page.getByRole("dialog", { name: "Citation" });
const comment = (page: Page) => citation(page).getByRole("textbox", { name: "Comment" });
const send = (page: Page) => composer(page).getByRole("button", { name: "Send" });
const stop = (page: Page) => composer(page).getByRole("button", { name: "Stop" });
const rows = (page: Page) => page.locator(".queue-row");
const texts = (page: Page) => page.locator(".queue-text");
const configuration = (page: Page) => page.getByRole("button", { name: "Agent configuration" });

async function selectText(page: Page, container: Locator, text: string, frame?: Locator) {
  const { x, y, width, height } = await container.evaluate((element, wanted) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const start = node.data.indexOf(wanted);
      if (start >= 0) {
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + wanted.length);
        return range.getBoundingClientRect().toJSON() as DOMRect;
      }
    }
    throw new Error("text is not rendered");
  }, text);
  const origin = frame ? await box(frame) : { x: 0, y: 0 };
  const line = origin.y + y + height / 2;
  await page.mouse.move(origin.x + x + 0.5, line);
  await page.mouse.down();
  await page.mouse.move(origin.x + x + width / 2, line, { steps: 3 });
  await page.mouse.move(origin.x + x + width - 0.5, line, { steps: 3 });
  await page.mouse.up();
}

const cite = (page: Page) => page.getByRole("button", { name: "Cite", exact: true }).click();

async function citeWithoutComment(page: Page): Promise<void> {
  await cite(page);
  await expect(comment(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(citation(page)).toHaveCount(0);
}

const highlights = (target: Locator) =>
  target.evaluate((element) => {
    const view = (element.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
    const ranges = [...(view.CSS.highlights.get("cite") ?? [])];
    return {
      collapsed: ranges.filter((range) => range.collapsed).length,
      texts: ranges.map(String),
    };
  });

async function composeThenEnter(input: Locator, text: string): Promise<void> {
  await input.evaluate((element: HTMLTextAreaElement, data) => {
    const key = (init: KeyboardEventInit) =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
      );
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    element.setRangeText(data, element.selectionStart, element.selectionEnd, "end");
    element.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    key({ isComposing: true });
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data }));
    key({});
  }, text);
}

const widget = `<!doctype html>
<link rel="stylesheet" href="../pi.css">
<body style="margin:0;padding:24px;background:#1b1b1b;color:#f6f6f6;font:14px sans-serif">
<h1 style="font-size:18px">Resize latency</h1>
<p id="lead">p99 latency drops from 42 ms to 9 ms after coalescing.</p>
<ul><li>First resize is sent at once</li><li>Trailing size wins</li></ul>`;

const subagent = (page: Page, daemon: Daemon, parentId: string, title: string, text: string) =>
  spawn(page, daemon, parentId, {
    title,
    prompt: text,
    target: title.startsWith("claude") ? "claude-fixture" : "custom-agent",
  });

test("cites chat text and widget text without losing either", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const problems = await observeProblems(page);
  const sessionId = await openSession(page, daemon, "tour");
  const answer = page.locator(".answer");
  await expect(answer).toContainText("First size is sent at once.");
  await command(page, daemon, "artifact.register", {
    sessionId,
    kind: "widget",
    title: "Latency Widget",
    content: widget,
  });
  await page.getByRole("button", { name: "Latency Widget" }).click();
  const frame = page.locator('iframe[title="Latency Widget"]');
  const body = page.frameLocator('iframe[title="Latency Widget"]').locator("body");
  await expect(body).toContainText("Trailing size wins");

  await selectText(page, answer, "resize path");
  await page.evaluate(() => {
    document.addEventListener("copy", () => {
      document.documentElement.dataset.copied = String(document.getSelection());
    });
  });
  await expect(async () => {
    await page.keyboard.press("ControlOrMeta+c");
    await expect(page.locator("html")).toHaveAttribute("data-copied", "resize path", {
      timeout: 500,
    });
  }).toPass();
  await expect(chips(page)).toHaveCount(0);
  await cite(page);
  await expect(comment(page)).toBeFocused();
  await expect(citation(page)).toHaveCSS("background-color", "rgb(46, 46, 46)");
  await expect(citation(page).locator(".quote-summary")).toHaveText("Chat · resize path");
  await composeThenEnter(comment(page), "確認");
  await expect(citation(page)).toBeVisible();
  await expect(comment(page)).toHaveValue("確認");
  await expect(chips(page)).toHaveText(["resize path"]);
  await page.waitForTimeout(50);
  await page.keyboard.press("Enter");
  await expect(citation(page)).toHaveCount(0);
  await expect(chips(page)).toHaveText(["確認"]);
  await expect(prompt(page)).toBeFocused();

  await selectText(page, body, "from 42 ms to 9 ms", frame);
  await cite(page);
  await expect(citation(page).locator(".quote-summary")).toHaveText(
    "Latency Widget · from 42 ms to 9 ms",
  );
  await comment(page).pressSequentially("Which percentile window?");
  await expect(chips(page)).toHaveText(["確認", "from 42 ms to 9 ms"]);
  const popover = await box(citation(page));
  const lead = await box(body.locator("#lead"));
  expect(popover.y).toBeGreaterThan(lead.y);
  expect(popover.y).toBeLessThan(lead.y + 40);
  expect(popover.x).toBeGreaterThan(lead.x);
  expect(popover.x + popover.width).toBeLessThanOrEqual(1440);
  await capture(page, "cite-popover.png");
  await page.keyboard.press("Enter");
  await expect(citation(page)).toHaveCount(0);
  await expect(chips(page)).toHaveText(["確認", "Which percentile window?"]);
  for (const chip of await chips(page).all()) {
    expect((await box(chip)).height).toBe(24);
    await expect(chip).toHaveCSS("background-color", "rgb(30, 49, 59)");
    await expect(chip).toHaveCSS("color", "rgb(173, 204, 221)");
    await expect(chip).toHaveCSS("border-radius", "3px");
  }

  expect(await highlights(answer)).toEqual({ collapsed: 0, texts: ["resize path"] });
  expect(await highlights(body)).toEqual({ collapsed: 0, texts: ["from 42 ms to 9 ms"] });
  expect(
    await body.evaluate((element) => {
      const style = getComputedStyle(element, "::highlight(cite)");
      return [style.backgroundColor, style.color];
    }),
  ).toEqual(["rgb(30, 49, 59)", "rgb(173, 204, 221)"]);

  await chips(page).first().click();
  await expect(comment(page)).toHaveValue("確認");
  await expect(chips(page).first()).toHaveText("resize path");
  for (const [text, leave] of [
    ["Outside", () => page.locator(".band-rest").first().click()],
    ["Escaped", () => page.keyboard.press("Escape")],
    ["In the widget", () => body.locator("#lead").click()],
  ] as const) {
    await comment(page).fill(text);
    await expect(chips(page).first()).toHaveText("resize path");
    await leave();
    await expect(citation(page)).toHaveCount(0);
    await expect(chips(page)).toHaveText([text, "Which percentile window?"]);
    await chips(page).first().click();
    await expect(comment(page)).toHaveValue(text);
  }
  await page.evaluate(() => {
    const { set } = HighlightRegistry.prototype;
    HighlightRegistry.prototype.set = function count(...entry) {
      const { dataset } = document.documentElement;
      dataset.painted = String(Number(dataset.painted ?? 0) + 1);
      return set.apply(this, entry);
    };
  });
  await comment(page).fill("Keep this wording");
  await citation(page).getByRole("button", { name: "Save citation" }).click();
  await expect(citation(page)).toHaveCount(0);
  await expect(chips(page)).toHaveText(["Keep this wording", "Which percentile window?"]);

  await answer.evaluate((element) => {
    const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode() as Text;
    const token = document.createElement("span");
    node.replaceWith(token);
    token.append(node.data);
  });
  await expect.poll(() => highlights(answer)).toEqual({ collapsed: 0, texts: ["resize path"] });

  await prompt(page).press("End");
  const painted = () => page.locator("html").getAttribute("data-painted");
  const before = await painted();
  await prompt(page).pressSequentially(" Compare both.");
  expect(await painted()).toBe(before);
  await expect(chips(page)).toHaveCount(2);
  const saved = page.waitForResponse(
    (response) => response.request().postData()?.includes("Compare both.") ?? false,
  );
  await saved;
  await page.reload();
  await expect(chips(page)).toHaveText(["Keep this wording", "Which percentile window?"]);
  await expect.poll(() => highlights(body)).toMatchObject({ texts: ["from 42 ms to 9 ms"] });
  await prompt(page).focus();
  await prompt(page).press("Enter");
  await expect(chips(page)).toHaveCount(0);

  const bubble = page.locator(".user-bubble").last();
  const quotes = bubble.locator(".message-quote");
  await expect(quotes.locator(".quote-summary")).toHaveText([
    "Chat · resize path",
    "Latency Widget · from 42 ms to 9 ms",
  ]);
  await expect(quotes.locator(".message-quote-comment")).toHaveText([
    "Keep this wording",
    "Which percentile window?",
  ]);
  await expect(bubble.locator(".user-text")).toHaveText("Compare both.");
  for (const quote of await quotes.all()) {
    await expect(quote).toHaveCSS("background-color", "rgb(22, 22, 22)");
    await expect(quote).toHaveCSS("border-width", "0px");
    await expect(quote).toHaveCSS("border-radius", "3px");
    await expect(quote).toHaveCSS("padding", "6px 8px");
  }
  await expect(page.locator(".answer").last()).toContainText("Comment on quote 2");
  expect(await highlights(body)).toEqual({ collapsed: 0, texts: [] });

  await page.getByRole("button", { name: "Close Latency Widget" }).click();
  await expect(frame).toHaveCount(0);
  await quotes.last().click();
  await expect(body).toContainText("Trailing size wins");
  await expect.poll(() => highlights(body)).toMatchObject({ texts: ["from 42 ms to 9 ms"] });
  await expect.poll(() => highlights(body)).toEqual({ collapsed: 0, texts: [] });

  await selectText(page, answer.first(), "coalesces events");
  await cite(page);
  await comment(page).fill("Name the function here");
  await page.keyboard.press("Enter");
  await selectText(page, body, "Trailing size wins", frame);
  await cite(page);
  await comment(page).fill("Show this on the chart");
  await expect(chips(page)).toHaveText(["Name the function here", "Trailing size wins"]);
  await capture(page, "cite-widget.png");
  await citation(page).getByRole("button", { name: "Remove citation" }).click();
  await expect(chips(page)).toHaveText(["Name the function here"]);
  expect(problems).toEqual([]);
});

test("cites into the middle of a sentence", async ({ isolatedDaemon: daemon, page }) => {
  await openSession(page, daemon, "tour");
  const answer = page.locator(".answer").first();
  await expect(answer).toContainText("First size is sent at once.");
  await prompt(page).pressSequentially("Replace with");
  for (let step = 0; step < " with".length; step++) {
    await page.keyboard.press("ArrowLeft");
  }
  await selectText(page, answer, "resize path");
  await citeWithoutComment(page);
  await expect(prompt(page)).toBeFocused();
  await expect(prompt(page)).toHaveText(/^Replace\W+resize path\W+with$/);

  await page.keyboard.press("ArrowLeft");
  await selectText(page, answer, "coalesces");
  await citeWithoutComment(page);
  await expect(chips(page)).toHaveCount(2);
  await expect(prompt(page)).toHaveText(/^Replace\W+resize path\W+coalesces\W+with$/);
  await chips(page).filter({ hasText: "coalesces" }).click();
  await citation(page).getByRole("button", { name: "Remove citation" }).click();
  await expect(chips(page)).toHaveText(["resize path"]);

  await prompt(page).press("End");
  await selectText(page, answer, "First size");
  await citeWithoutComment(page);
  await expect(chips(page)).toHaveText(["resize path", "First size"]);
  await prompt(page).press("Enter");
  const bubble = page.locator(".user-bubble").last();
  await expect(bubble.locator(".user-text, .message-quote")).toHaveText([
    "Replace",
    "Chat · resize path",
    "with",
    "Chat · First size",
  ]);
  await expect(bubble).not.toContainText("[Quote");
  await expect(page.locator(".answer").last()).toContainText("Replace [Quote 1] with [Quote 2]");
});

test("cites at the caret even before its move is announced", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "tour");
  const answer = page.locator(".answer").first();
  await expect(answer).toContainText("First size is sent at once.");
  await prompt(page).pressSequentially("Replace with");
  await page.keyboard.press("Home");
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => setTimeout(resolve));
      }),
  );
  await page.evaluate(() =>
    window.addEventListener(
      "selectionchange",
      (event) => {
        if (event.isTrusted && document.activeElement?.closest(".composer")) {
          event.stopImmediatePropagation();
        }
      },
      { capture: true },
    ),
  );
  await page.keyboard.press("End");
  await selectText(page, answer, "resize path");
  await citeWithoutComment(page);
  await expect(prompt(page)).toHaveText(/^Replace with\W+resize path\W*$/);
});

test("cites after a selection and pastes text beside a file", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "tour");
  const answer = page.locator(".answer").first();
  await expect(answer).toContainText("First size is sent at once.");
  await prompt(page).pressSequentially("keep this text");
  for (let step = 0; step < " text".length; step++) {
    await page.keyboard.press("ArrowLeft");
  }
  for (let step = 0; step < "this".length; step++) {
    await page.keyboard.press("Shift+ArrowLeft");
  }
  await selectText(page, answer, "resize path");
  await cite(page);
  await expect(comment(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(prompt(page)).toHaveText(/^keep this\W+resize path\W+text$/);

  await prompt(page).fill("");
  const pasted = "  a\tb,(c)  d ";
  await prompt(page).evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(["x"], "shot.png", { type: "image/png" }));
    clipboardData.setData("text/plain", text);
    element.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
    );
  }, pasted);
  await expect.poll(() => prompt(page).evaluate((element) => element.textContent)).toBe(pasted);
});

test("keeps unsaved typing when a queue returns", async ({ isolatedDaemon: daemon, page }) => {
  const sessionId = await openSession(page, daemon, "wait");
  await expect(stop(page)).toBeVisible();
  const quote = { sourceId: "x", kind: "message", title: "Chat", startOffset: 0, endOffset: 5 };
  await command(page, daemon, "session.queue.add", {
    sessionId,
    parts: [
      { text: "Explain " },
      { quote: { ...quote, excerpt: "alpha", comment: "" } },
      { text: " first" },
    ],
  });
  await expect(texts(page)).toHaveText(["Explain “alpha” first"]);
  await rows(page).getByRole("button", { name: "Edit queued message" }).click();
  const editors = page.getByRole("textbox", { name: "Queued message" });
  await expect(editors).toHaveCount(2);
  await editors.last().click();
  await editors.last().fill(" thoroughly");
  await editors.last().press("Enter");
  await expect(texts(page)).toHaveText(["Explain “alpha” thoroughly"]);
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type === "draft.save") {
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    await route.continue();
  });
  await prompt(page).pressSequentially("still typing");
  await command(page, daemon, "session.cancel", { sessionId });
  const restored = /^Explain\W+alpha\W+thoroughly\s*still typing$/;
  await expect(prompt(page)).toHaveText(restored);
  await page.waitForTimeout(2500);
  await page.reload();
  await expect(prompt(page)).toHaveText(restored);
  await expect(chips(page)).toHaveText(["alpha"]);
});

test("steers, queues, reorders and restores follow-ups", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const problems = await observeProblems(page);
  await openSession(page, daemon, "wait");
  await expect(stop(page)).toBeVisible();
  await expect(send(page)).toHaveCount(0);

  const enqueue = async (text: string) => {
    await prompt(page).fill(text);
    await expect(stop(page)).toHaveCount(0);
    await send(page).click({ button: "right" });
    const menu = page.getByRole("menu", { name: "Send while running" });
    await expect(menu.getByRole("menuitem")).toHaveText(["Steer", "Queue"]);
    await menu.getByRole("menuitem", { name: "Queue" }).click();
    await expect(texts(page).filter({ hasText: text })).toBeVisible();
    await expect(stop(page)).toBeVisible();
  };
  await enqueue("first follow-up");
  await prompt(page).fill("second follow-up");
  await prompt(page).press("ControlOrMeta+Enter");
  await expect(texts(page)).toHaveText(["first follow-up", "second follow-up"]);
  await expect(prompt(page)).toHaveText("");
  await prompt(page).fill("third follow-up");
  const button = await box(send(page));
  await page.mouse.move(button.x + 14, button.y + 14);
  await page.mouse.down();
  await expect(page.getByRole("menuitem", { name: "Queue" })).toBeVisible();
  await page.mouse.up();
  await page.getByRole("menuitem", { name: "Queue" }).click();
  await expect(texts(page)).toHaveText(["first follow-up", "second follow-up", "third follow-up"]);
  for (const row of await rows(page).all()) {
    expect((await box(row)).height).toBe(32);
  }
  const stack = await box(page.locator(".queue"));
  const surface = await box(composer(page));
  expect(stack).toMatchObject({ x: surface.x, width: surface.width });
  expect(stack.y + stack.height).toBe(surface.y);

  let unanswered = 2;
  const reordered = page.waitForResponse((response) => {
    if (response.request().postData()?.includes("session.queue.reorder")) {
      unanswered -= 1;
    }
    return unanswered === 0;
  });
  const grip = await box(rows(page).nth(1).locator(".queue-grip"));
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 8, grip.y - 24, { steps: 4 });
  await expect(rows(page).first()).toHaveAttribute("data-drop", "before");
  await page.mouse.up();
  await expect(texts(page)).toHaveText(["second follow-up", "first follow-up", "third follow-up"]);
  const last = page.getByRole("button", { name: "Reorder queued message 3" });
  await last.press("ArrowUp");
  await expect(texts(page)).toHaveText(["second follow-up", "third follow-up", "first follow-up"]);
  await expect(page.getByRole("button", { name: "Reorder queued message 2" })).toBeFocused();
  await reordered;
  await page.reload();
  await expect(texts(page)).toHaveText(["second follow-up", "third follow-up", "first follow-up"]);

  await rows(page).nth(1).getByRole("button", { name: "Remove queued message" }).click();
  await rows(page).first().getByRole("button", { name: "Edit queued message" }).click();
  const editor = page.getByRole("textbox", { name: "Queued message" });
  await editor.fill("wait");
  await editor.press("Enter");
  await expect(texts(page)).toHaveText(["wait", "first follow-up"]);

  await rows(page).first().getByRole("button", { name: "Steer" }).click();
  await expect(page.locator(".user-bubble")).toHaveText(["wait", "wait"]);
  await expect(texts(page)).toHaveText(["first follow-up"]);
  await expect(stop(page)).toBeVisible();

  await prompt(page).fill("typed then queued");
  await send(page).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Queue" }).click();
  await stop(page).click();
  await expect(rows(page)).toHaveCount(0);
  await expect(prompt(page)).toHaveText(/first follow-up\s*typed then queued/);
  await expect(send(page)).toBeVisible();
  await page.waitForTimeout(500);
  await page.reload();
  await expect(prompt(page)).toHaveText(/first follow-up\s*typed then queued/);
  await expect(page.locator(".user-bubble")).toHaveCount(2);

  await prompt(page).fill("wait");
  await prompt(page).press("Enter");
  await expect(stop(page)).toBeVisible();
  await prompt(page).fill("steered by default");
  await prompt(page).press("Enter");
  await expect(page.getByRole("log")).toContainText("echo: steered by default");
  expect(problems).toEqual([]);
});

test("restores queued quotes into the composer", async ({ isolatedDaemon: daemon, page }) => {
  const sessionId = await openSession(page, daemon, "wait");
  await expect(stop(page)).toBeVisible();
  await command(page, daemon, "preferences.save", { key: "enterWhileRunning", value: "queue" });
  await command(page, daemon, "session.queue.add", {
    sessionId,
    text: "explain",
    quotes: [
      {
        sourceId: "elsewhere",
        kind: "markdown",
        title: "resize.md",
        startOffset: 0,
        endOffset: 5,
        excerpt: "First",
        comment: "why first?",
      },
    ],
  });
  await expect(rows(page).getByRole("img", { name: "Quotes: 1" })).toBeVisible();
  await prompt(page).fill("queued by preference");
  await prompt(page).press("Enter");
  await expect(texts(page)).toHaveText(["explain", "queued by preference"]);
  await stop(page).click();
  await expect(chips(page)).toHaveText(["why first?"]);
  await expect(prompt(page)).toContainText("queued by preference");
  await expect(rows(page)).toHaveCount(0);

  await command(page, daemon, "artifact.register", {
    sessionId,
    kind: "markdown",
    title: "resize.md",
    content: "# Resize\n\nFirst and *last* only.",
  });
  await page.getByRole("button", { name: "resize.md" }).click();
  const document = page.getByRole("article", { name: "resize.md" });
  await expect(document).toContainText("First and last only.");
  await selectText(page, document, "last");
  await cite(page);
  await expect(citation(page).locator(".quote-summary")).toHaveText("resize.md · last");
  await page.keyboard.press("Enter");
  await expect(chips(page)).toHaveText(["why first?", "last"]);
  expect(await highlights(document)).toEqual({ collapsed: 0, texts: ["last"] });
});

test("answers waiting agents from one dock and hands the session over", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const problems = await observeProblems(page);
  const sessionId = await openSession(page, daemon, "wait");
  await subagent(page, daemon, sessionId, "claude-audit", "permit go test ./internal/...");
  await subagent(page, daemon, sessionId, "bench-latency", "permit pnpm run bench");
  const targets = page.getByRole("group", { name: "Waiting agents" }).getByRole("button");
  await expect(targets).toHaveText(["claude-audit", "bench-latency"]);
  const storage = await subagent(page, daemon, sessionId, "storage-plan", "question");
  await expect(targets).toHaveText(["claude-audit", "bench-latency", "storage-plan"]);

  const approval = page.getByRole("region", { name: "Approval request" });
  await expect(approval).toHaveCSS("background-color", "rgb(22, 22, 22)");
  await expect(approval).toHaveCSS("border-color", "rgb(70, 70, 70)");
  await expect(approval.locator(".approval-command")).toHaveText("go test ./internal/...");
  await expect(approval.locator(".approval-header")).toHaveCSS("color", "rgb(214, 162, 47)");
  for (const text of ["Benchmark the trailing size", "Update the changelog"]) {
    await prompt(page).fill(text);
    await send(page).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Queue" }).click();
    await expect(texts(page).filter({ hasText: text })).toBeVisible();
  }
  await expect(approval.locator(".approval-header")).toHaveCount(1);
  await expect(approval.locator(".approval-title")).toHaveCount(0);
  const status = await box(approval.locator(".approval-header > svg"));
  const pill = await box(targets.first());
  expect(status).toMatchObject({ width: 14, height: 14 });
  expect(status.y + status.height / 2).toBeCloseTo(pill.y + pill.height / 2, 0);
  expect(status.x + status.width).toBeLessThan(pill.x);
  await targets.filter({ hasText: "bench-latency" }).click();
  await expect(approval.locator(".approval-command")).toHaveText("pnpm run bench");
  await expect(targets.filter({ hasText: "bench-latency" })).toHaveCSS(
    "background-color",
    "rgba(246, 246, 246, 0.14)",
  );
  await page.mouse.move(0, 0);
  await capture(page, "approval-queue.png");
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(targets).toHaveText(["claude-audit", "storage-plan"]);
  await approval.getByRole("button", { name: "Open tab" }).click();
  await expect(paneWith(page, "Subagents").locator(".subagent-header")).toContainText(
    "claude-audit",
  );
  await page.getByRole("button", { name: "Close Subagents" }).click();
  await approval.getByRole("button", { name: "Decline" }).click();

  const question = page.getByRole("region", { name: "Question" });
  await expect(question).toContainText("Which store should hold the latency samples?");
  await expect(targets).toHaveText(["storage-plan"]);
  await expect(question.getByRole("button", { name: "Answer" })).toBeDisabled();
  await rows(page).first().getByRole("button", { name: "Remove queued message" }).click();
  await rows(page).first().getByRole("button", { name: "Remove queued message" }).click();
  await stop(page).click();
  await expect(send(page)).toBeVisible();
  await expect(question).toHaveCount(0);

  await configuration(page).click();
  await page.getByRole("radio", { name: "custom-agent" }).click();
  await expect(page.locator(".handoff-armed")).toHaveText(
    "Switching from claude-fixture — context will hand off on your next message",
  );
  await page.keyboard.press("Escape");
  await prompt(page).fill("continue here");
  await prompt(page).press("Enter");
  const handoff = page.locator(".handoff-trigger");
  await expect(handoff).toHaveText("Swift 1 → Swift 1 · Context handed off (1 turn)");
  await expect(handoff).toHaveCSS("font-size", "12px");
  await expect(page.locator(".handoff-armed")).toHaveCount(0);
  await expect(page.locator(".handoff-summary")).toHaveCount(0);
  await handoff.click();
  await expect(page.locator(".handoff-summary")).toContainText("another agent session started");
  await handoff.click();
  await expect(page.locator(".answer").last()).toContainText("continue here");

  await command(page, daemon, "session.prompt", { sessionId: storage, text: "question" });
  const options = question.getByRole("radio");
  await expect(options).toHaveText([
    "1SQLiteEmbedded, one file per workspace",
    "2PostgreSQLShared across machines",
    "3Memory only",
  ]);
  await options.first().click();
  await options.nth(1).press("1");
  await options.nth(1).press("2");
  await expect(options.nth(1)).toBeChecked();
  await expect(options.first()).not.toBeChecked();
  await expect(options.nth(1)).toHaveCSS("background-color", "rgb(30, 49, 59)");
  await expect(options.nth(1)).toHaveCSS("border-color", "rgb(51, 128, 164)");
  const custom = question.getByRole("textbox", { name: "Custom answer" });
  await custom.focus();
  await expect(custom).toHaveCSS("outline-style", "none");
  await expect(custom).toHaveCSS("background-color", "rgb(46, 46, 46)");
  await composeThenEnter(custom, "保持は 7 日");
  await expect(options.nth(1)).not.toBeChecked();
  await options.nth(1).click();
  await expect(custom).toHaveValue("");
  await composeThenEnter(custom, "保持は 7 日");
  await expect(question).toBeVisible();
  await capture(page, "question-handoff.png");
  const answered = page.waitForRequest((request) =>
    Boolean(request.postData()?.includes("question.respond")),
  );
  await question.getByRole("button", { name: "Answer" }).click();
  expect((await answered).postDataJSON().payload).toMatchObject({
    action: "accept",
    answers: { question_0: { selectedIds: [], customText: "保持は 7 日" } },
  });
  await expect(question).toHaveCount(0);
  expect(problems).toEqual([]);
});
