// The production CSP (docs/design/w1-pwa.md §2.1; W1-11; docs/design/t2-terminal.md T2-14):
// the built app raises no violation while it pairs, lists, decodes events with the generated
// validators, reads a live socket, and runs the terminal view's WebAssembly emulator over an
// attach socket; an injected sink is blocked, and a permitted script's `eval` fails.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Page } from "@playwright/test";

import { caughtUpWith, eventRows, expect, inputsOf, openEvents, openLink, REPLY_MS, selectThread, statusOf, test } from "./harness";
import { enterTerminal, openTerminal } from "./terminal";

declare global {
  interface Window {
    __violations?: string[];
    __inlineRan?: boolean;
    __cspFixture?: { eval: string; fn: string; wasm: string };
  }
}

/** Records every `securitypolicyviolation` from the first script of each document on. */
async function recordViolations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__violations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__violations?.push(`${e.effectiveDirective} ${e.blockedURI}`);
    });
  });
}

const violations = (page: Page) => page.evaluate(() => window.__violations ?? null);

test("csp_clean", async ({ daemon, page }) => {
  // The spawn prompt's 35 s wait, then the catch-up and the command waits.
  test.setTimeout(90_000);
  await recordViolations(page);
  const prompt = "CSP の確認 🎌";
  const { thread } = await daemon.spawnThread({ prompt });
  await openLink(page, await daemon.pairUrl());
  await selectThread(page, thread);
  await expect(page.locator("[data-window-hi]").getByText(prompt).first()).toBeVisible();
  // Typed rows: the page decoded the events with the validators under this CSP.
  await openEvents(page);
  const timeline = eventRows(page);
  await expect(timeline.getByText("thread registered").or(timeline.getByText("launch reserved")).first()).toBeVisible();
  await expect(timeline.getByText(prompt).first()).toBeVisible();
  await expect(statusOf(page)).toHaveText("live");
  // Settled: once the prompt's hook has committed no later ack can come, and once the input is
  // acked or unconfirmed (past the 30 s ack window) no `sent` or `unconfirmed` is pending.
  await daemon.waitEvents(
    thread,
    (xs) => {
      const spawned = inputsOf(xs)[0];
      const hooked = xs.some(
        (e) =>
          e.kind === "user_message" &&
          e.launch_id === spawned?.launch &&
          (e.payload.prompt as { inline?: string } | undefined)?.inline === prompt,
      );
      return hooked && (spawned?.state === "acked" || spawned?.state === "unconfirmed");
    },
    35_000,
  );
  // A live event over the socket.
  await daemon.chaldea(["send", thread, "live over the socket"]);
  await expect(timeline.getByText("live over the socket").first()).toBeVisible();
  await expect(page.getByText("unknown event")).toHaveCount(0);
  // The echo CLI never ends the turn, so the CLI's input stays queued: then the page holds
  // every write and the composer is ready.
  await caughtUpWith(page, daemon, thread, (xs) => inputsOf(xs)[1]?.state === "queued");
  // The composer, a command, and a native dialog under the same CSP (W2-12).
  await page.getByRole("button", { name: "Back to conversation" }).click();
  await page.getByLabel("Message", { exact: true }).fill("CSP の送信 🎌");
  await page.getByRole("form", { name: "Composer" }).getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator(`[data-slot="send:${thread}"]`)).toHaveAttribute("data-phase", "settled", { timeout: REPLY_MS });
  await enterTerminal(page);
  await page.getByRole("region", { name: "Thread actions" }).getByRole("button", { name: "Stop" }).click();
  const dialog = page.getByRole("dialog", { name: "Stop this launch?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  // The terminal view: its chunk, the WASM compiled under `'wasm-unsafe-eval'`, `attached`.
  await openTerminal(page);
  await expect(page.locator(".terminal-mount canvas")).toBeVisible();
  expect(await violations(page)).toEqual([]);
});

test("csp_enforced", async ({ daemon, page, browserName }) => {
  await recordViolations(page);
  await openLink(page, await daemon.pairUrl());
  await expect(statusOf(page)).toHaveText("live");
  if (browserName === "chromium") {
    // Trusted Types with no policy: a string to an HTML sink throws.
    const r = await page.evaluate(() => {
      try {
        document.body.insertAdjacentHTML("beforeend", "<b id='injected'>x</b>");
        return "assigned";
      } catch (e) {
        return e instanceof TypeError ? "TypeError" : String(e);
      }
    });
    expect(r).toBe("TypeError");
    const inner = await page.evaluate(() => {
      try {
        document.body.innerHTML = "<b id='injected'>x</b>";
        return "assigned";
      } catch (e) {
        return e instanceof TypeError ? "TypeError" : String(e);
      }
    });
    expect(inner).toBe("TypeError");
    await expect(page.locator("#injected")).toHaveCount(0);
  }
  // An inline script does not run, and the browser reports it.
  const ran = await page.evaluate(async () => {
    const s = document.createElement("script");
    s.appendChild(document.createTextNode("window.__inlineRan = true;"));
    document.head.appendChild(s);
    await new Promise((ok) => setTimeout(ok, 200));
    return window.__inlineRan === true;
  });
  expect(ran, "an inline script ran").toBe(false);
  await expect.poll(async () => (await violations(page))?.length ?? 0).toBeGreaterThan(0);
  // A script the policy permits (same origin) cannot `eval`; it can compile WebAssembly.
  const fixture = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "csp-fixture", "eval.js"), "utf8");
  await page.route(`${daemon.origin}/assets/csp-fixture.js`, (route) =>
    route.fulfill({ status: 200, body: fixture, headers: { "content-type": "text/javascript; charset=utf-8" } }),
  );
  await page.evaluate((src) => import(src), "/assets/csp-fixture.js");
  expect(await page.evaluate(() => window.__cspFixture)).toEqual({ eval: "EvalError", fn: "EvalError", wasm: "ran" });
  // The page still works.
  await expect(statusOf(page)).toHaveText("live");
});
