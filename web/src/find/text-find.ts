import { pieceOf, textNodes } from "../cite/text";
import type { Direction, FindEngine, FindResult } from "./finder";
import type { FindHighlights } from "./highlights";
import { findSpans, joinPassages, stepIndex } from "./matches";

const refreshDelay = 60;
const paintedAround = 1000;
const barClearance = 48;

export type TextFindOptions = {
  highlights: FindHighlights<AbstractRange>;
  onChange: (result: FindResult) => void;
};
export type TextScope = {
  root: HTMLElement | null;
  viewport: HTMLElement | null;
  prepare?: ((query: string) => void) | undefined;
  beforeReveal?: (() => void) | undefined;
};

const samePlace = (a: AbstractRange, b: AbstractRange): boolean =>
  a.startContainer === b.startContainer && a.startOffset === b.startOffset;

function rangesOf(root: HTMLElement, query: string): StaticRange[] {
  const nodes = textNodes(root);
  const pieces = nodes.map(pieceOf);
  const { text, starts } = joinPassages(pieces.map(({ data, block }) => ({ text: data, block })));
  let node = 0;
  const seek = (offset: number, end: boolean) => {
    while (node + 1 < nodes.length && starts[node + 1]! + Number(end) <= offset) {
      node++;
    }
    return { container: nodes[node]!, offset: offset - starts[node]! };
  };
  return findSpans(text, query).map((span) => {
    const start = seek(span.start, false);
    const end = seek(span.end, true);
    return new StaticRange({
      startContainer: start.container,
      startOffset: start.offset,
      endContainer: end.container,
      endOffset: end.offset,
    });
  });
}

const within = (node: Node, offset: number) => Math.min(offset, (node as Text).length);

function liveRange({ startContainer, startOffset, endContainer, endOffset }: AbstractRange): Range {
  const range = document.createRange();
  range.setStart(startContainer, within(startContainer, startOffset));
  range.setEnd(endContainer, within(endContainer, endOffset));
  return range;
}

function startsAtOrAfter(origin: AbstractRange): (match: StaticRange) => boolean {
  const from = liveRange(origin);
  return (match) => liveRange(match).compareBoundaryPoints(Range.START_TO_START, from) >= 0;
}

export class TextFind implements FindEngine {
  readonly #options: TextFindOptions;
  readonly #observer = new MutationObserver(() => this.changed());
  #scope: TextScope = { root: null, viewport: null };
  #query = "";
  #matches: readonly StaticRange[] = [];
  #index = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: TextFindOptions) {
    this.#options = options;
  }

  attach(scope: TextScope): void {
    this.#scope = scope;
  }

  get active(): boolean {
    return this.#query !== "";
  }

  get matches(): readonly AbstractRange[] {
    return this.#matches;
  }

  search(query: string): void {
    this.#query = query.trim() === "" ? "" : query;
    const { root, prepare } = this.#scope;
    if (!this.active || !root) {
      this.close();
      return;
    }
    const previous = this.#matches[this.#index - 1];
    prepare?.(query);
    this.#observer.observe(root, { childList: true, characterData: true, subtree: true });
    this.#matches = rangesOf(root, query);
    this.#index = this.#first(
      previous?.startContainer.isConnected ? startsAtOrAfter(previous) : this.#isBelowTop(),
    );
    this.#publish();
    this.#reveal();
  }

  step(direction: Direction): void {
    if (this.#timer !== undefined) {
      this.#refresh();
    }
    if (this.active) {
      this.#index = stepIndex(this.#index, this.#matches.length, direction);
      this.#publish();
      this.#reveal();
    }
  }

  changed(): void {
    if (this.active) {
      this.#cancel();
      this.#timer = setTimeout(() => this.#refresh(), refreshDelay);
    }
  }

  #refresh(): void {
    this.#cancel();
    const { root, prepare } = this.#scope;
    if (!this.active || !root) {
      return;
    }
    const current = this.#matches[this.#index - 1];
    prepare?.(this.#query);
    this.#matches = rangesOf(root, this.#query);
    const kept = current ? this.#matches.findIndex((match) => samePlace(match, current)) + 1 : 0;
    this.#index =
      kept ||
      Math.min(Math.max(this.#index, Number(this.#matches.length > 0)), this.#matches.length);
    this.#publish();
  }

  close(): void {
    this.#cancel();
    this.#observer.disconnect();
    this.#query = "";
    this.#matches = [];
    this.#index = 0;
    this.#options.highlights.clear(this);
    this.#options.onChange({ count: 0, index: 0 });
  }

  #cancel(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #publish(): void {
    const { highlights, onChange } = this.#options;
    const current = this.#index - 1;
    const from = Math.max(0, current - paintedAround);
    highlights.show(
      this,
      this.#matches.slice(from, current + paintedAround),
      this.#matches[current] ?? null,
    );
    onChange({ count: this.#matches.length, index: this.#index });
  }

  #isBelowTop(): (match: StaticRange) => boolean {
    const top = this.#scope.viewport?.getBoundingClientRect().top ?? 0;
    return (match) => liveRange(match).getBoundingClientRect().bottom > top;
  }

  #first(qualifies: (match: StaticRange) => boolean): number {
    let [low, high] = [0, this.#matches.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (qualifies(this.#matches[middle]!)) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    return Math.min(low + 1, this.#matches.length);
  }

  #reveal(): void {
    const match = this.#matches[this.#index - 1];
    const element = match?.startContainer.parentElement;
    const { viewport, beforeReveal } = this.#scope;
    if (!match || !element || !viewport) {
      return;
    }
    beforeReveal?.();
    const range = liveRange(match);
    const bounds = viewport.getBoundingClientRect();
    const { top, bottom } = range.getBoundingClientRect();
    if (top < bounds.top + barClearance || bottom > bounds.bottom) {
      const middle = (bounds.top + bounds.bottom) / 2;
      viewport.scrollBy({ top: (top + bottom) / 2 - middle, behavior: "instant" });
    }
    const { left, right } = range.getBoundingClientRect();
    if (left < bounds.left || right > bounds.right) {
      element.scrollIntoView({ block: "nearest", inline: "center", behavior: "instant" });
    }
  }
}
