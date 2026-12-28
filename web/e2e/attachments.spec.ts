import { expect, type Page } from "@playwright/test";

import { test } from "./daemon";
import { capture, command, composer, openSession, prompt } from "./page";
import { observeProblems } from "./problems";

const chips = (page: Page) => composer(page).locator("[data-attachment-chip]");
const uploads = (page: Page) => composer(page).locator("[data-upload-chip]");
const send = (page: Page) => composer(page).getByRole("button", { name: "Send" });

const imageOf = (page: Page, width: number, height: number, type = "image/png") =>
  page.evaluate(
    async (size) => {
      const canvas = new OffscreenCanvas(size.width, size.height);
      const context = canvas.getContext("2d");
      if (context) {
        context.fillStyle = "teal";
        context.fillRect(0, 0, size.width, size.height);
      }
      const blob = await canvas.convertToBlob({ type: size.type });
      return [...new Uint8Array(await blob.arrayBuffer())];
    },
    { width, height, type },
  );

type Transfer = { files: { name: string; type: string; bytes: number[] }[]; text?: string };

const transfer = (page: Page, event: "paste" | "drop" | "dragover", data: Transfer) =>
  (event === "paste" ? prompt(page) : composer(page)).evaluate(
    (element, { kind, files, text }) => {
      const carried = new DataTransfer();
      for (const { name, type, bytes } of files) {
        carried.items.add(new File([new Uint8Array(bytes)], name, { type }));
      }
      if (text !== undefined) {
        carried.setData("text/plain", text);
      }
      const init = { bubbles: true, cancelable: true };
      element.dispatchEvent(
        kind === "paste"
          ? new ClipboardEvent(kind, { ...init, clipboardData: carried })
          : new DragEvent(kind, { ...init, dataTransfer: carried }),
      );
    },
    { kind: event, ...data },
  );

const pick = async (page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) => {
  const chooser = page.waitForEvent("filechooser");
  await composer(page).getByRole("button", { name: "Attach" }).click();
  await (await chooser).setFiles(files);
};

test("attaches pasted, dropped, and picked images in place", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const problems = await observeProblems(page);
  await openSession(page, daemon, "hello");
  await expect(page.locator(".answer")).toContainText("echo: hello");
  const small = await imageOf(page, 40, 30);

  await prompt(page).click();
  await page.keyboard.type("Compare ");
  await transfer(page, "paste", { files: [{ name: "one.png", type: "image/png", bytes: small }] });
  await expect(chips(page)).toHaveText(["one.png"]);
  await page.keyboard.type("with ");
  const dropped = { files: [{ name: "two.png", type: "image/png", bytes: small }] };
  await transfer(page, "dragover", dropped);
  await expect(composer(page)).toHaveAttribute("data-drag-over", "true");
  await transfer(page, "drop", dropped);
  await expect(composer(page)).not.toHaveAttribute("data-drag-over");
  await expect(chips(page)).toHaveText(["one.png", "two.png"]);
  const wide = Buffer.from(await imageOf(page, 2400, 600, "image/jpeg"));
  await pick(page, [{ name: "wide.jpg", mimeType: "image/jpeg", buffer: wide }]);
  await expect(chips(page)).toHaveText(["one.png", "two.png", "wide.jpg"]);
  await capture(page, "attachment-composer.png");

  await chips(page).first().click();
  const preview = page.getByRole("dialog", { name: "one.png" });
  await expect(preview.getByRole("img", { name: "one.png" })).toBeVisible();
  await expect(preview.getByRole("button", { name: "Next image" })).toHaveCount(0);
  await expect(preview.getByRole("button", { name: "Download one.png" })).toHaveAttribute(
    "href",
    /\/attachments\/[\w-]+\?download=1$/,
  );
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);

  await page.waitForTimeout(500);
  await page.reload();
  await expect(chips(page)).toHaveText(["one.png", "two.png", "wide.jpg"]);
  await send(page).click();
  await expect(page.locator(".answer").last()).toContainText(
    /blocks: Compare \|<image\/png>\|\s*with \|<image\/png>\|<image\/jpeg>/,
  );
  const images = page.locator(".user-bubble").last().getByRole("img");
  await expect(images).toHaveCount(3);
  await expect
    .poll(() => images.last().evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(2000);

  await page.getByRole("button", { name: "Preview two.png" }).click();
  const viewer = page.getByRole("dialog");
  const showsPicture = async (name: string, place: string) => {
    await expect(viewer).toHaveAccessibleName(name);
    await expect(viewer.getByText(place, { exact: true })).toBeVisible();
    await expect(viewer.getByRole("img", { name })).toBeVisible();
  };
  await showsPicture("two.png", "2 of 3");
  await viewer.getByRole("button", { name: "Next image" }).click();
  await showsPicture("wide.jpg", "3 of 3");
  await capture(page, "attachment-preview.png");
  const download = viewer.getByRole("button", { name: "Download wide.jpg" });
  await expect(download).toHaveAttribute("href", /\/attachments\/[\w-]+\?download=1$/);
  const downloading = page.waitForEvent("download");
  await download.click();
  expect((await downloading).suggestedFilename()).toBe("wide.jpg");
  await page.keyboard.press("ArrowRight");
  await showsPicture("one.png", "1 of 3");
  await viewer.getByRole("button", { name: "Previous image" }).click();
  await showsPicture("wide.jpg", "3 of 3");
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("pastes rich text without the picture that comes with it", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "hello");
  const files = [{ name: "image.png", type: "image/png", bytes: await imageOf(page, 4, 4) }];
  await prompt(page).click();
  await transfer(page, "paste", { files, text: "Heading\r\nbody" });
  await expect(prompt(page)).toHaveText(/Heading\s*body/);
  await expect(composer(page).locator(".attachment-chip")).toHaveCount(0);
  await transfer(page, "paste", { files, text: "image.png" });
  await expect(chips(page)).toHaveCount(1);
});

test("holds a message until its images are uploaded", async ({ isolatedDaemon: daemon, page }) => {
  await openSession(page, daemon, "hello");
  await expect(page.locator(".answer")).toContainText("echo: hello");
  const files = [{ name: "slow.png", type: "image/png", bytes: await imageOf(page, 4, 4) }];
  let fail = true;
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route("**/api/attachments?*", async (route) => {
    if (fail) {
      await route.fulfill({ status: 500, json: { error: "disk is full" } });
    } else {
      await held;
      await route.continue();
    }
  });
  await prompt(page).click();
  await transfer(page, "paste", { files });
  await expect(uploads(page)).toHaveAttribute("title", "disk is full. Click to try again.");
  await expect(send(page)).toBeDisabled();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Wait for the images to upload")).toBeVisible();

  fail = false;
  await uploads(page).click();
  await expect(uploads(page)).toHaveAttribute("aria-busy", "true");
  await prompt(page).focus();
  await page.keyboard.press("End");
  await page.keyboard.type("typed meanwhile");
  await page.waitForTimeout(700);
  await expect(uploads(page)).toHaveCount(1);
  release();
  await expect(chips(page)).toHaveText(["slow.png"]);
  await page.keyboard.type("!");
  await expect(prompt(page)).toContainText("typed meanwhile!");
  await page.keyboard.press("Enter");
  await expect(page.locator(".answer").last()).toContainText(
    /blocks: <image\/png>\|\s*typed meanwhile!/,
  );
});

test("removes an attached image from its chip with the mouse", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const problems = await observeProblems(page);
  await openSession(page, daemon, "hello");
  const bytes = await imageOf(page, 40, 30);
  await prompt(page).click();
  await page.keyboard.type("Compare ");
  await transfer(page, "paste", { files: [{ name: "one.png", type: "image/png", bytes }] });
  await expect(chips(page)).toHaveText(["one.png"]);
  await page.keyboard.type("with ");
  await transfer(page, "paste", { files: [{ name: "two.png", type: "image/png", bytes }] });
  await expect(chips(page)).toHaveText(["one.png", "two.png"]);
  await page.keyboard.type("today");

  const chip = chips(page).first();
  const remove = chip.getByRole("button", { name: "Remove one.png" });
  await page.mouse.move(0, 0);
  await expect(remove.locator(".chip-icon")).toBeVisible();
  await expect(remove.locator(".chip-clear-icon")).toBeHidden();
  const before = { chip: await chip.boundingBox(), remove: await remove.boundingBox() };
  expect(before.remove).toMatchObject({ width: 16, height: 16 });
  await chip.hover();
  await expect(remove.locator(".chip-icon")).toBeHidden();
  await expect(remove.locator(".chip-clear-icon")).toBeVisible();
  expect({ chip: await chip.boundingBox(), remove: await remove.boundingBox() }).toEqual(before);

  const preview = page.getByRole("dialog", { name: "one.png" });
  await chip.click({ position: { x: 1, y: 12 } });
  await expect(preview).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);

  await remove.click();
  await expect(chips(page)).toHaveText(["two.png"]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(prompt(page)).toHaveText(/Compare\s+with\s.*two\.png.*today/);
  await send(page).click();
  await expect(page.locator(".answer").last()).toContainText(
    /blocks: Compare\s+with \|<image\/png>\|\s*today/,
  );
  expect(problems).toEqual([]);
});

test("removes a failed upload from its chip with the mouse", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  await openSession(page, daemon, "hello");
  let attempts = 0;
  await page.route("**/api/attachments?*", async (route) => {
    attempts += 1;
    await route.fulfill({ status: 500, json: { error: "disk is full" } });
  });
  const files = [{ name: "broken.png", type: "image/png", bytes: await imageOf(page, 4, 4) }];
  await prompt(page).click();
  await page.keyboard.type("keep this");
  await transfer(page, "paste", { files });
  await expect(uploads(page)).toHaveAttribute("data-failed", "true");
  await expect(send(page)).toBeDisabled();
  await uploads(page).hover();
  const remove = uploads(page).getByRole("button", { name: "Remove broken.png" });
  await expect(remove.locator(".chip-icon")).toBeHidden();
  await expect(remove.locator(".chip-clear-icon")).toBeVisible();
  await remove.click();
  await expect(uploads(page)).toHaveCount(0);
  expect(attempts).toBe(1);
  await expect(prompt(page)).toContainText("keep this");
  await expect(send(page)).toBeEnabled();
});

test("queues and edits a message that is only an image", async ({
  isolatedDaemon: daemon,
  page,
}) => {
  const sessionId = await openSession(page, daemon, "wait");
  const uploaded = await page.request.post(`${daemon.url}api/attachments?name=only.png`, {
    headers: { Origin: daemon.origin },
    data: Buffer.from(await imageOf(page, 4, 4)),
  });
  expect(uploaded.status()).toBe(201);
  const { attachment } = (await uploaded.json()) as { attachment: object };
  await command(page, daemon, "session.queue.add", { sessionId, parts: [{ attachment }] });
  const row = page.locator(".queue-row");
  await expect(row.locator(".queue-text")).toHaveText("only.png");
  await expect(row.getByRole("img", { name: "Attachments: 1" })).toBeVisible();
  await row.getByRole("button", { name: "Edit queued message" }).click();
  await row.getByRole("textbox", { name: "Queued message" }).fill("explain");
  await page.keyboard.press("Enter");
  await expect(row.locator(".queue-text")).toHaveText("explain");
  await expect(row.getByRole("img", { name: "Attachments: 1" })).toBeVisible();
  await capture(page, "attachment-queue.png");
  await row.getByRole("button", { name: "Steer" }).click();
  await expect(page.locator(".answer").last()).toContainText("blocks: <image/png>|explain");
});

const pastePlainly = (page: Page) =>
  prompt(page).evaluate(async (element) => {
    const carried = new DataTransfer();
    for (const item of await navigator.clipboard.read()) {
      for (const type of item.types) {
        carried.setData(type, await (await item.getType(type)).text());
      }
    }
    if (!carried.getData("text/html").includes("data-chaldea-prompt")) {
      throw new Error("the clipboard holds no copied prompt");
    }
    const init = { bubbles: true, cancelable: true };
    const held = { metaKey: true, ctrlKey: true, shiftKey: true };
    element.dispatchEvent(
      new KeyboardEvent("keydown", { ...init, ...held, key: "V", code: "KeyV" }),
    );
    element.dispatchEvent(new ClipboardEvent("paste", { ...init, clipboardData: carried }));
    element.dispatchEvent(new KeyboardEvent("keyup", { ...init, key: "V", code: "KeyV" }));
  });

test("copies a sent message and restores its chips in another composer", async ({
  isolatedDaemon: daemon,
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: daemon.origin });
  const problems = await observeProblems(page);
  await openSession(page, daemon, "hello");
  await expect(page.locator(".answer")).toContainText("echo: hello");
  const bytes = await imageOf(page, 40, 30);
  const paste = (name: string) =>
    transfer(page, "paste", { files: [{ name, type: "image/png", bytes }] });
  const message = page.locator(".user-message").last();
  const copy = async () => {
    await message.hover();
    await message.getByRole("button", { name: "Copy message" }).click();
  };

  await prompt(page).click();
  await paste("one.png");
  await expect(chips(page)).toHaveText(["one.png"]);
  await page.keyboard.type("versus ");
  await paste("two.png");
  await expect(chips(page)).toHaveText(["one.png", "two.png"]);
  await page.keyboard.type("today");
  await send(page).click();
  const received = /blocks: <image\/png>\|\s*versus \|<image\/png>\|\s*today/;
  await expect(page.locator(".answer").last()).toContainText(received);
  await expect(message.getByRole("button", { name: "Quote message" })).toHaveCount(1);
  await copy();

  await page.getByRole("button", { name: "New session" }).click();
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
  await prompt(page).click();
  await pastePlainly(page);
  await expect(prompt(page)).toHaveText(/^\[one\.png\]\s*versus \[two\.png\]\s*today$/);
  await expect(chips(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ControlOrMeta+V");
  await expect(chips(page)).toHaveText(["one.png", "two.png"]);
  await expect(prompt(page)).toHaveText(/one\.png.*versus.*two\.png.*today/);
  await page.keyboard.press("ControlOrMeta+Z");
  await expect(chips(page)).toHaveCount(0);
  await page.keyboard.press("Control+Shift+Z");
  await expect(chips(page)).toHaveText(["one.png", "two.png"]);
  await send(page).click();
  await expect(page.locator(".answer").last()).toContainText(received);

  await prompt(page).click();
  await paste("only.png");
  await expect(chips(page)).toHaveText(["only.png"]);
  await send(page).click();
  await expect(page.locator(".answer").last()).toHaveText(/^blocks: <image\/png>$/);
  await expect(message.getByRole("button", { name: "Quote message" })).toHaveCount(0);
  await copy();
  await prompt(page).click();
  await page.keyboard.press("ControlOrMeta+V");
  await page.keyboard.press("ControlOrMeta+V");
  await expect(chips(page)).toHaveText(["only.png", "only.png"]);
  await send(page).click();
  await expect(page.locator(".answer").last()).toHaveText(/^blocks: <image\/png>\|<image\/png>$/);
  expect(problems).toEqual([]);
});
