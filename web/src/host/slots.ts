import type { RefCallback } from "react";

export class SlotRegistry {
  readonly #elements = new Map<string, HTMLElement>();
  readonly #refs = new Map<string, RefCallback<HTMLElement>>();

  get(id: string): HTMLElement | undefined {
    return this.#elements.get(id);
  }

  ref(id: string): RefCallback<HTMLElement> {
    const existing = this.#refs.get(id);
    if (existing) {
      return existing;
    }
    const attach: RefCallback<HTMLElement> = (element) => {
      if (!element) {
        return;
      }
      this.#elements.set(id, element);
      return () => {
        if (this.#elements.get(id) === element) {
          this.#elements.delete(id);
        }
      };
    };
    this.#refs.set(id, attach);
    return attach;
  }
}
