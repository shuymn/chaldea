import type { Attachment, Prompt, PromptPart, Quote } from "./protocol";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export function isCompactCommand({ parts }: Prompt): boolean {
  const text = parts.map((part) => ("text" in part ? part.text : "")).join("");
  return parts.every((part) => "text" in part) && /^\/compact(?:\s|$)/.test(text.trim());
}

export function isQuote(value: unknown): value is Quote {
  return (
    isRecord(value) &&
    [value.sourceId, value.kind, value.title, value.excerpt, value.comment].every(
      (field) => typeof field === "string",
    ) &&
    Number.isInteger(value.startOffset) &&
    Number.isInteger(value.endOffset)
  );
}

export function isAttachment(value: unknown): value is Attachment {
  return (
    isRecord(value) &&
    [value.id, value.name, value.mimeType].every(
      (field) => typeof field === "string" && field !== "",
    ) &&
    Number.isInteger(value.size) &&
    [value.width, value.height].every((edge) => edge === undefined || Number.isInteger(edge))
  );
}

function readPart(value: unknown): PromptPart[] {
  if (!isRecord(value)) {
    return [];
  }
  if (isQuote(value.quote)) {
    return [{ quote: value.quote }];
  }
  if (isAttachment(value.attachment)) {
    return [{ attachment: value.attachment }];
  }
  return typeof value.text === "string" ? [{ text: value.text }] : [];
}

export function normalized(parts: readonly PromptPart[]): Prompt {
  const joined: PromptPart[] = [];
  for (const part of parts) {
    const last = joined.at(-1);
    if (!("text" in part)) {
      joined.push(part);
    } else if (last && "text" in last) {
      joined[joined.length - 1] = { text: last.text + part.text };
    } else if (part.text !== "") {
      joined.push(part);
    }
  }
  return { parts: joined };
}

export function readPrompt(value: unknown): Prompt {
  if (!isRecord(value)) {
    return { parts: [] };
  }
  const { parts, text, quotes } = value;
  if (Array.isArray(parts) && parts.length > 0) {
    return normalized(parts.flatMap(readPart));
  }
  const quoted = Array.isArray(quotes) ? quotes.filter(isQuote).map((quote) => ({ quote })) : [];
  return normalized([...quoted, { text: typeof text === "string" ? text : "" }]);
}

const isBlank = (part: PromptPart) => !("text" in part) || part.text.trim() === "";
const summaryOfQuote = ({ comment, excerpt }: Quote) =>
  (comment.trim() || excerpt).replaceAll(/\s+/g, " ").trim();

const nameOf = ({ name }: Attachment) => name.replaceAll(/\s+/g, " ").trim();

function inlineText(part: PromptPart): string {
  if ("quote" in part) {
    return `“${summaryOfQuote(part.quote)}”`;
  }
  return "attachment" in part ? `[${nameOf(part.attachment)}]` : part.text;
}

export function proseOf({ parts }: Prompt): string {
  const start = parts.findIndex((part) => !isBlank(part));
  return start < 0 ? "" : parts.slice(start).map(inlineText).join("").trim();
}

export function copiedText({ parts }: Prompt): string {
  return parts.map(inlineText).join("").trim();
}

export function quotesOf({ parts }: Prompt): Quote[] {
  return parts.flatMap((part) => ("quote" in part ? [part.quote] : []));
}

export function attachmentsOf({ parts }: Prompt): Attachment[] {
  return parts.flatMap((part) => ("attachment" in part ? [part.attachment] : []));
}

export function summaryOf(prompt: Prompt): string {
  const [quote] = quotesOf(prompt);
  const [attachment] = attachmentsOf(prompt);
  return (
    proseOf(prompt) ||
    (quote ? summaryOfQuote(quote) : "") ||
    (attachment ? nameOf(attachment) : "")
  );
}
