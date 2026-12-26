import { useSyncExternalStore, type CSSProperties } from "react";
import { createPortal } from "react-dom";

import { useDrag } from "../host/drag";
import { previewOf } from "../state/drag";
import type { Zone } from "../state/workbench";

const hints: Record<Zone, string> = {
  left: "Split left",
  right: "Split right",
  top: "Split up",
  bottom: "Split down",
  center: "Open here",
};

export function DropLayer() {
  const coordinator = useDrag();
  const drag = useSyncExternalStore(coordinator.subscribe, coordinator.getState);
  if (!drag) {
    return null;
  }
  const { item, x, y, target } = drag;
  const preview = target && previewOf(target.rect, target.zone);
  const style: CSSProperties | null = preview && {
    insetInlineStart: preview.x,
    insetBlockStart: preview.y,
    inlineSize: preview.width,
    blockSize: preview.height,
  };
  return createPortal(
    <div className="drop-layer">
      {style && <div className="drop-preview" data-zone={target?.zone} style={style} />}
      <div className="drag-pill" style={{ insetInlineStart: x, insetBlockStart: y }}>
        <span className="drag-pill-label">
          {item.icon}
          <span className="truncate">{item.label}</span>
        </span>
        {target && <span className="drag-pill-hint">{hints[target.zone]}</span>}
      </div>
    </div>,
    document.body,
  );
}
