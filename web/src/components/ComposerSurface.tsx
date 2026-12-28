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
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { useUploads } from "../attach/context";
import { isImageFile } from "../attach/image";
import { pastesAsText, readCopiedPrompt } from "../attach/paste";
import type { ComposerHandle } from "../cite/citations";
import { useDaemon } from "../client/context";
import { holdsMod, isPlainPaste } from "../host/platform";
import { useMobile } from "../host/posture";
import { useHold } from "../input/useHold";
import { useImeGuard } from "../input/useImeGuard";
import { usePaneFocus } from "../input/usePaneFocus";
import {
  chipsOf,
  isSettled,
  isSubmittable,
  layoutOf,
  messageOf,
  messageText,
  withoutChip,
  type Message,
  type SettledMessage,
} from "../state/message";
import type { MessageChip, QuoteChip } from "../state/protocol";
import { AttachmentChipView, UploadChipView } from "./AttachmentChip";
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
  onSubmit: (message: SettledMessage, dispatch?: EnterWhileRunning) => void;
  onStop?: () => void;
  onEditQuote?: (chip: QuoteChip) => void;
};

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

function useFileDrop(onFiles: (files: File[]) => void) {
  const [dragOver, setDragOver] = useState(false);
  const ref = useCallback(
    (surface: HTMLDivElement) => {
      let own = false;
      const attachment = new AbortController();
      const listen = <K extends keyof HTMLElementEventMap>(
        type: K,
        listener: (event: HTMLElementEventMap[K]) => void,
      ) => surface.addEventListener(type, listener, { signal: attachment.signal });
      const carriesFiles = ({ dataTransfer }: DragEvent) =>
        !own && dataTransfer?.types.includes("Files") === true;
      listen("dragstart", () => {
        own = true;
      });
      listen("dragend", () => {
        own = false;
      });
      listen("dragover", (event) => {
        if (carriesFiles(event) && event.dataTransfer) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setDragOver(true);
        }
      });
      listen("dragleave", ({ relatedTarget }) => {
        if (!(relatedTarget instanceof Node && surface.contains(relatedTarget))) {
          setDragOver(false);
        }
      });
      listen("drop", (event) => {
        setDragOver(false);
        if (carriesFiles(event)) {
          event.preventDefault();
          onFiles([...(event.dataTransfer?.files ?? [])]);
        }
        own = false;
      });
      return () => attachment.abort();
    },
    [onFiles],
  );
  return { ref, dragOver };
}

export function AttachButton({ onFiles }: { onFiles?: ((files: File[]) => void) | undefined }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      {onFiles && (
        <input
          ref={picker}
          type="file"
          hidden
          accept="image/*"
          multiple
          autoComplete="off"
          data-1p-ignore
          aria-label="Images"
          onChange={({ currentTarget }) => {
            const files = [...(currentTarget.files ?? [])];
            currentTarget.value = "";
            onFiles(files);
          }}
        />
      )}
      <button
        type="button"
        className="icon-button composer-button"
        aria-label="Attach"
        disabled={onFiles === undefined}
        onClick={() => picker.current?.click()}
      >
        <Plus size={14} aria-hidden />
      </button>
    </>
  );
}

function useComposer(composerRef: RefObject<ComposerHandle | null> | undefined) {
  const daemon = useDaemon();
  const uploads = useUploads();
  const promptRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ComposerActions<MessageChip>>(null);
  const layoutWhenLeft = useRef<string>(null);
  const focused = useRef(false);
  const plainPaste = useRef(false);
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
  const caretIsStale = () => layoutWhenLeft.current !== null && layoutWhenLeft.current !== layout();
  const keepCaret = () => {
    if (layoutWhenLeft.current !== null) {
      layoutWhenLeft.current = layout();
    }
  };
  const leaveSelection = () => {
    if (focused.current) {
      reportSelection();
    } else {
      actionsRef.current?.focus({ at: "caret" });
    }
    const selection = document.getSelection();
    if (selection && selection.rangeCount > 0) {
      selection.collapseToEnd();
      reportSelection();
    }
  };
  const focus = () => actionsRef.current?.focus({ at: caretIsStale() ? "end" : "caret" });
  useImperativeHandle(composerRef, () => ({
    focus,
    insertChip: (chip) => {
      const at = caretIsStale() ? "end" : "caret";
      if (at === "caret") {
        leaveSelection();
      }
      const cited = actionsRef.current?.insert(chip, { at, space: true }) ?? false;
      keepCaret();
      return cited;
    },
  }));
  return {
    promptRef,
    actionsRef,
    focus,
    attach: useCallback((files: File[]) => actionsRef.current?.attach(files), []),
    onAttach: (files: File[], details: ComposerAttachDetails<MessageChip>) => {
      const images = files.filter(isImageFile);
      if (images.length < files.length) {
        daemon.report(new Error("Only images can be attached"));
      }
      if (images.length === 0) {
        return;
      }
      const chips = uploads.start(images);
      if (details.reason === "paste") {
        details.insert(chips);
        return;
      }
      if (caretIsStale()) {
        actionsRef.current?.insert(chips, { at: "end", space: true });
      } else {
        details.insert(chips);
      }
      keepCaret();
      actionsRef.current?.focus({ at: "caret" });
    },
    onKeyDownCapture: ({ nativeEvent }: KeyboardEvent) => {
      plainPaste.current = isPlainPaste(nativeEvent);
    },
    onPasteCapture: (event: ClipboardEvent) => {
      const { clipboardData, nativeEvent } = event;
      const plain = plainPaste.current;
      plainPaste.current = false;
      const text = clipboardData.getData("text/plain");
      const html = clipboardData.getData("text/html");
      const restored = plain ? null : readCopiedPrompt(html, window.location.href);
      if (restored) {
        event.preventDefault();
        event.stopPropagation();
        actionsRef.current?.insert(messageOf(restored, crypto.randomUUID()), {
          reason: "input-paste",
          event: nativeEvent,
        });
        return;
      }
      const fileNames = [...clipboardData.files].map(({ name }) => name);
      if (pastesAsText({ text, html, fileNames })) {
        event.preventDefault();
        event.stopPropagation();
        actionsRef.current?.insert(text.replaceAll(/\r\n?/g, "\n"), {
          reason: "input-paste",
          event: nativeEvent,
        });
      }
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
      onKeyUp: () => {
        plainPaste.current = false;
        reportSelection();
      },
      onMouseUp: reportSelection,
    },
  };
}

export function ComposerSurface(props: ComposerSurfaceProps) {
  const { value, autoFocus = false, busy = false, disabled = false } = props;
  const { onChange, onEditQuote } = props;
  const daemon = useDaemon();
  const uploads = useUploads();
  const {
    promptRef,
    actionsRef,
    focus,
    attach,
    onAttach,
    onKeyDownCapture,
    onPasteCapture,
    caret,
  } = useComposer(props.composerRef);
  const drop = useFileDrop(attach);
  const settled = isSettled(value);
  const renderChip = useCallback(
    (shown: MessageChip) => {
      const chip = chipsOf(value).find(({ id }) => id === shown.id) ?? shown;
      if ("quote" in chip) {
        return <QuoteChipView chip={chip} onEdit={(edited) => onEditQuote?.(edited)} />;
      }
      const onRemove = disabled
        ? undefined
        : () =>
            onChange(
              uploads.settled(withoutChip(actionsRef.current?.getValue() ?? value, chip.id)),
            );
      return "attachment" in chip ? (
        <AttachmentChipView chip={chip} onRemove={onRemove} />
      ) : (
        <UploadChipView chip={chip} onRemove={onRemove} />
      );
    },
    [value, disabled, uploads, actionsRef, onChange, onEditQuote],
  );
  const submit = (written: Message, dispatch?: EnterWhileRunning) => {
    const message = uploads.settled(written);
    if (!isSubmittable(message)) {
      return;
    }
    if (isSettled(message)) {
      props.onSubmit(message, dispatch);
    } else {
      daemon.report(new Error("Wait for the images to upload, or remove the ones that failed"));
    }
  };
  const alternate = useEnterWhileRunning() === "steer" ? "queue" : "steer";
  const ime = useImeGuard({
    onBlur: caret.onBlur,
    onKeyDown: (event) => {
      if (
        busy &&
        event.key === "Enter" &&
        holdsMod(event) &&
        !event.currentTarget.hasAttribute("data-popup-open")
      ) {
        event.preventDefault();
        submit(actionsRef.current?.getValue() ?? value, alternate);
      }
    },
  });
  usePaneFocus(autoFocus, promptRef, () => {
    if (!window.matchMedia?.("(pointer: coarse)").matches) {
      focus();
    }
  });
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
      onValueChange={(message) => onChange(uploads.settled(message))}
      renderChip={renderChip}
      onAttach={disabled ? undefined : onAttach}
      onSubmit={(message) => submit(message)}
    >
      <div
        ref={drop.ref}
        className="composer"
        data-variant={props.variant}
        data-expanded={(mobile && expanded) || undefined}
        data-drag-over={(drop.dragOver && !disabled) || undefined}
      >
        <div className="composer-input" ref={input}>
          <Composer.Prompt
            ref={promptRef}
            data-1p-ignore
            aria-label="Message"
            data-pane-input={autoFocus || undefined}
            placeholder={props.placeholder}
            {...caret}
            {...ime}
            onKeyDownCapture={onKeyDownCapture}
            onPasteCapture={onPasteCapture}
          />
        </div>
        <div className="composer-controls">
          <AttachButton onFiles={disabled ? undefined : attach} />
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
                disabled={disabled || !settled}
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
