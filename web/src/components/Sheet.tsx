import { Dialog } from "@base-ui/react/dialog";
import { Check } from "lucide-react";
import {
  cloneElement,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";

import { useBackLayer } from "../host/mobile";
import type { Choice } from "../state/agent-config";
import { ScrollPane } from "./ScrollPane";

type SheetProps = {
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  finalFocus?: ComponentProps<typeof Dialog.Popup>["finalFocus"];
  children: ReactNode;
};

export function Sheet({ label, open, onOpenChange, finalFocus, children }: SheetProps) {
  useBackLayer(open, () => onOpenChange(false));
  return (
    <Dialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="scrim" />
        <Dialog.Popup className="sheet" aria-label={label} finalFocus={finalFocus}>
          <Dialog.Close className="sheet-handle" aria-label="Close" />
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type SheetActionProps = {
  icon?: ReactNode;
  negative?: boolean;
  disabled?: boolean;
  onSelect: () => void;
  children: ReactNode;
};

export function SheetAction(props: SheetActionProps) {
  const { icon, negative = false, disabled = false, onSelect, children } = props;
  return (
    <Dialog.Close
      className="sheet-row"
      data-click-guard
      data-negative={negative || undefined}
      disabled={disabled}
      onClick={onSelect}
    >
      {icon}
      <span className="truncate">{children}</span>
    </Dialog.Close>
  );
}

type SheetOptionProps = {
  selected: boolean;
  role?: "radio" | "checkbox";
  title?: string;
  onSelect: () => void;
  children: ReactNode;
};

export function SheetOption(props: SheetOptionProps) {
  const { selected, role = "radio", title, onSelect, children } = props;
  return (
    <button
      type="button"
      role={role}
      aria-checked={selected}
      className="sheet-row"
      title={title}
      onClick={onSelect}
    >
      {children}
      {selected && <Check size={14} className="sheet-check" aria-hidden />}
    </button>
  );
}

type SelectSheetProps = {
  label: string;
  choices: readonly Choice[];
  value: string;
  trigger: ReactElement<{ onClick?: () => void }>;
  onChange: (value: string) => void;
};

export function SelectSheet({ label, choices, value, trigger, onChange }: SelectSheetProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {cloneElement(trigger, { onClick: () => setOpen(true) })}
      <Sheet label={label} open={open} onOpenChange={setOpen}>
        <h2 className="sheet-title">{label}</h2>
        <ScrollPane>
          <div className="sheet-rows" role="radiogroup" aria-label={label}>
            {choices.map((choice) => (
              <SheetOption
                key={choice.value}
                selected={choice.value === value}
                onSelect={() => {
                  onChange(choice.value);
                  setOpen(false);
                }}
              >
                <span className="truncate">{choice.name}</span>
              </SheetOption>
            ))}
          </div>
        </ScrollPane>
      </Sheet>
    </>
  );
}
