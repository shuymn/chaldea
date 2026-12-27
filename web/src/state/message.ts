import type { ComposerValue } from "@earendil-works/elanor-react";

import { isQuote, normalized, readPrompt } from "./prompt";
import type { Prompt, Quote, QuoteChip } from "./protocol";

export type Message = ComposerValue<QuoteChip>;
type Segment = Message[number];

function readSegment(value: unknown): Segment {
  if (typeof value === "string") {
    return value;
  }
  const { id, label, quote } = (value ?? {}) as Partial<Record<keyof QuoteChip, unknown>>;
  if (typeof label !== "string") {
    return "";
  }
  return typeof id === "string" && isQuote(quote) ? (value as QuoteChip) : label;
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

export function messageOf({ parts }: Prompt, chipPrefix = "quote"): Message {
  return parts.map((part, index) =>
    "quote" in part ? quoteChip(part.quote, `${chipPrefix}-${index}`) : part.text,
  );
}

export function readMessage(draft: unknown): Message {
  if (typeof draft === "string") {
    return join([draft]);
  }
  if (Array.isArray(draft)) {
    const segments = draft.map(readSegment);
    return segments.every((segment, index) => segment === draft[index]) ? draft : join(segments);
  }
  return messageOf(readPrompt(draft));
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

export function promptOf(message: Message): Prompt {
  return normalized(
    message.map((segment) =>
      typeof segment === "string" ? { text: segment } : { quote: segment.quote },
    ),
  );
}

export function isSubmittable(message: Message): boolean {
  return message.some((segment) => typeof segment !== "string" || segment.trim() !== "");
}

export function followedBy(message: Message, next: Message): Message {
  return message.length === 0 || next.length === 0
    ? [...message, ...next]
    : join([...message, "\n\n", ...next]);
}

export function layoutOf(message: Message): string {
  return JSON.stringify(
    message.map((segment) => (typeof segment === "string" ? segment : [segment.id])),
  );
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
