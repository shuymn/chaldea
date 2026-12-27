import { expect, type Page } from "@playwright/test";

import { encodeQr, qrPath } from "../src/state/qr";
import { test, type Daemon } from "./daemon";
import { capture } from "./page";
import { observeProblems } from "./problems";

type Offer = { pairingUrl: string };

const popover = (page: Page) => page.getByRole("dialog", { name: "Pair mobile" });
const code = (page: Page) => popover(page).getByRole("img", { name: "Pairing code" });

async function openPairing(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Pair mobile" }).click();
}

const issued = async (page: Page, act: () => Promise<void>): Promise<Offer> => {
  const response = page.waitForResponse(
    (candidate) => candidate.request().postDataJSON()?.type === "pairing.issue",
  );
  await act();
  return ((await (await response).json()) as { data: Offer }).data;
};

const bootstrapToken = ({ pairingUrl }: Offer) => {
  const { origin, hash } = new URL(pairingUrl);
  expect(origin).toBe("https://chaldea.example.com");
  return new URLSearchParams(hash.slice(1)).get("token") ?? "";
};

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const exchange = ({ origin }: Daemon, token: string) =>
  fetch(new URL("/api/pair", origin), { method: "POST", headers: bearer(token) });
const askInfo = ({ origin }: Daemon, token: string) =>
  fetch(new URL("/api/queries", origin), {
    method: "POST",
    headers: bearer(token),
    body: JSON.stringify({ type: "pairing.info" }),
  });

async function connect({ origin }: Daemon, token: string) {
  const url = new URL("/ws", origin);
  url.protocol = "ws:";
  const Socket = WebSocket as unknown as new (
    url: URL,
    options: { headers: Record<string, string> },
  ) => WebSocket;
  const socket = new Socket(url, { headers: bearer(token) });
  const closed = new Promise<void>((resolve) => {
    socket.addEventListener("close", () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("message", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("the device was refused")), {
      once: true,
    });
  });
  return { socket, closed };
}

test("explains the setup until a public URL is configured", async ({ page, daemon }) => {
  await page.goto(daemon.url);
  await openPairing(page);
  await expect(popover(page)).toContainText("~/.config/chaldea/server.json");
  await expect(popover(page)).toContainText('"publicUrl": "https://chaldea.example.com"');
  await expect(code(page)).toHaveCount(0);
  await capture(page, "pairing-setup.png");
});

test.describe("with a public URL", () => {
  test.use({ server: { publicUrl: "https://chaldea.example.com/" } });

  test("pairs one phone, replaces it, and unpairs it at once", async ({
    page,
    isolatedDaemon: daemon,
  }) => {
    const problems = await observeProblems(page);
    let sockets = 0;
    page.on("websocket", () => sockets++);
    await page.goto(daemon.url);
    const offer = await issued(page, () => openPairing(page));
    await expect(code(page).locator("path")).toHaveAttribute(
      "d",
      qrPath(encodeQr(offer.pairingUrl)),
    );
    await expect(popover(page)).toContainText("https://chaldea.example.com");
    await expect(popover(page).getByText("Paired", { exact: true })).toHaveCount(0);
    await capture(page, "pairing-code.png");

    const paired = await exchange(daemon, bootstrapToken(offer));
    expect(paired.status).toBe(200);
    const { deviceToken } = (await paired.json()) as { deviceToken: string };
    expect((await exchange(daemon, bootstrapToken(offer))).status).toBe(401);
    await expect(popover(page).getByRole("status")).toHaveText("Paired");
    await expect(code(page)).toHaveCount(0);
    expect((await askInfo(daemon, deviceToken)).status).toBe(200);
    const phone = await connect(daemon, deviceToken);

    await page.keyboard.press("Escape");
    const replacing = await issued(page, () =>
      page.getByRole("button", { name: "Pair mobile" }).click(),
    );
    await expect(code(page)).toBeVisible();
    await expect(popover(page).getByRole("status")).toHaveText("Paired");
    const replaced = await exchange(daemon, bootstrapToken(replacing));
    const { deviceToken: nextToken } = (await replaced.json()) as { deviceToken: string };
    await phone.closed;
    expect((await askInfo(daemon, deviceToken)).status).toBe(401);
    const nextPhone = await connect(daemon, nextToken);

    const renewed = await issued(page, () =>
      popover(page).getByRole("button", { name: "Unpair" }).click(),
    );
    await nextPhone.closed;
    expect((await askInfo(daemon, nextToken)).status).toBe(401);
    await expect(popover(page).getByRole("button", { name: "Unpair" })).toHaveCount(0);
    await expect(code(page).locator("path")).toHaveAttribute(
      "d",
      qrPath(encodeQr(renewed.pairingUrl)),
    );
    expect(sockets).toBe(1);
    expect(problems).toEqual([]);
  });
});
