import type { BaseUIEvent } from "@base-ui/react/types";
import { useState, type CompositionEvent, type KeyboardEvent } from "react";

import { ImeGuard } from "./ime";

type InputKeyEvent = KeyboardEvent<HTMLElement> & Partial<BaseUIEvent<KeyboardEvent<HTMLElement>>>;

export function useImeGuard(onKeyDown?: (event: InputKeyEvent) => void) {
  const [guard] = useState(() => new ImeGuard());
  return {
    onCompositionEnd: (event: CompositionEvent<HTMLElement>) =>
      guard.compositionEnded(event.nativeEvent),
    onKeyDown: (event: InputKeyEvent) => {
      if (guard.owns(event.nativeEvent)) {
        event.preventBaseUIHandler?.();
      } else {
        onKeyDown?.(event);
      }
    },
  };
}
