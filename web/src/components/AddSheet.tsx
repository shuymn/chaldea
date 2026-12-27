import { MessageSquare, Plus, Terminal } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useMobileShell } from "../host/mobile";
import { Sheet, SheetAction } from "./Sheet";

type AddSheetProps = { label: string; children: ReactNode };

export function AddSheet({ label, children }: AddSheetProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="icon-button composer-button"
        aria-label={label}
        onClick={() => setOpen(true)}
      >
        <Plus size={16} aria-hidden />
      </button>
      <Sheet label={label} open={open} onOpenChange={setOpen}>
        {children}
      </Sheet>
    </>
  );
}

export function SessionAddSheet() {
  const shell = useMobileShell();
  return (
    <AddSheet label="Add">
      <div className="sheet-rows">
        <SheetAction icon={<MessageSquare size={14} aria-hidden />} onSelect={shell.newSideChat}>
          New side chat
        </SheetAction>
        <SheetAction icon={<Terminal size={14} aria-hidden />} onSelect={shell.newTerminal}>
          New terminal
        </SheetAction>
      </div>
    </AddSheet>
  );
}
