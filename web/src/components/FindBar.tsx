import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { useFinder, type Direction, type FindEngine, type FindResult } from "../find/finder";
import { useImeGuard } from "../input/useImeGuard";

const searchDelay = 80;

type FindBarProps = {
  focused: boolean;
  engine: FindEngine | null;
  result: FindResult;
  selectedText?: (scope: Element) => string;
};

function selectionWithin(scope: Element): string {
  const selection = window.getSelection();
  return selection && scope.contains(selection.anchorNode) ? selection.toString() : "";
}

export function FindBar({
  focused,
  engine,
  result,
  selectedText = selectionWithin,
}: FindBarProps): ReactNode {
  const finder = useFinder();
  const [query, setQuery] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const place = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef<{ query: string; focus: Element | null }>({ query: "", focus: null });
  const pending = useRef<ReturnType<typeof setTimeout>>(undefined);
  const shown = query !== null;

  const search = (text: string) => {
    clearTimeout(pending.current);
    pending.current = undefined;
    setSearched(text.trim() !== "");
    engine?.search(text);
  };
  const flush = () => {
    if (pending.current !== undefined) {
      search(query ?? "");
    }
  };
  const open = (text?: string) => {
    if (!engine) {
      return;
    }
    if (!shown) {
      previous.current.focus = document.activeElement;
    }
    const next = text ?? query ?? previous.current.query;
    flushSync(() => setQuery(next));
    if (!shown || next !== query) {
      search(next);
    }
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  };
  const step = (direction: Direction) => {
    if (shown) {
      flush();
      engine?.step(direction);
    } else {
      open();
    }
  };
  const close = () => {
    clearTimeout(pending.current);
    pending.current = undefined;
    previous.current.query = query ?? "";
    engine?.close();
    const { focus } = previous.current;
    const held = place.current?.contains(document.activeElement);
    flushSync(() => setQuery(null));
    if (held) {
      const target =
        focus instanceof HTMLElement && focus.isConnected && focus !== document.body
          ? focus
          : document.querySelector<HTMLElement>("[data-pane-input]");
      target?.focus({ preventScroll: true });
    }
  };
  const ime = useImeGuard((event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });

  const latest = useRef({ open, step, selectedText });
  useLayoutEffect(() => {
    latest.current = { open, step, selectedText };
  });
  useEffect(() => {
    if (focused) {
      return finder.activate({
        open: (text) => latest.current.open(text),
        step: (direction) => latest.current.step(direction),
        selectedText: () => {
          const scope = place.current?.closest(".pane, .surface");
          return scope ? latest.current.selectedText(scope) : "";
        },
      });
    }
  }, [finder, focused]);
  useEffect(
    () => () => {
      clearTimeout(pending.current);
      engine?.close();
    },
    [engine],
  );

  const { count, index } = result;
  return (
    <div className="find-place" ref={place}>
      {shown && (
        <div className="find-bar" role="search" aria-label="Find">
          <input
            autoComplete="off"
            data-1p-ignore
            ref={input}
            type="search"
            className="search-input find-input"
            placeholder="Find"
            aria-label="Find in pane"
            spellCheck={false}
            value={query}
            onChange={({ target }) => {
              setQuery(target.value);
              clearTimeout(pending.current);
              pending.current = setTimeout(() => search(target.value), searchDelay);
            }}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={ime.onKeyDown}
          />
          <span className="find-count" role="status">
            {searched && query.trim() !== "" ? `${index}/${count}` : ""}
          </span>
          <button
            type="button"
            className="icon-button"
            aria-label="Previous match"
            disabled={count === 0}
            onClick={() => step(-1)}
          >
            <ChevronUp size={14} aria-hidden />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Next match"
            disabled={count === 0}
            onClick={() => step(1)}
          >
            <ChevronDown size={14} aria-hidden />
          </button>
          <button type="button" className="icon-button" aria-label="Close find" onClick={close}>
            <X size={14} aria-hidden />
          </button>
        </div>
      )}
    </div>
  );
}
