import { Popover } from "@base-ui/react/popover";
import { CornerDownLeft, Quote as QuoteMark, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { quoteAnchor, type Editing } from "../cite/citations";
import { useCitations } from "../cite/context";
import { useDaemonState } from "../client/context";
import { useImeGuard } from "../input/useImeGuard";
import { chipsOf, readMessage, sessionDraftKey } from "../state/message";
import type { QuoteChip } from "../state/protocol";
import { QuoteSummary } from "./QuoteSummary";

function CiteTrigger() {
  const citations = useCitations();
  const { picked } = useSyncExternalStore(citations.subscribe, citations.getState);
  return (
    <Popover.Root open={picked !== null} onOpenChange={(open) => !open && citations.dismiss()}>
      <Popover.Portal>
        <Popover.Positioner
          className="floating"
          side="top"
          align="start"
          sideOffset={6}
          anchor={picked && quoteAnchor(picked.source, picked.quote)}
        >
          <Popover.Popup
            className="menu cite-trigger"
            aria-label="Selection"
            initialFocus={false}
            finalFocus={false}
          >
            <button
              type="button"
              className="menu-item"
              onPointerDown={(event) => event.preventDefault()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => citations.cite()}
            >
              <QuoteMark size={12} aria-hidden />
              Cite
            </button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function CitePopover({ chip, source }: { chip: QuoteChip; source: Editing["source"] }) {
  const citations = useCitations();
  const input = useRef<HTMLTextAreaElement>(null);
  const { quote } = chip;
  const [comment, setComment] = useState(quote.comment);
  const save = () => {
    citations.comment(comment);
    citations.close(true);
  };
  const ime = useImeGuard((event) => {
    if (event.key === "Enter" && !event.shiftKey && event.target === input.current) {
      event.preventDefault();
      save();
    } else if (event.key === "Escape") {
      event.preventDefault();
      citations.close(true);
    }
  });
  const anchor = source
    ? quoteAnchor(source, quote)
    : () => document.querySelector(`[data-quote-chip="${CSS.escape(chip.id)}"]`);
  return (
    <Popover.Root open onOpenChange={(open) => !open && citations.close(false)}>
      <Popover.Portal>
        <Popover.Positioner
          className="floating"
          side={source ? "bottom" : "top"}
          align="start"
          sideOffset={6}
          anchor={anchor}
        >
          <Popover.Popup
            className="cite-popover"
            aria-label="Citation"
            initialFocus={input}
            finalFocus={false}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
              }
              ime.onKeyDown(event);
            }}
          >
            <header className="cite-header">
              <QuoteSummary quote={quote} />
              <button
                type="button"
                className="icon-button"
                aria-label="Remove citation"
                onClick={() => citations.remove()}
              >
                <Trash2 size={14} aria-hidden />
              </button>
            </header>
            <div className="cite-body">
              <textarea
                autoComplete="off"
                data-1p-ignore
                ref={input}
                className="cite-comment"
                aria-label="Comment"
                placeholder="Add a comment…"
                rows={1}
                value={comment}
                onChange={(event) => setComment(event.target.value)}
              />
              <button
                type="button"
                className="icon-button cite-save"
                aria-label="Save citation"
                onClick={save}
              >
                <CornerDownLeft size={14} aria-hidden />
              </button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function CitationLayer() {
  const citations = useCitations();
  const state = useSyncExternalStore(citations.subscribe, citations.getState);
  const drafts = useDaemonState(({ drafts: saved }) => saved);
  const { editing } = state;
  const chip =
    editing &&
    chipsOf(readMessage(drafts[sessionDraftKey(editing.sessionId)])).find(
      ({ id }) => id === editing.chipId,
    );

  useEffect(() => citations.watch(document), [citations]);
  useLayoutEffect(() => {
    citations.paint();
    return () => citations.clear();
  });

  return (
    <>
      <CiteTrigger />
      {chip && <CitePopover key={chip.id} chip={chip} source={editing.source} />}
    </>
  );
}
