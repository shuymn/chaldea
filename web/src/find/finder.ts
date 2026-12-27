import { createContext, use } from "react";

import { documentHighlights } from "./highlights";

export type FindCommand = "find" | "find-next" | "find-previous" | "use-selection-for-find";
export type Direction = 1 | -1;
export type FindResult = { count: number; index: number };
export type FindEngine = {
  search(query: string): void;
  step(direction: Direction): void;
  close(): void;
};
export type FindTarget = {
  open(query?: string): void;
  step(direction: Direction): void;
  selectedText(): string;
};

export const nothingFound: FindResult = { count: 0, index: 0 };

const firstLine = (text: string): string => text.trim().split("\n", 1)[0]?.trimEnd() ?? "";

export class Finder {
  readonly highlights = documentHighlights(document);
  readonly #targets: FindTarget[] = [];

  activate(target: FindTarget): () => void {
    this.#targets.push(target);
    return () => {
      this.#targets.splice(this.#targets.indexOf(target), 1);
    };
  }

  run(command: FindCommand): void {
    const target = this.#targets.at(-1);
    switch (command) {
      case "find":
        target?.open();
        return;
      case "use-selection-for-find":
        target?.open(firstLine(target.selectedText()) || undefined);
        return;
      default:
        target?.step(command === "find-next" ? 1 : -1);
    }
  }
}

export const FinderContext = createContext<Finder | null>(null);

export function useFinder(): Finder {
  const finder = use(FinderContext);
  if (!finder) {
    throw new Error("missing FinderContext");
  }
  return finder;
}
