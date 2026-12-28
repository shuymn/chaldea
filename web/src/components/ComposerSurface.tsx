import { Menu } from "@base-ui/react/menu";
import {
  Composer,
  type ComposerActions,
  type ComposerAttachDetails,
} from "@earendil-works/elanor-react";
import { ArrowUp, Plus, Square } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import type { ComposerHandle } from "../cite/citations";
import { holdsMod } from "../host/platform";
import { useMobile } from "../host/posture";
import { useHold } from "../input/useHold";
import { useImeGuard } from "../input/useImeGuard";
import { chipsOf, isSubmittable, layoutOf, messageText, type Message } from "../state/message";
import type { QuoteChip } from "../state/protocol";
import { useEnterWhileRunning, type EnterWhileRunning } from "./preferences";
import { QuoteChipView } from "./QuoteChip";
import { Sheet, SheetAction } from "./Sheet";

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
  composerRef?: RefObject<ComposerHandle | null>;
  controls: ReactNode;
  onChange: (value: Message) => void;
  onSubmit: (message: Message, dispatch?: EnterWhileRunning) => void;
  onStop?: () => void;
  onEditQuote?: (chip: QuoteChip) => void;
};

export function AttachButton() {
  return (
    <button type="button" className="icon-button composer-button" aria-label="Attach" disabled>
      <Plus size={14} aria-hidden />
    </button>
  );
}

type SendButtonProps = {
  busy: boolean;
  submittable: boolean;
  disabled: boolean;
  onSend: (event: Event) => void;
  onDispatch: (dispatch: EnterWhileRunning) => void;
};

function SendButton(props: SendButtonProps) {
  const { busy, submittable, disabled, onSend, onDispatch } = props;
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const mobile = useMobile();
  const hold = useHold(busy, () => setOpen(true));
  return (
    <>
      <button
        ref={button}
        type="button"
        className="icon-button composer-button composer-action"
        data-click-guard
        aria-label="Send"
        disabled={disabled}
        data-ready={(submittable && !disabled) || undefined}
        data-popup-open={open || undefined}
        {...hold}
        onClick={(event) => onSend(event.nativeEvent)}
      >
        <ArrowUp size={mobile ? 16 : 14} aria-hidden />
      </button>
      {mobile ? (
        <Sheet label="Send while running" open={open && busy} onOpenChange={setOpen}>
          <div className="sheet-rows">
            {dispatches.map(({ dispatch, label }) => (
              <SheetAction key={dispatch} onSelect={() => onDispatch(dispatch)}>
                {label}
              </SheetAction>
            ))}
          </div>
        </Sheet>
      ) : (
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
                    data-click-guard
                    onClick={() => onDispatch(dispatch)}
                  >
                    {label}
                  </Menu.Item>
                ))}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      )}
    </>
  );
}

function useExpanded(value: Message, input: RefObject<HTMLElement | null>): boolean {
  const mobile = useMobile();
  const [wrapped, setWrapped] = useState(false);
  const empty = value.length === 0;
  if (empty && wrapped) {
    setWrapped(false);
  }
  useEffect(() => {
    const element = input.current;
    if (!mobile || empty || !element) {
      return;
    }
    const observer = new ResizeObserver(() => {
      const line = Number.parseFloat(getComputedStyle(element).lineHeight);
      if (element.clientHeight > line * 1.5) {
        setWrapped(true);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [mobile, empty, input]);
  return wrapped || chipsOf(value).length > 0 || messageText(value).includes("\n");
}

const reportSelection = () => document.dispatchEvent(new Event("selectionchange"));

function useComposer(composerRef: RefObject<ComposerHandle | null> | undefined) {
  const actionsRef = useRef<ComposerActions<QuoteChip>>(null);
  const [citing, setCiting] = useState<QuoteChip | null>(null);
  const placed = useRef(false);
  const layoutWhenLeft = useRef<string>(null);
  const focused = useRef(false);
  useEffect(() => {
    const leave = () => {
      if (focused.current) {
        reportSelection();
      }
    };
    document.addEventListener("pointerdown", leave, { capture: true });
    return () => document.removeEventListener("pointerdown", leave, { capture: true });
  }, []);
  const layout = () => layoutOf(actionsRef.current?.getValue() ?? []);
  useImperativeHandle(composerRef, () => {
    const caretIsStale = () =>
      layoutWhenLeft.current !== null && layoutWhenLeft.current !== layout();
    const place = (actions: ComposerActions<QuoteChip>, chip: QuoteChip) => {
      if (caretIsStale()) {
        return actions.insert(chip, { at: "end", space: true });
      }
      placed.current = false;
      flushSync(() => setCiting(chip));
      actions.attach([new File([], "citation")]);
      flushSync(() => setCiting(null));
      return placed.current;
    };
    return {
      focus: () => actionsRef.current?.focus({ at: caretIsStale() ? "end" : "caret" }),
      insertChip: (chip) => {
        const cited = actionsRef.current !== null && place(actionsRef.current, chip);
        if (layoutWhenLeft.current !== null) {
          layoutWhenLeft.current = layout();
        }
        return cited;
      },
    };
  }, []);
  return {
    actionsRef,
    onAttach:
      citing === null
        ? undefined
        : (_files: File[], details: ComposerAttachDetails<QuoteChip>) => {
            placed.current = details.insert(citing);
          },
    caret: {
      onFocus: () => {
        focused.current = true;
        layoutWhenLeft.current = null;
      },
      onBlur: () => {
        focused.current = false;
        layoutWhenLeft.current = layout();
      },
      onKeyUp: reportSelection,
      onMouseUp: reportSelection,
    },
  };
}

export function ComposerSurface(props: ComposerSurfaceProps) {
  const { value, autoFocus = false, busy = false, disabled = false } = props;
  const { onEditQuote } = props;
  const { actionsRef, onAttach, caret } = useComposer(props.composerRef);
  const renderChip = useCallback(
    (shown: QuoteChip) => (
      <QuoteChipView
        chip={chipsOf(value).find(({ id }) => id === shown.id) ?? shown}
        onEdit={(edited) => onEditQuote?.(edited)}
      />
    ),
    [value, onEditQuote],
  );
  const submit = (message: Message, dispatch?: EnterWhileRunning) => {
    if (isSubmittable(message)) {
      props.onSubmit(message, dispatch);
    }
  };
  const alternate = useEnterWhileRunning() === "steer" ? "queue" : "steer";
  const ime = useImeGuard((event) => {
    if (busy && event.key === "Enter" && holdsMod(event)) {
      event.preventDefault();
      submit(actionsRef.current?.getValue() ?? value, alternate);
    }
  });
  useEffect(() => {
    if (autoFocus && !window.matchMedia?.("(pointer: coarse)").matches) {
      actionsRef.current?.focus();
    }
  }, [actionsRef, autoFocus]);
  const mobile = useMobile();
  const input = useRef<HTMLDivElement>(null);
  const expanded = useExpanded(value, input);
  const submittable = isSubmittable(value);
  return (
    <Composer.Root
      value={value}
      historyKey={props.historyKey}
      toText={messageText}
      disabled={disabled}
      actionsRef={actionsRef}
      onValueChange={props.onChange}
      renderChip={renderChip}
      onAttach={onAttach}
      onSubmit={(message) => submit(message)}
    >
      <div
        className="composer"
        data-variant={props.variant}
        data-expanded={(mobile && expanded) || undefined}
      >
        <div className="composer-input" ref={input}>
          <Composer.Prompt
            data-1p-ignore
            aria-label="Message"
            data-pane-input={autoFocus || undefined}
            placeholder={props.placeholder}
            {...caret}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={ime.onKeyDown}
          />
        </div>
        <div className="composer-controls">
          <AttachButton />
          <div className="composer-cluster">
            {props.controls}
            {busy && !submittable ? (
              <button
                type="button"
                className="icon-button composer-button composer-action"
                data-click-guard
                aria-label="Stop"
                onClick={props.onStop}
              >
                <Square size={mobile ? 12 : 14} fill="currentColor" aria-hidden />
              </button>
            ) : (
              <SendButton
                busy={busy}
                submittable={submittable}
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
