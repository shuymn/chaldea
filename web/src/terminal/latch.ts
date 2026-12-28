import type { KeyInput } from "./terminal";

export type Modifier = "ctrl" | "alt";
export type Latched = Readonly<Record<Modifier, boolean>>;

const released: Latched = { ctrl: false, alt: false };
const modifierKeys: ReadonlySet<string> = new Set(["Control", "Alt", "Shift", "Meta", "CapsLock"]);

export function namedKey(name: string): KeyInput {
  return { key: name, code: name, altKey: false, ctrlKey: false, shiftKey: false, repeat: false };
}

export class ModifierLatch {
  #latched = released;
  readonly #listeners = new Set<() => void>();

  readonly getState = (): Latched => this.#latched;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly toggle = (modifier: Modifier): void =>
    this.#change({ ...this.#latched, [modifier]: !this.#latched[modifier] });

  apply(input: KeyInput): KeyInput {
    const { ctrl, alt } = this.#latched;
    if ((!ctrl && !alt) || modifierKeys.has(input.key)) {
      return input;
    }
    this.#change(released);
    const { key, code, altKey, ctrlKey, shiftKey, repeat } = input;
    return { key, code, repeat, shiftKey, altKey: altKey || alt, ctrlKey: ctrlKey || ctrl };
  }

  typed(text: string): KeyInput | null {
    const { ctrl, alt } = this.#latched;
    if ((!ctrl && !alt) || text === "") {
      return null;
    }
    const [first = ""] = text;
    if (text !== first || !/^[ -~]$/.test(first)) {
      this.#change(released);
      return null;
    }
    const key = ctrl ? first.toLowerCase() : first;
    return this.apply({ ...namedKey(key), code: "", shiftKey: key !== key.toLowerCase() });
  }

  #change(latched: Latched): void {
    this.#latched = latched;
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
