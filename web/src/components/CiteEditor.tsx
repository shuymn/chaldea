import { CornerDownLeft, Trash2 } from "lucide-react";
import { useState, type KeyboardEvent, type RefObject } from "react";

import { useCitations } from "../cite/context";
import { useMobile } from "../host/posture";
import { useImeGuard } from "../input/useImeGuard";
import type { QuoteChip } from "../state/protocol";
import { QuoteSummary } from "./QuoteSummary";

type CiteEditorProps = {
  chip: QuoteChip;
  input: RefObject<HTMLTextAreaElement | null>;
  onDone: () => void;
  onRemove: () => void;
};

export function CiteEditor({ chip, input, onDone, onRemove }: CiteEditorProps) {
  const citations = useCitations();
  const mobile = useMobile();
  const { quote } = chip;
  const [comment, setComment] = useState(quote.comment);
  const ime = useImeGuard((event) => {
    const confirmed = event.key === "Enter" && !event.shiftKey && event.target === input.current;
    if (confirmed || event.key === "Escape") {
      event.preventDefault();
      onDone();
    }
  });
  const size = mobile ? 16 : 14;
  return (
    <div
      className="cite-editor"
      onCompositionEnd={ime.onCompositionEnd}
      onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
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
          onClick={onRemove}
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
          onChange={(event) => {
            setComment(event.target.value);
            citations.comment(event.target.value);
          }}
        />
        <button
          type="button"
          className="icon-button cite-save"
          aria-label="Save citation"
          onClick={onDone}
        >
          <CornerDownLeft size={size} aria-hidden />
        </button>
      </div>
    </div>
  );
}
