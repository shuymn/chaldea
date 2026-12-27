import { onHostEvent } from "./bridge";

export function reflectWindowFocus(): void {
  const focused = window.host?.isWindowFocused?.() ?? document.hasFocus();
  document.documentElement.dataset.windowFocused = String(focused);
}

export function trackWindowFocus(target: Window = window): void {
  target.addEventListener("focus", reflectWindowFocus);
  target.addEventListener("blur", reflectWindowFocus);
  onHostEvent("window-focus", reflectWindowFocus);
}
