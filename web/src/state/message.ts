import type { ComposerValue } from "@earendil-works/elanor-react";

import type { Prompt, Quote, QuoteChip } from "./protocol";

export type Message = ComposerValue<QuoteChip>;
type Segment = Message[number];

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
    return join([...quotes.map((quote, index) => quoteChip(quote, `quote-${index}`)), draft.text]);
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
  return {
    text: message
      .filter((segment) => typeof segment === "string")
      .join("")
      .trim(),
    quotes: chipsOf(message).map(({ quote }) => quote),
  };
}

export function isSubmittable(message: Message): boolean {
  const { text, quotes } = promptOf(message);
  return text !== "" || quotes.length > 0;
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
