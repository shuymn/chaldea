import { Tooltip } from "@base-ui/react/tooltip";
import type { ReactNode } from "react";

type TooltipPopupProps = { side?: "top" | "bottom"; sideOffset?: number; children: ReactNode };

export function TooltipPopup({ side = "top", sideOffset = 8, children }: TooltipPopupProps) {
  return (
    <Tooltip.Portal>
      <Tooltip.Positioner className="floating" side={side} sideOffset={sideOffset}>
        <Tooltip.Popup className="tooltip">{children}</Tooltip.Popup>
      </Tooltip.Positioner>
    </Tooltip.Portal>
  );
}
