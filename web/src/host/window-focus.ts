export function reflectWindowFocus(): void {
  document.documentElement.dataset.windowFocused = String(document.hasFocus());
}

export function trackWindowFocus(target: Window = window): void {
  target.addEventListener("focus", reflectWindowFocus);
  target.addEventListener("blur", reflectWindowFocus);
}
