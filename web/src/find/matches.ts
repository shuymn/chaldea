import type { Span } from "../cite/text";

const separator = "\u0000";

export type Passage = { text: string; block: unknown };

export function joinPassages(passages: readonly Passage[]): { text: string; starts: number[] } {
  const starts: number[] = [];
  let text = "";
  let block: unknown;
  for (const [index, passage] of passages.entries()) {
    if (index > 0 && passage.block !== block) {
      text += separator;
    }
    block = passage.block;
    starts.push(text.length);
    text += passage.text;
  }
  return { text, starts };
}

export function findSpans(text: string, query: string): Span[] {
  const words = query.split(/\s+/).map((word) => word.replaceAll(/[$()*+./?[\\\]^{|}]/g, "\\$&"));
  const pattern = words.join(String.raw`\s+`);
  if (query.trim() === "") {
    return [];
  }
  return [...text.matchAll(new RegExp(pattern, "giu"))].map(({ 0: found, index }) => ({
    start: index,
    end: index + found.length,
  }));
}

export const stepIndex = (index: number, count: number, direction: 1 | -1): number =>
  count === 0
    ? 0
    : ((Math.max(index, direction === 1 ? 0 : 1) - 1 + direction + count) % count) + 1;
