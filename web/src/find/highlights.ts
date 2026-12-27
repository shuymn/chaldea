import { painterOf, repaint, type Painter } from "../cite/highlight";

type Collapsible = { readonly collapsed: boolean };
type Found<R> = { matches: readonly R[]; current: R | null };

export class FindHighlights<R extends Collapsible> {
  readonly #matches: Painter<R>;
  readonly #current: Painter<R>;
  readonly #found = new Map<object, Found<R>>();

  constructor(matches: Painter<R>, current: Painter<R>) {
    this.#matches = matches;
    this.#current = current;
  }

  show(owner: object, matches: readonly R[], current: R | null): void {
    this.#found.set(owner, { matches, current });
    this.#paint();
  }

  clear(owner: object): void {
    if (this.#found.delete(owner)) {
      this.#paint();
    }
  }

  #paint(): void {
    const found = [...this.#found.values()];
    repaint(
      this.#matches,
      found.flatMap(({ matches }) => matches),
    );
    repaint(
      this.#current,
      found.flatMap(({ current }) => current ?? []),
    );
  }
}

export const documentHighlights = (document: Document) =>
  new FindHighlights<AbstractRange>(
    painterOf(document, "find", 1),
    painterOf(document, "find-current", 2),
  );
