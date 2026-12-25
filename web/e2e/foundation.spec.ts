import { expect, type Page } from "@playwright/test";

import { test } from "./daemon";

async function observeProblems(page: Page): Promise<string[]> {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      problems.push(message.text());
    }
  });
  page.on("pageerror", (error) => problems.push(error.message));
  await page.exposeFunction("reportViolation", (violation: string) => problems.push(violation));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      Reflect.get(globalThis, "reportViolation")(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  return problems;
}

test("rejects requests without credentials", async ({ daemon, request }) => {
  expect((await request.get(`${daemon.origin}/`)).status()).toBe(401);
  const command = { headers: { Origin: daemon.origin }, data: { requestId: "request-1" } };
  expect((await request.post(`${daemon.origin}/api/commands`, command)).status()).toBe(401);
});

test("accepts commands only from the loopback origin", async ({ daemon, request }) => {
  const submit = (origin: string) =>
    request.post(`${daemon.url}api/commands`, {
      headers: { Origin: origin },
      data: {
        requestId: "request-1",
        type: "preferences.save",
        payload: { key: "defaultTarget", value: "example" },
      },
    });
  expect((await submit(daemon.origin)).status()).toBe(202);
  expect((await submit("https://example.com")).status()).toBe(403);
});

test("renders the shell under the capability path", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);

  await expect(page.getByRole("status")).toHaveText("接続済み");
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(27, 27, 27)");
  const proseSize = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue(
      "--semantic-typography-prose-primary-font-size",
    ),
  );
  expect(proseSize).toBe("14px");
  expect(problems).toEqual([]);
});

test("compiles streamed WebAssembly under the app policy", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);

  const contentType = await page.evaluate(async () => {
    const response = await fetch("wasm-contract.wasm");
    const type = response.headers.get("Content-Type");
    await WebAssembly.compileStreaming(response);
    return type;
  });
  expect(contentType).toBe("application/wasm");
  expect(problems).toEqual([]);
});

test("isolates the widget policy from the app policy", async ({ daemon, page }) => {
  const problems = await observeProblems(page);
  await page.goto(daemon.url);
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.src = "widgets/example";
    document.body.append(frame);
  });

  const widget = page.frameLocator("iframe");
  await expect(widget.locator("output")).toHaveText("inline script ran");
  const token = await widget
    .locator("html")
    .evaluate((element) =>
      getComputedStyle(element).getPropertyValue("--semantic-color-background-activity"),
    );
  expect(token).not.toBe("");
  expect(problems).toEqual([]);

  const inlineRan = await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "document.body.dataset.inline = 'ran'";
    document.body.append(script);
    return document.body.dataset.inline === "ran";
  });
  expect(inlineRan).toBe(false);
  await expect.poll(() => problems.length).toBeGreaterThan(0);
});
