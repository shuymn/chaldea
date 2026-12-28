import type { BaseUIEvent } from "@base-ui/react/types";
import { useState, type CompositionEvent, type FocusEvent, type KeyboardEvent } from "react";

import { ImeGuard } from "./ime";

export type InputKeyEvent<T extends HTMLElement = HTMLElement> = KeyboardEvent<T> &
  Partial<BaseUIEvent<KeyboardEvent<T>>>;

export type ImeGuardOptions<T extends HTMLElement = HTMLElement> = {
  onKeyDown?: (event: InputKeyEvent<T>) => void;
  onBlur?: (event: FocusEvent<T>) => void;
  onCompose?: (composing: boolean, target: T) => void;
  onCommit?: (data: string, target: T) => void;
};

export function useImeGuard<T extends HTMLElement = HTMLElement>(
  options?: ((event: InputKeyEvent<T>) => void) | ImeGuardOptions<T>,
) {
  const [guard] = useState(() => new ImeGuard());
  const handlers = typeof options === "function" ? { onKeyDown: options } : options;
  return {
    onCompositionStart: (event: CompositionEvent<T>) => {
      guard.compositionStarted();
      handlers?.onCompose?.(true, event.currentTarget);
    },
    onCompositionEnd: (event: CompositionEvent<T>) => {
      guard.compositionEnded(event.nativeEvent);
      handlers?.onCommit?.(event.data, event.currentTarget);
      handlers?.onCompose?.(false, event.currentTarget);
    },
    onBlur: (event: FocusEvent<T>) => {
      const wasComposing = guard.composing;
      guard.blurred();
      if (wasComposing) {
        handlers?.onCompose?.(false, event.currentTarget);
      }
      handlers?.onBlur?.(event);
    },
    onKeyDown: (event: InputKeyEvent<T>) => {
      if (guard.owns(event.nativeEvent)) {
        event.preventBaseUIHandler?.();
        event.stopPropagation();
      } else {
        handlers?.onKeyDown?.(event);
      }
    },
  };
}
