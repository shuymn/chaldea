import { describe, expect, test, vi } from "vitest";

import type { Message } from "../state/message";
import type { Attachment, Prompt, Quote } from "../state/protocol";
import {
  isImageFile,
  maxImageBytes,
  prepareImage,
  renamedFor,
  scaledWithin,
  sniffImage,
  type DecodedImage,
  type Encoding,
} from "./image";
import { pastesAsText, promptClipboardHtml, readCopiedPrompt } from "./paste";
import { Uploads } from "./uploads";

const signatures = {
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpeg: [0xff, 0xd8, 0xff, 0xe0],
  webp: [...new TextEncoder().encode("RIFF\0\0\0\0WEBP")],
  gif: [...new TextEncoder().encode("GIF89a")],
  bmp: [...new TextEncoder().encode("BM")],
  heic: [0, 0, 0, 24, ...new TextEncoder().encode("ftypheic")],
};
type Format = keyof typeof signatures;

const fileOf = (format: Format, name = `photo.${format}`, size = 64) =>
  new File([new Uint8Array(signatures[format]), new Uint8Array(size)], name);

function decoder(
  width: number,
  height: number,
  sizeOf: (encoding: Encoding) => number,
  unsupported: readonly string[] = [],
) {
  const encodings: Encoding[] = [];
  const close = vi.fn<() => void>();
  const image: DecodedImage = {
    width,
    height,
    close,
    encode: async (encoding) => {
      encodings.push(encoding);
      const type = unsupported.includes(encoding.type) ? "image/png" : encoding.type;
      return new Blob([new Uint8Array(sizeOf(encoding))], { type });
    },
  };
  return { decode: async () => image, encodings, close };
}

const broken = () => Promise.reject(new Error("internal"));

describe("image preparation", () => {
  test("recognizes formats by their bytes", () => {
    const sniffed = Object.values(signatures).map((bytes) => sniffImage(new Uint8Array(bytes)));
    expect(sniffed).toEqual([
      "image/png",
      "image/jpeg",
      "image/webp",
      "lossless",
      "lossless",
      "lossy",
    ]);
  });

  test.each(["png", "jpeg", "webp"] as const)("keeps a small %s as it is", async (format) => {
    const file = fileOf(format);
    const { decode, encodings, close } = decoder(2000, 1500, () => 1);
    expect(await prepareImage(file, decode)).toBe(file);
    expect(encodings).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });

  test.each([
    { format: "gif", width: 10, height: 20, name: "photo.png", size: { width: 10, height: 20 } },
    { format: "bmp", width: 10, height: 20, name: "photo.png", size: { width: 10, height: 20 } },
    { format: "heic", width: 10, height: 20, name: "photo.webp", size: { width: 10, height: 20 } },
    {
      format: "jpeg",
      width: 4000,
      height: 1000,
      name: "photo.jpeg",
      size: { width: 2000, height: 500 },
    },
  ] as const)("converts $format to $name", async ({ format, width, height, name, size }) => {
    const { decode, encodings } = decoder(width, height, () => 1);
    const prepared = await prepareImage(fileOf(format), decode);
    expect(prepared.name).toBe(name);
    expect(encodings).toHaveLength(1);
    expect(encodings[0]).toMatchObject(size);
  });

  test("lowers quality, then size, until the image fits", async () => {
    const { decode, encodings } = decoder(1000, 1000, ({ width, quality = 1 }) =>
      width < 1000 && quality < 0.9 ? 1 : maxImageBytes + 1,
    );
    const prepared = await prepareImage(fileOf("jpeg", "big.jpg", maxImageBytes), decode);
    expect(prepared.type).toBe("image/jpeg");
    expect(encodings.map(({ quality }) => quality)).toEqual([0.9, 0.82, 0.72, 0.6, 0.9, 0.82]);
    expect(encodings.at(-1)).toMatchObject({ width: 750, height: 750 });
  });

  test("skips formats the browser cannot encode", async () => {
    const { decode, encodings } = decoder(
      3000,
      3000,
      ({ type }) => (type === "image/png" ? maxImageBytes + 1 : 1),
      ["image/webp"],
    );
    const prepared = await prepareImage(fileOf("png"), decode);
    expect(prepared.name).toBe("photo.jpg");
    expect(encodings.map(({ type }) => type)).toEqual(["image/png", "image/webp", "image/jpeg"]);
  });

  test("reports images it cannot use", async () => {
    const { decode, close } = decoder(9000, 9000, () => maxImageBytes + 1);
    await expect(prepareImage(fileOf("png"), decode)).rejects.toThrow("too large");
    expect(close).toHaveBeenCalledOnce();
    await expect(prepareImage(fileOf("heic"), broken)).rejects.toThrow("could not be read");
  });

  test("keeps proportions and names", () => {
    expect(scaledWithin({ width: 5000, height: 1 }, 2000)).toEqual({ width: 2000, height: 1 });
    expect(renamedFor("a.b.HEIC", "image/jpeg")).toBe("a.b.jpg");
    expect(renamedFor("a.JPEG", "image/jpeg")).toBe("a.JPEG");
    expect(renamedFor("", "image/png")).toBe("image.png");
    expect(isImageFile({ name: "photo.HEIC", type: "" })).toBe(true);
    expect(isImageFile({ name: "clip", type: "image/png" })).toBe(true);
    expect(isImageFile({ name: "notes.txt", type: "" })).toBe(false);
    expect(isImageFile({ name: "photo.png", type: "text/plain" })).toBe(false);
  });
});

describe("pasting", () => {
  const image = '<meta charset="utf-8"><img src="https://example.com/a.png" alt="A">';
  test.each([
    { what: "a screenshot", text: "", html: "", files: ["image.png"], asText: false },
    { what: "a copied file", text: "a b.png", html: "", files: ["a b.png"], asText: false },
    {
      what: "copied files",
      text: "/x/a.png\nfile:///x/%E5%9B%B3.png",
      html: "",
      files: ["a.png", "図.png"],
      asText: false,
    },
    {
      what: "a web image",
      text: "https://example.com/a",
      html: image,
      files: ["image.png"],
      asText: false,
    },
    {
      what: "rich text",
      text: "Heading\nbody",
      html: `<!--StartFragment--><h1>Heading</h1><p>body</p>${image}`,
      files: ["image.png"],
      asText: true,
    },
    { what: "plain text", text: "Heading", html: "", files: ["image.png"], asText: true },
    { what: "text without files", text: "Heading", html: "", files: [], asText: false },
  ])("treats $what as text: $asText", ({ text, html, files, asText }) => {
    expect(pastesAsText({ text, html, fileNames: files })).toBe(asText);
  });
});

const attachment: Attachment = { id: "stored", name: "a.png", mimeType: "image/png", size: 1 };

const encoded = (value: unknown) =>
  `<span data-chaldea-prompt="${encodeURIComponent(JSON.stringify(value))}">x</span>`;

describe("copied prompts", () => {
  const page = "http://127.0.0.1:4000/_cap_example/#/sessions/a";
  const elsewhere = "http://127.0.0.1:4000/_cap_example/#/sessions/b";
  const excerpt = `a > b && "c" <span data-chaldea-prompt="x">`;
  const quote: Quote = {
    sourceId: "turn:answer",
    kind: "message",
    title: "Chat's 100%",
    startOffset: 0,
    endOffset: excerpt.length,
    excerpt,
    comment: "なぜ?\n🧭",
  };

  test.each<{ what: string; prompt: Prompt }>([
    {
      what: "text, attachments and quotes",
      prompt: {
        parts: [
          { attachment },
          { text: " <b>vs</b>\n\n" },
          { quote },
          { text: " & " },
          { attachment: { ...attachment, id: "other", width: 4, height: 3 } },
        ],
      },
    },
    { what: "a lone image", prompt: { parts: [{ attachment }] } },
  ])("restore $what", ({ prompt }) => {
    const html = promptClipboardHtml(prompt, page);
    expect(readCopiedPrompt(html, elsewhere)).toEqual(prompt);
    const wrapped = `<html><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`;
    expect(readCopiedPrompt(wrapped, page)).toEqual(prompt);
  });

  test("show escaped text elsewhere without leaking capability paths", () => {
    const html = promptClipboardHtml({ parts: [{ attachment }, { text: "\n<b>&" }] }, page);
    expect(html).toMatch(/>\[a\.png\]<br>&lt;b&gt;&amp;<\/span>$/);
    expect(decodeURIComponent(html)).not.toContain("_cap_");
  });

  test.each(["http://127.0.0.1:4001/_cap_example/", "http://127.0.0.1:4000/_cap_other/"])(
    "stay text on another daemon at %s",
    (other) => {
      const html = promptClipboardHtml({ parts: [{ attachment }] }, page);
      expect(readCopiedPrompt(html, other)).toBeNull();
    },
  );

  const base = new URL(".", page).href;
  test.each([
    "",
    "<b>rich</b>",
    '<span data-chaldea-prompt="',
    '<span data-chaldea-prompt="%">x</span>',
    '<span data-chaldea-prompt="{">x</span>',
    '&lt;span data-chaldea-prompt="{}"&gt;',
    encoded(null),
    encoded({ base }),
    encoded({ base, prompt: { parts: [{ attachment: { id: "x" } }] } }),
  ])("ignore %s", (html) => {
    expect(readCopiedPrompt(html, page)).toBeNull();
  });
});

function host(upload: () => Promise<Attachment>) {
  const drafts: Record<string, unknown> = {};
  const saveDraft = vi.fn<(key: string, payload: unknown) => void>((key, payload) => {
    drafts[key] = payload;
  });
  const uploads = new Uploads(
    { getState: () => ({ drafts }), saveDraft, upload },
    async (file) => file,
  );
  return { drafts, saveDraft, uploads };
}

describe("uploads", () => {
  test("land in every draft that waits for them", async () => {
    const { drafts, saveDraft, uploads } = host(async () => attachment);
    const chips = uploads.start([fileOf("png", "a.png")]);
    const waiting: Message = ["see ", ...chips];
    Object.assign(drafts, {
      "session:1": waiting,
      "draft:new": { message: waiting, host: "" },
      other: ["text"],
    });
    await vi.waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(2));
    const landed = ["see ", { id: chips[0]?.id, label: "a.png", attachment }];
    expect(drafts).toEqual({
      "session:1": landed,
      "draft:new": { message: landed, host: "" },
      other: ["text"],
    });
    expect(uploads.settled(waiting)).toEqual(landed);
  });

  test("keep a failure until it is retried", async () => {
    const upload = vi
      .fn<() => Promise<Attachment>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(attachment);
    const { drafts, uploads } = host(upload);
    const [chip] = uploads.start([fileOf("png")]);
    if (!chip) {
      throw new Error("no chip");
    }
    drafts["session:1"] = [chip];
    await vi.waitFor(() => expect(uploads.get(chip.uploadId)?.error).toBe("offline"));
    expect(drafts["session:1"]).toEqual([chip]);
    uploads.retry(chip.uploadId);
    expect(uploads.get(chip.uploadId)?.error).toBeNull();
    await vi.waitFor(() => expect(drafts["session:1"]).toMatchObject([{ attachment }]));
  });
});
