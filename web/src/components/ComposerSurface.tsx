import { Menu } from "@base-ui/react/menu";
import { Composer, type ComposerActions } from "@earendil-works/elanor-react";
import { ArrowUp, Plus, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { useImeGuard } from "../input/useImeGuard";
import { isSubmittable, messageText, type Message } from "../state/message";
import type { QuoteChip } from "../state/protocol";
import type { EnterWhileRunning } from "./preferences";
import { QuoteChipView } from "./QuoteChip";

const holdDuration = 450;
const dispatches = [
  { dispatch: "steer", label: "Steer" },
  { dispatch: "queue", label: "Queue" },
] as const;

type ComposerSurfaceProps = {
  variant: "draft" | "session";
  historyKey: string;
  placeholder: string;
  value: Message;
  autoFocus?: boolean;
  busy?: boolean;
  disabled?: boolean;
  actionsRef: RefObject<ComposerActions<QuoteChip> | null>;
  controls: ReactNode;
  onChange: (value: Message) => void;
  onSubmit: (message: Message, dispatch?: EnterWhileRunning) => void;
  onStop?: () => void;
  onEditQuote?: (chip: QuoteChip) => void;
};

type SendButtonProps = {
  busy: boolean;
  disabled: boolean;
  onSend: (event: Event) => void;
  onDispatch: (dispatch: EnterWhileRunning) => void;
};

function SendButton({ busy, disabled, onSend, onDispatch }: SendButtonProps) {
  const button = useRef<HTMLButtonElement>(null);
  const hold = useRef<ReturnType<typeof setTimeout>>(undefined);
  const held = useRef(false);
  const [open, setOpen] = useState(false);
  const release = () => clearTimeout(hold.current);
  useEffect(() => () => clearTimeout(hold.current), []);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="icon-button composer-button composer-action"
        aria-label="Send"
        disabled={disabled}
        data-popup-open={open || undefined}
        onPointerDown={({ button: pressed }) => {
          held.current = false;
          release();
          if (busy && pressed === 0) {
            hold.current = setTimeout(() => {
              held.current = true;
              setOpen(true);
            }, holdDuration);
          }
        }}
        onPointerUp={release}
        onPointerLeave={release}
        onPointerCancel={release}
        onContextMenu={(event) => {
          if (busy) {
            event.preventDefault();
            release();
            setOpen(true);
          }
        }}
        onClick={(event) => {
          if (held.current) {
            held.current = false;
          } else {
            onSend(event.nativeEvent);
          }
        }}
      >
        <ArrowUp size={14} aria-hidden />
      </button>
      <Menu.Root
        open={open && busy}
        onOpenChange={(next, { event }) => {
          const onButton = event.target instanceof Node && button.current?.contains(event.target);
          if (next || !onButton) {
            setOpen(next);
          }
        }}
      >
        <Menu.Portal>
          <Menu.Positioner
            className="floating"
            anchor={button}
            side="top"
            align="end"
            sideOffset={6}
          >
            <Menu.Popup className="menu" aria-label="Send while running">
              {dispatches.map(({ dispatch, label }) => (
                <Menu.Item
                  key={dispatch}
                  className="menu-item"
                  onClick={() => onDispatch(dispatch)}
                >
                  {label}
                </Menu.Item>
              ))}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </>
  );
}

export function ComposerSurface(props: ComposerSurfaceProps) {
  const { value, autoFocus = false, busy = false, disabled = false, actionsRef } = props;
  const { onEditQuote } = props;
  const ime = useImeGuard();
  const renderChip = useCallback(
    (chip: QuoteChip) => <QuoteChipView chip={chip} onEdit={(edited) => onEditQuote?.(edited)} />,
    [onEditQuote],
  );
  const submit = (message: Message, dispatch?: EnterWhileRunning) => {
    if (isSubmittable(message)) {
      props.onSubmit(message, dispatch);
    }
  };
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
      renderChip={renderChip}
      onSubmit={(message) => submit(message)}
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
            {busy && !isSubmittable(value) ? (
              <button
                type="button"
                className="icon-button composer-button composer-action"
                aria-label="Stop"
                onClick={props.onStop}
              >
                <Square size={14} fill="currentColor" aria-hidden />
              </button>
            ) : (
              <SendButton
                busy={busy}
                disabled={disabled}
                onSend={(event) => actionsRef.current?.submit(event)}
                onDispatch={(dispatch) => submit(actionsRef.current?.getValue() ?? value, dispatch)}
              />
            )}
          </div>
        </div>
      </div>
    </Composer.Root>
  );
}
