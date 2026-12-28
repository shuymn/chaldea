import type { ComposerValue } from "@earendil-works/elanor-react";

import { isAttachment, isQuote, normalized, readPrompt } from "./prompt";
import type {
  Attachment,
  AttachmentChip,
  MessageChip,
  Prompt,
  PromptPart,
  Quote,
  QuoteChip,
  UploadChip,
} from "./protocol";

export type Message = ComposerValue<MessageChip>;
export type SettledMessage = ComposerValue<QuoteChip | AttachmentChip>;
type Segment = Message[number];

function readSegment(value: unknown): Segment {
  if (typeof value === "string") {
    return value;
  }
  const { id, label, quote, attachment, uploadId } = (value ?? {}) as Record<string, unknown>;
  if (typeof label !== "string") {
    return "";
  }
  const usable = isQuote(quote) || isAttachment(attachment) || typeof uploadId === "string";
  return typeof id === "string" && usable ? (value as MessageChip) : label;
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

export function messageOf({ parts }: Prompt, chipPrefix = "quote"): SettledMessage {
  return parts.map((part, index) => {
    const id = `${chipPrefix}-${index}`;
    if ("quote" in part) {
      return quoteChip(part.quote, id);
    }
    return "attachment" in part ? attachmentChip(part.attachment, id) : part.text;
  });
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

const attachmentChip = (attachment: Attachment, id: string): AttachmentChip => ({
  id,
  label: attachment.name,
  attachment,
});

export function chipsOf(message: Message): MessageChip[] {
  return message.filter((segment) => typeof segment !== "string");
}

export function quoteChipsOf(message: Message): QuoteChip[] {
  return chipsOf(message).filter((chip) => "quote" in chip);
}

const isUpload = (segment: Segment): segment is UploadChip =>
  typeof segment !== "string" && "uploadId" in segment;

export function isSettled(message: Message): message is SettledMessage {
  return !message.some(isUpload);
}

export function withLanded(
  message: Message,
  landed: { get: (uploadId: string) => Attachment | undefined },
): Message {
  const settled = message.map((segment) => {
    const attachment = isUpload(segment) ? landed.get(segment.uploadId) : undefined;
    return attachment && typeof segment !== "string"
      ? attachmentChip(attachment, segment.id)
      : segment;
  });
  return settled.some((segment, index) => segment !== message[index]) ? settled : message;
}

export function mapDraft(draft: unknown, change: (message: Message) => Message): unknown {
  if (Array.isArray(draft)) {
    return change(readMessage(draft));
  }
  if (typeof draft !== "object" || draft === null || !("message" in draft)) {
    return draft;
  }
  const message = Array.isArray(draft.message) ? change(readMessage(draft.message)) : draft.message;
  return message === draft.message ? draft : { ...draft, message };
}

export function storedDraft(draft: unknown): unknown {
  const stored = mapDraft(draft, (message) =>
    isSettled(message) ? message : join(message.filter((segment) => !isUpload(segment))),
  );
  return Array.isArray(stored) && stored.length === 0 ? null : stored;
}

export function hasUploads(draft: unknown): boolean {
  let found = false;
  mapDraft(draft, (message) => {
    found = !isSettled(message);
    return message;
  });
  return found;
}

export function messageText(message: Message): string {
  return message
    .map((segment) => {
      if (typeof segment === "string") {
        return segment;
      }
      return "quote" in segment ? segment.quote.excerpt : segment.label;
    })
    .join("");
}

export function promptOf(message: SettledMessage): Prompt {
  return normalized(
    message.map((segment): PromptPart => {
      if (typeof segment === "string") {
        return { text: segment };
      }
      return "quote" in segment ? { quote: segment.quote } : { attachment: segment.attachment };
    }),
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
    typeof segment !== "string" && "quote" in segment && segment.id === chipId
      ? { ...segment, quote: { ...segment.quote, comment } }
      : segment,
  );
}

export function withoutChip(message: Message, chipId: string): Message {
  return join(message.filter((segment) => typeof segment === "string" || segment.id !== chipId));
}
