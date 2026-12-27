import type { Prompt, PromptPart, Quote } from "./protocol";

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

function readPart(value: unknown): PromptPart[] {
  if (!isRecord(value)) {
    return [];
  }
  if (isQuote(value.quote)) {
    return [{ quote: value.quote }];
  }
  return typeof value.text === "string" ? [{ text: value.text }] : [];
}

export function normalized(parts: readonly PromptPart[]): Prompt {
  const joined: PromptPart[] = [];
  for (const part of parts) {
    const last = joined.at(-1);
    if ("quote" in part) {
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

const isBlank = (part: PromptPart) => "quote" in part || part.text.trim() === "";
const summaryOfQuote = ({ comment, excerpt }: Quote) =>
  (comment.trim() || excerpt).replaceAll(/\s+/g, " ").trim();

export function proseOf({ parts }: Prompt): string {
  const start = parts.findIndex((part) => !isBlank(part));
  return start < 0
    ? ""
    : parts
        .slice(start)
        .map((part) => ("quote" in part ? `“${summaryOfQuote(part.quote)}”` : part.text))
        .join("")
        .trim();
}

export function quotesOf({ parts }: Prompt): Quote[] {
  return parts.flatMap((part) => ("quote" in part ? [part.quote] : []));
}

export function summaryOf(prompt: Prompt): string {
  const [first] = quotesOf(prompt);
  return proseOf(prompt) || (first ? summaryOfQuote(first) : "");
}
