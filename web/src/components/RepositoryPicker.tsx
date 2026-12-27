import { Combobox } from "@base-ui/react/combobox";
import { Check, Search, X } from "lucide-react";
import { useRef, type ReactElement } from "react";

import { useImeGuard } from "../input/useImeGuard";
import type { Repository } from "../state/protocol";
import { baseName } from "../state/sessions";
import { ScrollPane } from "./ScrollPane";

type RepositoryPickerProps = {
  repositories: readonly Repository[];
  trigger: ReactElement;
  label: string;
} & (
  | { multiple?: false; value: string; onChange: (path: string) => void }
  | { multiple: true; value: string[]; onChange: (paths: string[]) => void }
);

type Selection = { value: readonly string[]; onChange: (paths: string[]) => void };

type NameOf = (path: string) => string;

export function repositoryNames(repositories: readonly Repository[]): NameOf {
  const names = new Map(repositories.map(({ path, name }) => [path, name]));
  return (path) => names.get(path) ?? baseName(path);
}

function AddedRepositories(props: Selection & { nameOf: NameOf }) {
  const { nameOf, value, onChange } = props;
  return (
    <div className="picker-added" role="group" aria-label="Added repositories">
      <div className="picker-added-heading">
        <span>Added · {value.length}</span>
        <button type="button" className="picker-clear" onClick={() => onChange([])}>
          Clear all
        </button>
      </div>
      <ScrollPane fade>
        {value.map((path) => {
          const name = nameOf(path);
          return (
            <button
              key={path}
              type="button"
              className="picker-added-item"
              title={path}
              aria-label={`Remove ${name}`}
              onClick={() => onChange(value.filter((other) => other !== path))}
            >
              <span className="truncate">{name}</span>
              <X size={12} aria-hidden />
            </button>
          );
        })}
      </ScrollPane>
    </div>
  );
}

function PickerPopup(props: { label: string; nameOf: NameOf; added?: Selection }) {
  const { label, nameOf, added } = props;
  const ime = useImeGuard();
  const input = useRef<HTMLInputElement>(null);
  return (
    <Combobox.Portal>
      <Combobox.Positioner className="floating" align="start" sideOffset={4}>
        <Combobox.Popup className="menu picker" aria-label={label}>
          <div className="picker-search">
            <Search size={14} aria-hidden />
            <Combobox.Input
              autoComplete="off"
              data-1p-ignore
              ref={input}
              className="picker-input"
              placeholder="Search repositories"
              aria-label="Search repositories"
              onCompositionEnd={ime.onCompositionEnd}
              onKeyDown={ime.onKeyDown}
            />
          </div>
          {added !== undefined && added.value.length > 0 && (
            <AddedRepositories
              nameOf={nameOf}
              value={added.value}
              onChange={(paths) => {
                added.onChange(paths);
                input.current?.focus();
              }}
            />
          )}
          <Combobox.Empty>
            <div className="menu-empty">No repositories found</div>
          </Combobox.Empty>
          <ScrollPane fade>
            <Combobox.List className="picker-list">
              {(path: string) => (
                <Combobox.Item key={path} value={path} className="menu-item" title={path}>
                  <span className="truncate">{nameOf(path)}</span>
                  <Combobox.ItemIndicator className="menu-check">
                    <Check size={12} aria-hidden />
                  </Combobox.ItemIndicator>
                </Combobox.Item>
              )}
            </Combobox.List>
          </ScrollPane>
        </Combobox.Popup>
      </Combobox.Positioner>
    </Combobox.Portal>
  );
}

export function RepositoryPicker(props: RepositoryPickerProps) {
  const { repositories, trigger, label } = props;
  const nameOf = repositoryNames(repositories);
  const shared = {
    items: repositories.map(({ path }) => path),
    itemToStringLabel: nameOf,
    autoHighlight: true,
  };
  const anchor = <Combobox.Trigger render={trigger} aria-label={label} />;
  return props.multiple ? (
    <Combobox.Root {...shared} multiple value={props.value} onValueChange={props.onChange}>
      {anchor}
      <PickerPopup label={label} nameOf={nameOf} added={props} />
    </Combobox.Root>
  ) : (
    <Combobox.Root
      {...shared}
      value={props.value || null}
      onValueChange={(path: string | null) => path !== null && props.onChange(path)}
    >
      {anchor}
      <PickerPopup label={label} nameOf={nameOf} />
    </Combobox.Root>
  );
}
