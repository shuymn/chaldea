import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

let pointerTarget: EventTarget | null = null;
let pressing = false;
let clearTimer: ReturnType<typeof setTimeout> | undefined;
let listeners = 0;

function onPointerDown(event: PointerEvent): void {
  clearTimeout(clearTimer);
  pressing = true;
  pointerTarget = event.target;
}

function onPointerEnd(): void {
  pressing = false;
  clearTimeout(clearTimer);
  clearTimer = setTimeout(() => {
    if (!pressing) {
      pointerTarget = null;
    }
  }, 0);
}

function onKeyDown(): void {
  if (!pressing) {
    clearTimeout(clearTimer);
    pointerTarget = null;
  }
}

function trackOrigin(): () => void {
  if (listeners++ === 0) {
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerEnd, true);
    document.addEventListener("pointercancel", onPointerEnd, true);
    document.addEventListener("keydown", onKeyDown, true);
  }
  return () => {
    if (--listeners === 0) {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerEnd, true);
      document.removeEventListener("pointercancel", onPointerEnd, true);
      document.removeEventListener("keydown", onKeyDown, true);
      clearTimeout(clearTimer);
      pressing = false;
      pointerTarget = null;
    }
  };
}

function takesOwnFocus(element: HTMLElement, node: EventTarget | null): boolean {
  if (
    !(node instanceof Element) ||
    !node.isConnected ||
    node === document.body ||
    node === document.documentElement
  ) {
    return false;
  }
  if (node.closest('.floating, [role="dialog"]')) {
    return true;
  }
  const own = element.closest(".surface, .pane, .stage");
  const focusedPane = document.querySelector(".pane[data-focused]");
  if (!own?.contains(node) && !focusedPane?.contains(node)) {
    return false;
  }
  if (node.closest(".pane-launcher")) {
    return false;
  }
  if (node.closest(".band")) {
    return node.closest("button, a, input, [tabindex]") !== null;
  }
  return true;
}

export function usePaneFocus(
  focused: boolean,
  target: RefObject<HTMLElement | null>,
  focus: () => void,
): void {
  const latestFocus = useRef(focus);
  useLayoutEffect(() => {
    latestFocus.current = focus;
  });
  useLayoutEffect(trackOrigin, []);
  useEffect(() => {
    const element = target.current;
    if (
      focused &&
      element &&
      !takesOwnFocus(element, pointerTarget) &&
      !takesOwnFocus(element, document.activeElement)
    ) {
      latestFocus.current();
    }
  }, [focused, target]);
}
