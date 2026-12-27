import { useRef, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";

import { clampRatio, type Axis, type Rect, type SplitPlacement } from "../state/splits";

const keyboardStep = 0.02;
const percent = (share: number) => `${share * 100}%`;

export function rectStyle({ x, y, width, height }: Rect): CSSProperties {
  return {
    insetInlineStart: percent(x),
    insetBlockStart: percent(y),
    inlineSize: percent(width),
    blockSize: percent(height),
  };
}

export function Splitter(props: {
  label: string;
  leafExtent?: (id: string, axis: Axis) => number;
  placement: SplitPlacement;
  onResize: (ratio: number) => void;
  onCommit: (ratio: number) => void;
}) {
  const { split, rect } = props.placement;
  const { leafExtent } = props;
  const { axis, ratio } = split;
  const element = useRef<HTMLDivElement>(null);
  const latest = useRef(ratio);
  const grabbed = useRef(0);
  const row = axis === "row";
  const extent = () => {
    const bounds = element.current?.offsetParent?.getBoundingClientRect();
    const start = row ? (bounds?.x ?? 0) : (bounds?.y ?? 0);
    const size = row ? (bounds?.width ?? 1) : (bounds?.height ?? 1);
    return {
      start: start + size * (row ? rect.x : rect.y),
      size: size * (row ? rect.width : rect.height),
    };
  };
  const pointerOffset = (event: PointerEvent) => (row ? event.clientX : event.clientY);
  const drag = (event: PointerEvent) => {
    if (element.current?.hasPointerCapture(event.pointerId)) {
      const { start, size } = extent();
      const position = pointerOffset(event) - grabbed.current;
      latest.current = clampRatio(split, size, (position - start) / size, leafExtent);
      props.onResize(latest.current);
    }
  };
  const nudge = (event: KeyboardEvent) => {
    const backward = row ? "ArrowLeft" : "ArrowUp";
    const forward = row ? "ArrowRight" : "ArrowDown";
    if (event.key === backward || event.key === forward) {
      event.preventDefault();
      const step = event.key === forward ? keyboardStep : -keyboardStep;
      props.onCommit(clampRatio(split, extent().size, ratio + step, leafExtent));
    }
  };
  const boundary: Rect = row
    ? { ...rect, x: rect.x + rect.width * ratio }
    : { ...rect, y: rect.y + rect.height * ratio };
  const { insetInlineStart, insetBlockStart, inlineSize, blockSize } = rectStyle(boundary);
  return (
    <div
      ref={element}
      className="splitter"
      role="separator"
      aria-label={props.label}
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(ratio * 100)}
      tabIndex={0}
      style={{ insetInlineStart, insetBlockStart, ...(row ? { blockSize } : { inlineSize }) }}
      onPointerDown={(event) => {
        event.preventDefault();
        const { start, size } = extent();
        latest.current = ratio;
        grabbed.current = pointerOffset(event) - (start + size * ratio);
        element.current?.setPointerCapture(event.pointerId);
      }}
      onPointerMove={drag}
      onLostPointerCapture={() => props.onCommit(latest.current)}
      onKeyDown={nudge}
    />
  );
}
