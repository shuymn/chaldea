import type { ComposerValue } from "@earendil-works/elanor-react";

import type { Prompt, Quote, QuoteChip } from "./protocol";

export type Message = ComposerValue<QuoteChip>;
type Segment = Message[number];

const quoteReference = /\[Quote ([1-9]\d{0,5})\]/g;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function isQuote(value: unknown): value is Quote {
  return (
    isRecord(value) &&
    [value.sourceId, value.kind, value.title, value.excerpt, value.comment].every(
      (field) => typeof field === "string",
    ) &&
    Number.isInteger(value.startOffset) &&
    Number.isInteger(value.endOffset)
  );
}

function readSegment(value: unknown): Segment {
  if (typeof value === "string") {
    return value;
  }
  if (!isRecord(value) || typeof value.label !== "string") {
    return "";
  }
  return typeof value.id === "string" && isQuote(value.quote) ? (value as QuoteChip) : value.label;
}

function join(segments: readonly Segment[]): Message {
  const joined: Segment[] = [];
  for (const segment of segments) {
    const last = joined.at(-1);
    if (typeof segment === "string" && typeof last === "string") {
      joined[joined.length - 1] = last + segment;
    } else if (segment !== "") {
      joined.push(segment);
    }
  }
  return joined;
}

function withInlineChips(text: string, chips: readonly QuoteChip[]): Segment[] {
  const placed = new Set<QuoteChip>();
  const inline: Segment[] = [];
  let written = 0;
  for (const { 0: reference, 1: position, index } of text.matchAll(quoteReference)) {
    const chip = chips[Number(position) - 1];
    if (chip && !placed.has(chip)) {
      placed.add(chip);
      inline.push(text.slice(written, index), chip);
      written = index + reference.length;
    }
  }
  return [...chips.filter((chip) => !placed.has(chip)), ...inline, text.slice(written)];
}

export function readMessage(draft: unknown): Message {
  if (typeof draft === "string") {
    return join([draft]);
  }
  if (Array.isArray(draft)) {
    const segments = draft.map(readSegment);
    return segments.every((segment, index) => segment === draft[index]) ? draft : join(segments);
  }
  if (isRecord(draft) && typeof draft.text === "string") {
    const quotes = Array.isArray(draft.quotes) ? draft.quotes.filter(isQuote) : [];
    const chips = quotes.map((quote, index) => quoteChip(quote, `quote-${index}`));
    return join(withInlineChips(draft.text, chips));
  }
  return [];
}

export function sessionDraftKey(sessionId: string): string {
  return `session:${sessionId}`;
}

export function quoteChip(quote: Quote, id: string = crypto.randomUUID()): QuoteChip {
  return { id, label: quote.title || (quote.excerpt.split("\n")[0] ?? ""), quote };
}

export function chipsOf(message: Message): QuoteChip[] {
  return message.filter((segment) => typeof segment !== "string");
}

export function messageText(message: Message): string {
  return message
    .map((segment) => (typeof segment === "string" ? segment : segment.quote.excerpt))
    .join("");
}

export function promptOf(message: Message): Required<Prompt> {
  const chips = chipsOf(message);
  const inline = message
    .slice(
      0,
      message.findLastIndex((segment) => typeof segment !== "string"),
    )
    .some((segment) => typeof segment === "string" && segment.trim() !== "");
  const reference = (chip: QuoteChip) => (inline ? `[Quote ${chips.indexOf(chip) + 1}]` : "");
  return {
    text: message
      .map((segment) => (typeof segment === "string" ? segment : reference(segment)))
      .join("")
      .trim(),
    quotes: chips.map(({ quote }) => quote),
  };
}

export function isSubmittable(message: Message): boolean {
  const { text, quotes } = promptOf(message);
  return text !== "" || quotes.length > 0;
}

export function layoutOf(message: Message): string {
  return JSON.stringify(
    message.map((segment) => (typeof segment === "string" ? segment : [segment.id])),
  );
}

export function sameDraft(a: unknown, b: unknown): boolean {
  return JSON.stringify(readMessage(a)) === JSON.stringify(readMessage(b));
}

function addedTo(saved: Message, restored: Message): Message {
  const rest: Segment[] = [...restored];
  for (const segment of saved) {
    const next = rest.shift();
    if (typeof segment === "string" && typeof next === "string" && next.startsWith(segment)) {
      rest.unshift(next.slice(segment.length));
    } else if (typeof segment === "string" || typeof next !== "object" || next.id !== segment.id) {
      return restored;
    }
    if (rest[0] === "") {
      rest.shift();
    }
  }
  const [first, ...others] = rest;
  return saved.length > 0 && typeof first === "string"
    ? join([first.replace(/^\n\n/, ""), ...others])
    : rest;
}

export function mergeRestored(restored: unknown, saved: unknown, local: unknown): Message {
  if (sameDraft(local, saved)) {
    return readMessage(restored);
  }
  const written = readMessage(local);
  const returned = addedTo(readMessage(saved), readMessage(restored));
  return written.length === 0 || returned.length === 0
    ? [...returned, ...written]
    : join([...returned, "\n", ...written]);
}

export function withChip(message: Message, chip: QuoteChip): Message {
  return [...message, chip];
}

export function withComment(message: Message, chipId: string, comment: string): Message {
  return message.map((segment) =>
    typeof segment !== "string" && segment.id === chipId
      ? { ...segment, quote: { ...segment.quote, comment } }
      : segment,
  );
}

export function withoutChip(message: Message, chipId: string): Message {
  return join(message.filter((segment) => typeof segment === "string" || segment.id !== chipId));
}
