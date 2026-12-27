import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown } from "lucide-react";

import type { ReactNode } from "react";

import { useMobile } from "../host/posture";
import type { Choice } from "../state/agent-config";
import { ScrollPane } from "./ScrollPane";
import { SelectSheet } from "./Sheet";

type GhostSelectProps = {
  label: string;
  choices: readonly Choice[];
  value: string;
  chip?: ReactNode;
  onChange: (value: string) => void;
};

export function GhostSelect({ label, choices, value, chip, onChange }: GhostSelectProps) {
  const mobile = useMobile();
  const selected = choices.find((choice) => choice.value === value);
  const shape = {
    className: chip === undefined ? "ghost-trigger ghost-select" : "host-chip",
    "aria-label": label,
    disabled: choices.length === 0,
  };
  const content = (
    <>
      {chip}
      <span className="truncate">{selected?.name ?? "—"}</span>
      {chip === undefined && <ChevronDown size={12} aria-hidden />}
    </>
  );
  if (mobile) {
    const trigger = (
      <button type="button" {...shape}>
        {content}
      </button>
    );
    return <SelectSheet {...{ label, choices, value, onChange, trigger }} />;
  }
  return (
    <Menu.Root>
      <Menu.Trigger {...shape}>{content}</Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          className="floating"
          align={chip === undefined ? "end" : "start"}
          sideOffset={4}
        >
          <Menu.Popup className="menu" aria-label={label}>
            <ScrollPane>
              <Menu.RadioGroup value={value} onValueChange={(next: string) => onChange(next)}>
                {choices.map((choice) => (
                  <Menu.RadioItem
                    key={choice.value}
                    value={choice.value}
                    className="menu-item"
                    closeOnClick
                  >
                    <span className="truncate">{choice.name}</span>
                    <Menu.RadioItemIndicator className="menu-check">
                      <Check size={12} aria-hidden />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </ScrollPane>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
