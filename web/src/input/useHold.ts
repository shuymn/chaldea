import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

const holdDuration = 450;

export function useHold(enabled: boolean, onHold: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const held = useRef(false);
  const release = () => clearTimeout(timer.current);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    onPointerDown: ({ button }: PointerEvent) => {
      held.current = false;
      release();
      if (enabled && button === 0) {
        timer.current = setTimeout(() => {
          held.current = true;
          onHold();
        }, holdDuration);
      }
    },
    onPointerUp: release,
    onPointerLeave: release,
    onPointerCancel: release,
    onContextMenu: (event: MouseEvent) => {
      if (enabled) {
        event.preventDefault();
        release();
        onHold();
      }
    },
    onClickCapture: (event: MouseEvent) => {
      if (held.current) {
        held.current = false;
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
}
