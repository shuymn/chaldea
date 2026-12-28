import type { FindCommand } from "../find/finder";

const isMac = /^(?:Mac|iP)/.test(globalThis.navigator?.platform ?? "");

type Modifiers = Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">;

export function holdsMod(event: Modifiers, mac = isMac): boolean {
  const { metaKey, ctrlKey, shiftKey, altKey } = event;
  const [mod, other] = mac ? [metaKey, ctrlKey] : [ctrlKey, metaKey];
  return mod && !other && !shiftKey && !altKey;
}

type PlainPasteKey = Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "shiftKey" | "key" | "code">;

export function isPlainPaste(event: PlainPasteKey, mac = isMac): boolean {
  const { metaKey, ctrlKey, shiftKey, key, code } = event;
  return (mac ? metaKey : ctrlKey) && shiftKey && (key.toLowerCase() === "v" || code === "KeyV");
}

const findCommands: Readonly<Record<string, FindCommand>> = {
  f: "find",
  g: "find-next",
  G: "find-previous",
  e: "use-selection-for-find",
};

type KeyPress = Modifiers & Pick<KeyboardEvent, "key" | "target">;

const inTerminal = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest(".terminal") !== null;

export function findCommandOf(
  event: KeyPress,
  mac = isMac,
  terminal = inTerminal(event.target),
): FindCommand | undefined {
  const { key, metaKey, ctrlKey, shiftKey, altKey } = event;
  const letter = key.toLowerCase();
  if (altKey || metaKey === ctrlKey || (ctrlKey && mac)) {
    return undefined;
  }
  if (ctrlKey && terminal) {
    return shiftKey && letter === "f" ? "find" : undefined;
  }
  if (ctrlKey && letter === "e") {
    return undefined;
  }
  return findCommands[shiftKey ? letter.toUpperCase() : letter];
}
