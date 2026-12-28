import { Checkbox } from "@base-ui/react/checkbox";
import { Popover } from "@base-ui/react/popover";
import { Check, ListFilter } from "lucide-react";
import { useState } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useMobile } from "../host/posture";
import { surfaceKey } from "../host/surface";
import { defaultFilter, isFiltering, type SessionFilter } from "../state/sessions";
import { filterPreference, useFilter } from "./preferences";
import { Sheet } from "./Sheet";

function FilterChoices() {
  const daemon = useDaemon();
  const hosts = useDaemonState((state) => state.hosts);
  const filter = useFilter();
  const save = (changes: Partial<SessionFilter>) =>
    daemon.savePreference(surfaceKey(filterPreference), { ...filter, ...changes });
  const hostChoices = [{ id: null, name: "All hosts" }, ...hosts];
  const inclusions = [
    { key: "includeSettled", label: "Include Settled" },
    { key: "includeArchived", label: "Include Archived" },
  ] as const;

  return (
    <>
      <div className="filter-heading">
        <span>Host</span>
        <button
          type="button"
          className="filter-reset"
          onClick={() => save(defaultFilter)}
          disabled={!isFiltering(filter)}
        >
          Reset all
        </button>
      </div>
      <div role="radiogroup" aria-label="Host">
        {hostChoices.map(({ id, name }) => (
          <button
            key={id ?? "all"}
            type="button"
            role="radio"
            aria-checked={filter.host === id}
            className="agent-option"
            onClick={() => save({ host: id })}
          >
            <span className="truncate">{name}</span>
            {filter.host === id && <Check size={12} aria-hidden />}
          </button>
        ))}
      </div>
      <div className="menu-separator" />
      {inclusions.map(({ key, label }) => (
        <label key={key} className="filter-inclusion">
          {label}
          <Checkbox.Root
            className="checkbox"
            checked={filter[key]}
            onCheckedChange={(checked) => save({ [key]: checked })}
          >
            <Checkbox.Indicator className="checkbox-indicator">
              <Check size={12} aria-hidden />
            </Checkbox.Indicator>
          </Checkbox.Root>
        </label>
      ))}
    </>
  );
}

export function FilterPopover() {
  const mobile = useMobile();
  const [open, setOpen] = useState(false);
  const filtering = isFiltering(useFilter()) || undefined;
  if (mobile) {
    return (
      <>
        <button
          type="button"
          className="icon-button filter-trigger"
          aria-label="Filter"
          data-filtering={filtering}
          onClick={() => setOpen(true)}
        >
          <ListFilter size={16} aria-hidden />
        </button>
        <Sheet label="Filter sessions" open={open} onOpenChange={setOpen}>
          <div className="filter-sheet">
            <FilterChoices />
          </div>
        </Sheet>
      </>
    );
  }
  return (
    <Popover.Root>
      <Popover.Trigger
        className="icon-button filter-trigger"
        aria-label="Filter"
        data-filtering={filtering}
      >
        <ListFilter size={14} aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="floating" align="start" sideOffset={8}>
          <Popover.Popup className="popover filter-popover" aria-label="Filter sessions">
            <FilterChoices />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
