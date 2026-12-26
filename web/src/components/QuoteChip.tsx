import { Pencil } from "lucide-react";
import { useSyncExternalStore, type KeyboardEvent, type SyntheticEvent } from "react";

import { useCitations } from "../cite/context";
import type { QuoteChip } from "../state/protocol";
import { QuoteIcon } from "./QuoteSummary";

const keepSelection = (event: SyntheticEvent) => event.preventDefault();
const keepFromPrompt = (event: KeyboardEvent) => event.stopPropagation();

type QuoteChipViewProps = { chip: QuoteChip; onEdit: (chip: QuoteChip) => void };

export function QuoteChipView({ chip, onEdit }: QuoteChipViewProps) {
  const citations = useCitations();
  const editing = useSyncExternalStore(
    citations.subscribe,
    () => citations.getState().editing?.chipId === chip.id,
  );
  const { kind, excerpt, comment } = chip.quote;
  return (
    <button
      type="button"
      className="quote-chip"
      title="Edit citation"
      data-quote-chip={chip.id}
      onPointerDown={keepSelection}
      onMouseDown={keepSelection}
      onKeyDown={keepFromPrompt}
      onClick={() => onEdit(chip)}
    >
      <QuoteIcon kind={kind} />
      <span className="truncate">{(!editing && comment.trim()) || excerpt}</span>
      <Pencil size={12} aria-hidden />
    </button>
  );
}
