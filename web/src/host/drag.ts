import {
  createContext,
  use,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { contains, dropAt, hasMoved, type DropCandidate } from "../state/drag";
import type { LeafExtent, Rect } from "../state/splits";
import type { Placement } from "../state/workbench";

export type DragItem = {
  label: string;
  icon: ReactNode;
  among: { slots: LeafExtent } | { panesOf: string | null };
  accepts: (placement: Placement) => boolean;
  drop: (placement: Placement) => void;
};
export type DragTarget = Placement & { rect: Rect };
export type DragState = { item: DragItem; x: number; y: number; target: DragTarget | null };
type Leaving = { popup: Element | null; onLeave: () => void };

export const slotKey = (sessionId: string | null) => sessionId ?? "";

const covered = "[inert], [data-covered], [data-hidden]";

function candidatesFor({ among }: DragItem): DropCandidate[] {
  const selector =
    "slots" in among
      ? "[data-slot]"
      : `[data-slot-session="${CSS.escape(slotKey(among.panesOf))}"] [data-pane]`;
  return [...document.querySelectorAll<HTMLElement>(selector)]
    .filter((element) => !element.closest(covered))
    .map((element) => {
      const { slot, pane } = element.dataset;
      const id = slot ?? pane ?? "";
      const band = pane === undefined ? null : element.querySelector(".band");
      return {
        id,
        rect: element.getBoundingClientRect(),
        centerAbove: band?.getBoundingClientRect().height ?? 0,
        ...("slots" in among && { extent: (axis) => among.slots(id, axis) }),
      };
    });
}

function swallow(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

function suppressClick(): void {
  window.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", swallow, { capture: true }));
}

export class DragCoordinator {
  #state: DragState | null = null;
  readonly #listeners = new Set<() => void>();

  readonly getState = (): DragState | null => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  source(describe: () => DragItem, leaving?: Leaving) {
    return {
      onPointerDown: (event: ReactPointerEvent) => this.#press(event, describe, leaving),
      onDragStart: (event: ReactMouseEvent) => event.preventDefault(),
    };
  }

  #press(event: ReactPointerEvent, describe: () => DragItem, leaving?: Leaving): void {
    const { pointerId, clientX: x, clientY: y, button, ctrlKey, target } = event;
    const control = target instanceof Element && target.closest("input, [data-drag-exempt]");
    if (button !== 0 || ctrlKey || control || event.pointerType === "touch") {
      return;
    }
    const root = document.documentElement;
    const press = new AbortController();
    const listen = <K extends keyof WindowEventMap>(
      type: K,
      listener: (event: WindowEventMap[K]) => void,
    ) => window.addEventListener(type, listener, { capture: true, signal: press.signal });
    const end = () => {
      press.abort();
      if (this.#state) {
        suppressClick();
        delete root.dataset.dragging;
        if (root.hasPointerCapture(pointerId)) {
          root.releasePointerCapture(pointerId);
        }
        this.#change(null);
      }
    };
    const start = (): DragItem => {
      const item = describe();
      root.setPointerCapture(pointerId);
      root.dataset.dragging = "true";
      document.getSelection()?.removeAllRanges();
      leaving?.onLeave();
      return item;
    };
    listen("pointermove", (moved) => {
      if (moved.pointerId !== pointerId) {
        return;
      }
      const point = { x: moved.clientX, y: moved.clientY };
      if (!this.#state) {
        const popup = leaving?.popup?.getBoundingClientRect();
        if (!hasMoved({ x, y }, point) || (popup && contains(popup, point))) {
          return;
        }
      }
      const item = this.#state?.item ?? start();
      const hit = dropAt(candidatesFor(item), point);
      this.#change({ item, ...point, target: hit && item.accepts(hit) ? hit : null });
    });
    listen("pointerup", (released) => {
      if (released.pointerId === pointerId) {
        const dropped = this.#state;
        end();
        if (dropped?.target) {
          const { id, zone } = dropped.target;
          dropped.item.drop({ id, zone });
        }
      }
    });
    listen("pointercancel", (cancelled) => cancelled.pointerId === pointerId && end());
    listen("blur", (blurred) => blurred.target === window && end());
    listen("keydown", (pressed) => {
      if (pressed.key === "Escape" && this.#state) {
        pressed.preventDefault();
        pressed.stopPropagation();
        end();
        window.addEventListener("pointerup", suppressClick, { capture: true, once: true });
      }
    });
  }

  #change(state: DragState | null): void {
    this.#state = state;
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

export const DragContext = createContext<DragCoordinator | null>(null);

export function useDrag(): DragCoordinator {
  const coordinator = use(DragContext);
  if (!coordinator) {
    throw new Error("missing DragContext");
  }
  return coordinator;
}
