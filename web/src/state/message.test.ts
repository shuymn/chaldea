import { describe, expect, test } from "vitest";

import {
  isSubmittable,
  layoutOf,
  mergeRestored,
  messageText,
  promptOf,
  quoteChip,
  readMessage,
  withChip,
  withComment,
  withoutChip,
} from "./message";
import type { Quote } from "./protocol";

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

  test("reads the draft that a stopped queue returns", () => {
    const restored = [
      "typed\n\none\n\n",
      { id: "x", label: "Answer", quote: quote("text", { title: "Answer" }) },
      "two",
    ];
    const message = readMessage(restored);
    expect(message).toBe(restored);
    expect(promptOf(message)).toEqual({
      text: "typed\n\none\n\n[Quote 1]two",
      quotes: [quote("text", { title: "Answer" })],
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

  test("turns a prompt into quotes followed by its text", () => {
    const quotes = [quote("one"), quote("two")];
    expect(promptOf(readMessage({ text: "text", quotes }))).toEqual({ text: "text", quotes });
  });
});

describe("quote positions", () => {
  const one = quoteChip(quote("one"), "quote-0");
  const two = quoteChip(quote("two"), "quote-1");
  const quotes = [one.quote, two.quote];

  test.each([
    { message: [one], text: "" },
    { message: [one, " ", two, "\nCompare both."], text: "Compare both." },
    { message: ["Replace ", one, " with ", two], text: "Replace [Quote 1] with [Quote 2]" },
    { message: ["  ", one, "Replace ", two], text: "[Quote 1]Replace [Quote 2]" },
    { message: ["Explain ", one], text: "Explain [Quote 1]" },
  ])("writes $text", ({ message, text }) => {
    const prompt = promptOf(message);
    expect(prompt).toEqual({ text, quotes: quotes.slice(0, prompt.quotes.length) });
    expect(promptOf(readMessage(prompt))).toEqual(prompt);
  });

  test("restores citations where they were written", () => {
    const message = ["Replace ", one, " with ", two, "."];
    expect(readMessage(promptOf(message))).toEqual(message);
  });

  test("keeps unknown and repeated references as text", () => {
    const text = "[Quote 2] or [Quote 2], not [Quote 3] or [Quote 0]";
    expect(readMessage({ text, quotes })).toEqual([
      one,
      two,
      " or [Quote 2], not [Quote 3] or [Quote 0]",
    ]);
    expect(readMessage({ text: "[Quote 1]" })).toEqual(["[Quote 1]"]);
  });

  test("ignores comments in the layout", () => {
    expect(layoutOf(withComment(["a", one], one.id, "why?"))).toBe(layoutOf(["a", one]));
    expect(layoutOf(["a", one])).not.toBe(layoutOf([one, "a"]));
  });
});

describe("returned queues", () => {
  const chip = quoteChip(quote("one"), "a");

  test.each([
    { saved: undefined, local: ["typing"], merged: ["queued\ntyping"], restored: ["queued"] },
    { saved: ["ty"], local: ["typing"], merged: ["queued\ntyping"], restored: ["ty\n\nqueued"] },
    { saved: ["ty"], local: ["ty"], merged: ["ty\n\nqueued"], restored: ["ty\n\nqueued"] },
    { saved: ["ty"], local: null, merged: ["queued"], restored: ["ty\n\nqueued"] },
    {
      saved: ["see ", chip],
      local: ["see ", chip, " now"],
      merged: ["queued\nsee ", chip, " now"],
      restored: ["see ", chip, "\n\nqueued"],
    },
    {
      saved: ["ty"],
      local: ["typing"],
      merged: [chip, "queued\ntyping"],
      restored: ["ty\n\n", chip, "queued"],
    },
    {
      saved: [chip],
      local: withComment([chip], "a", "why?"),
      merged: ["queued\n", ...withComment([chip], "a", "why?")],
      restored: [chip, "\n\nqueued"],
    },
    { saved: ["old"], local: ["typing"], merged: ["queued\ntyping"], restored: ["queued"] },
  ])("joins $restored with $local over $saved", ({ saved, local, merged, restored }) => {
    expect(mergeRestored(restored, saved, local)).toEqual(merged);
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

  test("submits text and quotes apart", () => {
    const message = [first, " compare ", second];
    expect(promptOf(message)).toEqual({
      text: "[Quote 1] compare [Quote 2]",
      quotes: [first.quote, second.quote],
    });
    expect(messageText(message)).toBe("one compare two");
    expect(isSubmittable([first])).toBe(true);
    expect(isSubmittable(["  \n"])).toBe(false);
    expect(isSubmittable([])).toBe(false);
  });
});
