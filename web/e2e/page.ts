import { expect, test, type Locator, type Page } from "@playwright/test";

import type { Daemon } from "./daemon";

export async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) {
    throw new Error("element is not rendered");
  }
  return bounds;
}

export async function capture(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: test.info().outputPath(name), animations: "disabled" });
}

export const composer = (page: Page) => page.locator(".composer");
export const prompt = (page: Page) => page.getByRole("textbox", { name: "Message" });

export async function startSession(page: Page, text: string): Promise<void> {
  await page.getByRole("button", { name: "New session" }).click();
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
  await prompt(page).fill(text);
  await prompt(page).press("Enter");
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
}

export const pane = (page: Page) => page.getByRole("region", { name: "Pane" });
export const paneWith = (page: Page, tab: string) =>
  pane(page).filter({ has: page.getByRole("heading", { name: tab }) });

export async function command(
  page: Page,
  daemon: Daemon,
  type: string,
  payload: object,
): Promise<void> {
  const response = await page.request.post(`${daemon.url}api/commands`, {
    headers: { Origin: daemon.origin },
    data: { requestId: crypto.randomUUID(), type, payload },
  });
  expect(response.status()).toBe(202);
}

export async function openSession(page: Page, daemon: Daemon, text: string): Promise<string> {
  await page.goto(daemon.url);
  await startSession(page, text);
  const id = decodeURIComponent(new URL(page.url()).hash.split("/").at(-1) ?? "");
  expect(id).not.toBe("");
  return id;
}

type Subagent = { title: string; prompt: string; target?: string };

export async function spawn(
  page: Page,
  daemon: Daemon,
  parentId: string,
  subagent: Subagent,
): Promise<string> {
  return callTool(page, daemon, parentId, "subagent_spawn", { ...subagent, wait: false });
}

export async function callTool(
  page: Page,
  daemon: Daemon,
  callerId: string,
  name: string,
  parameters: object,
): Promise<string> {
  let tools: ReturnType<Daemon["tools"]>;
  await expect(async () => {
    const response = await page.request.post(`${daemon.url}api/queries`, {
      headers: { Origin: daemon.origin },
      data: { type: "session.list" },
    });
    const { data } = (await response.json()) as {
      data: { sessions: { id: string; acpSessionId: string }[] };
    };
    const caller = data.sessions.find(({ id }) => id === callerId);
    tools = daemon.tools(caller?.acpSessionId ?? "");
    expect(tools).toBeDefined();
  }).toPass();
  const response = await page.request.post(tools?.url ?? "", {
    headers: Object.fromEntries(
      (tools?.headers ?? []).map((header) => [header.name, header.value]),
    ),
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: parameters },
    },
  });
  const { result } = (await response.json()) as { result: { content: { text: string }[] } };
  const { sessionId } = JSON.parse(result.content[0]?.text ?? "") as { sessionId: string };
  return sessionId;
}

export async function converse(
  page: Page,
  daemon: Daemon,
  texts: readonly string[],
): Promise<string> {
  const sessionId = await openSession(page, daemon, texts[0] ?? "");
  await expect(page.getByRole("log")).toContainText(`echo: ${texts[0]}`);
  const send = async (text: string) => {
    const response = await page.request.post(`${daemon.url}api/commands`, {
      headers: { Origin: daemon.origin },
      data: {
        requestId: crypto.randomUUID(),
        type: "session.prompt",
        payload: { sessionId, text },
      },
    });
    return response.status();
  };
  for (const text of texts.slice(1)) {
    await expect.poll(() => send(text), { intervals: [5] }).toBe(202);
  }
  await expect(page.locator(".answer").last()).toContainText(`echo: ${texts.at(-1)}`);
  return sessionId;
}
