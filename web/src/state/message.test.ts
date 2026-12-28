import { describe, expect, test } from "vitest";

import {
  followedBy,
  hasUploads,
  isSettled,
  isSubmittable,
  layoutOf,
  messageOf,
  messageText,
  promptOf,
  quoteChip,
  readMessage,
  storedDraft,
  withChip,
  withComment,
  withLanded,
  withoutChip,
  type SettledMessage,
} from "./message";
import { copiedText, proseOf, summaryOf } from "./prompt";
import type { Attachment, Quote, UploadChip } from "./protocol";

const quote = (excerpt: string, changes: Partial<Quote> = {}): Quote => ({
  sourceId: "turn:answer",
  kind: "message",
  title: "Chat",
  startOffset: 0,
  endOffset: excerpt.length,
  excerpt,
  comment: "",
  ...changes,
});

function readSettled(draft: unknown): SettledMessage {
  const message = readMessage(draft);
  if (!isSettled(message)) {
    throw new Error("the message still has uploads");
  }
  return message;
}

const attachment: Attachment = {
  id: "attachment-1",
  name: "diagram.png",
  mimeType: "image/png",
  size: 12,
  width: 4,
  height: 3,
};
const attached = { id: "a", label: "diagram.png", attachment };
const upload: UploadChip = { id: "u", label: "photo.png", uploadId: "upload-1" };

describe("attachments", () => {
  test("carry their place through prompts and stored drafts", () => {
    const message = ["Compare ", attached, " with ", quoteChip(quote("one"), "q")];
    const parts = [
      { text: "Compare " },
      { attachment },
      { text: " with " },
      { quote: quote("one") },
    ];
    expect(promptOf(readSettled(JSON.parse(JSON.stringify(message))))).toEqual({ parts });
    expect(promptOf(messageOf({ parts }))).toEqual({ parts });
    expect(readMessage([{ ...attached, attachment: { id: "x" } }])).toEqual(["diagram.png"]);
  });

  test("name themselves in summaries", () => {
    expect(summaryOf(promptOf(["See ", attached, " now"]))).toBe("See [diagram.png] now");
    expect(summaryOf(promptOf([attached]))).toBe("diagram.png");
    expect(summaryOf(promptOf([attached, quoteChip(quote("one"))]))).toBe("one");
    expect(proseOf(promptOf([attached]))).toBe("");
    expect(isSubmittable([attached])).toBe(true);
  });

  test("copy as text wherever they stand", () => {
    const cited = quoteChip(quote("one"));
    expect(copiedText(promptOf([attached, " and ", cited, " differ\n"]))).toBe(
      "[diagram.png] and “one” differ",
    );
    expect(copiedText(promptOf([attached]))).toBe("[diagram.png]");
    expect(copiedText(promptOf([" plain "]))).toBe("plain");
  });

  test("replace their upload in place once they land", () => {
    const message = ["a ", upload, " b"];
    expect(withLanded(message, new Map())).toBe(message);
    const landed = withLanded(message, new Map([["upload-1", attachment]]));
    expect(landed).toEqual(["a ", { ...attached, id: "u" }, " b"]);
    expect(layoutOf(landed)).toBe(layoutOf(message));
    expect([isSettled(message), isSettled(landed)]).toEqual([false, true]);
  });

  test("stay out of stored drafts while they upload", () => {
    const message = ["a", upload, "b", attached];
    const draft = { message, host: "devbox" };
    expect(storedDraft(message)).toEqual(["ab", attached]);
    expect(storedDraft(draft)).toEqual({ message: ["ab", attached], host: "devbox" });
    expect(storedDraft([upload])).toBeNull();
    expect([message, draft, [attached], null, { host: "" }].map(hasUploads)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    const settled = { message: [attached], host: "" };
    expect(storedDraft(settled)).toBe(settled);
  });
});

describe("stored drafts", () => {
  test("keeps the identity of a draft it can use as is", () => {
    const text = ["plain"];
    const chips = [quoteChip(quote("one"), "a"), " and"];
    expect(readMessage(text)).toBe(text);
    expect(readMessage(chips)).toBe(chips);
  });

  test("round-trips quotes through JSON", () => {
    const message = [quoteChip(quote("one", { comment: "why?" }), "a"), "text"];
    expect(readMessage(JSON.parse(JSON.stringify(message)))).toEqual(message);
  });

  test("reads a draft of mixed segments", () => {
    const restored = [
      "typed\n\none\n\n",
      { id: "x", label: "Answer", quote: quote("text", { title: "Answer" }) },
      "two",
    ];
    const message = readMessage(restored);
    expect(message).toBe(restored);
    expect(promptOf(readSettled(restored))).toEqual({
      parts: [
        { text: "typed\n\none\n\n" },
        { quote: quote("text", { title: "Answer" }) },
        { text: "two" },
      ],
    });
  });

  test.each([
    { draft: undefined, message: [] },
    { draft: null, message: [] },
    { draft: "", message: [] },
    { draft: "text", message: ["text"] },
    { draft: { text: "text" }, message: ["text"] },
    { draft: { other: true }, message: [] },
    { draft: [{ id: "a", label: "Chip" }, " text"], message: ["Chip text"] },
    { draft: [1, null, "text"], message: ["text"] },
  ])("normalizes $draft", ({ draft, message }) => {
    expect(readMessage(draft)).toEqual(message);
  });

  test("reads earlier prompts as quotes followed by their text", () => {
    const quotes = [quote("one"), quote("two")];
    expect(promptOf(readSettled({ text: "text", quotes }))).toEqual({
      parts: [...quotes.map((item) => ({ quote: item })), { text: "text" }],
    });
  });
});

describe("messages and prompts", () => {
  const one = quoteChip(quote("one"), "quote-0");
  const literal = quoteChip(quote("[Quote 1]\n\n🧭", { comment: "[Quote 2]" }), "quote-1");

  test.each([
    { message: [] },
    { message: ["[Quote 1]"] },
    { message: [one, literal, "Compare [Quote 2] and [Quote 1]."] },
    { message: ["\n\n", one, "\n\n[Quote 1]\n\n", literal, literal, "👩‍👩‍👧"] },
    { message: ["Replace ", one, " with ", literal] },
    { message: ["  ", one, " "] },
  ])("carry $message both ways", ({ message }) => {
    const prompt = promptOf(message);
    expect(promptOf(messageOf(prompt))).toEqual(prompt);
    expect(promptOf(readSettled(JSON.parse(JSON.stringify(prompt))))).toEqual(prompt);
    expect(messageOf(prompt).map((part) => (typeof part === "string" ? part : part.label))).toEqual(
      message.map((part) => (typeof part === "string" ? part : part.label)),
    );
  });

  test("drops empty text and joins neighbours", () => {
    expect(promptOf(["", "a", "", "b", one, "", literal])).toEqual({
      parts: [{ text: "ab" }, { quote: one.quote }, { quote: literal.quote }],
    });
  });

  test("summarizes prompts without reference tokens", () => {
    expect(summaryOf(promptOf([one, " ", "Compare both."]))).toBe("Compare both.");
    expect(summaryOf(promptOf(["Replace ", one, "\nnow"]))).toBe("Replace “one”\nnow");
    expect(summaryOf(promptOf([literal]))).toBe("[Quote 2]");
    expect(proseOf(promptOf([literal]))).toBe("");
  });

  test("separates joined messages only when both have content", () => {
    expect(followedBy(["a", one], ["b"])).toEqual(["a", one, "\n\nb"]);
    expect(followedBy([], ["b"])).toEqual(["b"]);
    expect(followedBy(["a"], [])).toEqual(["a"]);
  });

  test("ignores comments in the layout", () => {
    expect(layoutOf(withComment(["a", one], one.id, "why?"))).toBe(layoutOf(["a", one]));
    expect(layoutOf(["a", one])).not.toBe(layoutOf([one, "a"]));
  });
});

describe("composed messages", () => {
  const first = quoteChip(quote("one"), "a");
  const second = quoteChip(quote("two"), "b");

  test("adds a citation beside existing ones", () => {
    expect(withChip(withChip(["text"], first), second)).toEqual(["text", first, second]);
  });

  test("comments on one citation only", () => {
    const [changed, kept] = withComment([first, second], "a", "why?");
    expect(changed).toMatchObject({ id: "a", quote: { comment: "why?" } });
    expect(kept).toBe(second);
  });

  test("joins the text around a removed citation", () => {
    expect(withoutChip(["before ", first, "after"], "a")).toEqual(["before after"]);
  });

  test("submits text and quotes in order", () => {
    const message = [first, " compare ", second];
    expect(promptOf(message)).toEqual({
      parts: [{ quote: first.quote }, { text: " compare " }, { quote: second.quote }],
    });
    expect(messageText(message)).toBe("one compare two");
    expect(isSubmittable([first])).toBe(true);
    expect(isSubmittable(["  \n"])).toBe(false);
    expect(isSubmittable([])).toBe(false);
  });
});
