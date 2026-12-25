import { Pencil } from "lucide-react";
import type { KeyboardEvent, SyntheticEvent } from "react";

import type { QuoteChip } from "../state/protocol";
import { QuoteIcon } from "./QuoteSummary";

const keepSelection = (event: SyntheticEvent) => event.preventDefault();
const keepFromPrompt = (event: KeyboardEvent) => event.stopPropagation();

type QuoteChipViewProps = { chip: QuoteChip; onEdit: (chip: QuoteChip) => void };

export function QuoteChipView({ chip, onEdit }: QuoteChipViewProps) {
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
      <span className="truncate">{comment.trim() || excerpt}</span>
      <Pencil size={12} aria-hidden />
    </button>
  );
}
