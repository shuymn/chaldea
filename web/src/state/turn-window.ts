import type { Transcript, Turn } from "./transcript";
import type { Prompt } from "./protocol";

export const keepTurns = 12;
export const stepTurns = 10;
export const trimPastTurns = 36;
export const prefetchScreens = 2;
export const urgentScreens = 0.5;

type Order = readonly string[];

export function windowStart(order: Order, first: string | null): number {
  const index = first === null ? -1 : order.indexOf(first);
  return index < 0 ? Math.max(0, order.length - keepTurns) : index;
}

export const extendedStart = (start: number): number => Math.max(0, start - stepTurns);

export function trimmedStart(order: Order, start: number, held: ReadonlySet<string>): number {
  if (order.length - start <= trimPastTurns) {
    return start;
  }
  const firstHeld = order.findIndex((id, index) => index >= start && held.has(id));
  const newest = order.length - keepTurns;
  return firstHeld < 0 ? newest : Math.min(firstHeld, newest);
}

const promptText = (prompt: Prompt | null): string[] =>
  (prompt?.parts ?? []).flatMap((part) => {
    if ("quote" in part) {
      return [part.quote.excerpt];
    }
    return "text" in part ? [part.text] : [];
  });

function textOf({ prompt, segments, plans, artifacts, result }: Turn): string {
  return [
    ...promptText(prompt),
    ...segments.flatMap((segment) => {
      switch (segment.type) {
        case "message":
          return [segment.text];
        case "prompt":
          return promptText(segment.prompt);
        case "notice":
          return [segment.title, segment.description ?? ""];
        case "question":
          return [segment.summary];
        default:
          return [];
      }
    }),
    ...plans.flatMap(({ markdown, entries }) => [
      markdown,
      ...entries.map(({ content }) => content),
    ]),
    ...artifacts.map(({ title }) => title),
    result.error ?? "",
  ].join("\n");
}

const letters = (text: string) => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, "");

export function firstMention(
  { order, turns }: Pick<Transcript, "order" | "turns">,
  query: string,
): string | undefined {
  const wanted = letters(query);
  return order.find((id) => {
    const turn = turns[id];
    if (!turn) {
      return false;
    }
    const text = textOf(turn);
    return wanted === "" ? text.includes(query.trim()) : letters(text).includes(wanted);
  });
}
