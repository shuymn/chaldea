import { useEffect, useLayoutEffect, useRef } from "react";

import { focusPane, isVisible, openTabs, paneOf, tabId } from "../state/workbench";
import { paneRenderer } from "./panes";
import type { SlotRegistry } from "./slots";
import type { OpenWorkbench } from "./workbench";

type PersistentSurfaceHostProps = {
  open: readonly (OpenWorkbench & { id: string; focused: boolean })[];
  slots: SlotRegistry;
  onFocus: (slotId: string) => void;
};

export function PersistentSurfaceHost(props: PersistentSurfaceHostProps) {
  const { open, slots, onFocus } = props;
  const host = useRef<HTMLDivElement>(null);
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
    const container = host.current;
    if (!container) {
      return;
    }
    const projected = [...container.children].flatMap((element) => {
      const surface = element as HTMLElement;
      const slot = slots.get(surface.dataset.surface ?? "");
      return slot && surface.dataset.visible === "true" ? [{ surface, slot }] : [];
    });
    const project = () => {
      const origin = container.getBoundingClientRect();
      for (const { surface, slot } of projected) {
        const { x, y, width, height } = slot.getBoundingClientRect();
        if (width > 0 && height > 0) {
          surface.style.insetInlineStart = `${x - origin.x}px`;
          surface.style.insetBlockStart = `${y - origin.y}px`;
          surface.style.inlineSize = `${width}px`;
          surface.style.blockSize = `${height}px`;
        }
      }
    };
    project();
    const observer = new ResizeObserver(project);
    observer.observe(container);
    for (const { slot } of projected) {
      observer.observe(slot);
    }
    return () => observer.disconnect();
  });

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
      {surfaces.map(({ id, tab, slot: { workbench, focused: slotFocused }, Surface }) => {
        const visible = isVisible(workbench, id);
        const focused = slotFocused && visible && paneOf(workbench, id) === workbench.focusedPaneId;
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
