import { useEffect, useLayoutEffect, useRef } from "react";

import { focusPane, isVisible, openTabs, paneOf, tabId } from "../state/workbench";
import { paneRenderer } from "./panes";
import type { SlotRegistry } from "./slots";
import type { OpenWorkbench } from "./workbench";

class SurfaceProjection {
  readonly #container: HTMLElement;
  readonly #slots: SlotRegistry;
  readonly #observer = new ResizeObserver(() => this.#project());
  #observed: ReadonlySet<HTMLElement> = new Set();

  constructor(container: HTMLElement, slots: SlotRegistry) {
    this.#container = container;
    this.#slots = slots;
    this.#observer.observe(container);
  }

  update(): void {
    const shown = new Set(this.#visible().map(({ slot }) => slot));
    for (const slot of this.#observed.difference(shown)) {
      this.#observer.unobserve(slot);
    }
    for (const slot of shown.difference(this.#observed)) {
      this.#observer.observe(slot);
    }
    this.#observed = shown;
    this.#project();
  }

  disconnect(): void {
    this.#observer.disconnect();
  }

  #visible(): { surface: HTMLElement; slot: HTMLElement }[] {
    return [...this.#container.children].flatMap((element) => {
      const surface = element as HTMLElement;
      const slot = this.#slots.get(surface.dataset.surface ?? "");
      return slot && surface.dataset.visible === "true" ? [{ surface, slot }] : [];
    });
  }

  #project(): void {
    const origin = this.#container.getBoundingClientRect();
    for (const { surface, slot } of this.#visible()) {
      const { x, y, width, height } = slot.getBoundingClientRect();
      if (width > 0 && height > 0) {
        surface.style.insetInlineStart = `${x - origin.x}px`;
        surface.style.insetBlockStart = `${y - origin.y}px`;
        surface.style.inlineSize = `${width}px`;
        surface.style.blockSize = `${height}px`;
      }
    }
  }
}

type PersistentSurfaceHostProps = {
  open: readonly (OpenWorkbench & { id: string; focused: boolean })[];
  slots: SlotRegistry;
  stage?: { slotId: string; tabId: string | null };
  onFocus: (slotId: string) => void;
};

export function PersistentSurfaceHost(props: PersistentSurfaceHostProps) {
  const { open, slots, stage, onFocus } = props;
  const host = useRef<HTMLDivElement>(null);
  const projected = useRef<SurfaceProjection>(null);
  const surfaces = open
    .flatMap((slot) =>
      openTabs(slot.workbench).map((tab) => ({
        id: tabId(tab),
        tab,
        slot,
        Surface: paneRenderer(tab.kind).Surface,
      })),
    )
    .filter(({ Surface }) => Surface !== undefined)
    .toSorted((a, b) => (a.id < b.id ? -1 : 1));

  useLayoutEffect(() => {
    if (host.current) {
      const projection = new SurfaceProjection(host.current, slots);
      projected.current = projection;
      return () => projection.disconnect();
    }
  }, [slots]);

  useLayoutEffect(() => projected.current?.update());

  const focusSurface = (id: string) => {
    const slot = surfaces.find((surface) => surface.id === id)?.slot;
    if (slot) {
      onFocus(slot.id);
      slot.controller.edit((current) =>
        focusPane(current, paneOf(current, id) ?? current.focusedPaneId),
      );
    }
  };

  useEffect(() => {
    const focusFrame = () => {
      const focused = document.activeElement;
      const id = focused instanceof HTMLIFrameElement && focused.closest<HTMLElement>(".surface");
      if (id) {
        focusSurface(id.dataset.surface ?? "");
      }
    };
    window.addEventListener("blur", focusFrame);
    return () => window.removeEventListener("blur", focusFrame);
  });

  return (
    <div className="surface-host" ref={host}>
      {surfaces.map(({ id, tab, slot: { id: slotId, workbench, ...slot }, Surface }) => {
        const visible = stage
          ? stage.slotId === slotId && stage.tabId === id
          : isVisible(workbench, id);
        const focused =
          slot.focused && visible && paneOf(workbench, id) === workbench.focusedPaneId;
        return (
          <div
            key={id}
            className="surface"
            data-surface={id}
            data-visible={visible}
            inert={!visible}
            onFocusCapture={() => focusSurface(id)}
            onPointerDownCapture={() => focusSurface(id)}
          >
            {Surface && <Surface tab={tab} visible={visible} focused={focused} />}
          </div>
        );
      })}
    </div>
  );
}
