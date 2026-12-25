import {
  Composer,
  type ComposerActions,
  type ComposerChip,
  type ComposerValue,
} from "@earendil-works/elanor-react";
import { ArrowUp, Plus, Square } from "lucide-react";
import { useEffect, type ReactNode, type RefObject } from "react";

import { useImeGuard } from "../input/useImeGuard";

export type Message = ComposerValue<ComposerChip>;

export const messageText = (value: Message): string =>
  Composer.valueToText(value, ({ label }) => label);

type ComposerSurfaceProps = {
  variant: "draft" | "session";
  historyKey: string;
  placeholder: string;
  value: Message;
  autoFocus?: boolean;
  busy?: boolean;
  disabled?: boolean;
  actionsRef: RefObject<ComposerActions | null>;
  controls: ReactNode;
  onChange: (value: Message) => void;
  onSubmit: (text: string) => void;
  onStop?: () => void;
};

export function ComposerSurface(props: ComposerSurfaceProps) {
  const { value, autoFocus = false, busy = false, disabled = false, actionsRef } = props;
  const ime = useImeGuard();
  useEffect(() => {
    if (autoFocus && !window.matchMedia?.("(pointer: coarse)").matches) {
      actionsRef.current?.focus();
    }
  }, [actionsRef, autoFocus]);
  return (
    <Composer.Root
      value={value}
      historyKey={props.historyKey}
      toText={messageText}
      disabled={disabled}
      actionsRef={actionsRef}
      onValueChange={props.onChange}
      onSubmit={(submitted) => {
        const text = messageText(submitted);
        if (!busy && text.trim() !== "") {
          props.onSubmit(text);
        }
      }}
    >
      <div className="composer" data-variant={props.variant}>
        <div className="composer-input">
          <Composer.Prompt
            aria-label="Message"
            data-pane-input={autoFocus || undefined}
            placeholder={props.placeholder}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={ime.onKeyDown}
          />
        </div>
        <div className="composer-controls">
          <button
            type="button"
            className="icon-button composer-button"
            aria-label="Attach"
            disabled
          >
            <Plus size={16} aria-hidden />
          </button>
          <div className="composer-cluster">
            {props.controls}
            {busy ? (
              <button
                type="button"
                className="icon-button composer-button composer-action"
                aria-label="Stop"
                onClick={props.onStop}
              >
                <Square size={14} fill="currentColor" aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                className="icon-button composer-button composer-action"
                aria-label="Send"
                disabled={disabled}
                onClick={(event) => actionsRef.current?.submit(event.nativeEvent)}
              >
                <ArrowUp size={14} aria-hidden />
              </button>
            )}
          </div>
        </div>
      </div>
    </Composer.Root>
  );
}
