const isMac = /^(?:Mac|iP)/.test(globalThis.navigator?.platform ?? "");

type Modifiers = Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">;

export function holdsMod(event: Modifiers, mac = isMac): boolean {
  const { metaKey, ctrlKey, shiftKey, altKey } = event;
  const [mod, other] = mac ? [metaKey, ctrlKey] : [ctrlKey, metaKey];
  return mod && !other && !shiftKey && !altKey;
}
