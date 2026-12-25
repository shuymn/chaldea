import { describe, expect, test } from "vitest";

import {
  isSubmittable,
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
      text: "typed\n\none\n\ntwo",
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
    expect(promptOf(message)).toEqual({ text: "compare", quotes: [first.quote, second.quote] });
    expect(messageText(message)).toBe("one compare two");
    expect(isSubmittable([first])).toBe(true);
    expect(isSubmittable(["  \n"])).toBe(false);
    expect(isSubmittable([])).toBe(false);
  });
});
