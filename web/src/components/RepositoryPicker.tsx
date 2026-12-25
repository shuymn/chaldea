import { Combobox } from "@base-ui/react/combobox";
import { Check, Search } from "lucide-react";
import type { ReactElement } from "react";

import { useImeGuard } from "../input/useImeGuard";
import type { Repository } from "../state/protocol";

type RepositoryPickerProps = {
  repositories: readonly Repository[];
  trigger: ReactElement;
  label: string;
} & (
  | { multiple?: false; value: string; onChange: (path: string) => void }
  | { multiple: true; value: string[]; onChange: (paths: string[]) => void }
);

type Names = ReadonlyMap<string, string>;

function PickerPopup({ label, names }: { label: string; names: Names }) {
  const ime = useImeGuard();
  return (
    <Combobox.Portal>
      <Combobox.Positioner className="floating" align="start" sideOffset={4}>
        <Combobox.Popup className="menu picker" aria-label={label}>
          <div className="picker-search">
            <Search size={14} aria-hidden />
            <Combobox.Input
              className="picker-input"
              placeholder="Search repositories"
              aria-label="Search repositories"
              onCompositionEnd={ime.onCompositionEnd}
              onKeyDown={ime.onKeyDown}
            />
          </div>
          <Combobox.Empty>
            <div className="menu-empty">No repositories found</div>
          </Combobox.Empty>
          <Combobox.List className="picker-list">
            {(path: string) => (
              <Combobox.Item key={path} value={path} className="menu-item" title={path}>
                <span className="truncate">{names.get(path)}</span>
                <Combobox.ItemIndicator className="menu-check">
                  <Check size={12} aria-hidden />
                </Combobox.ItemIndicator>
              </Combobox.Item>
            )}
          </Combobox.List>
        </Combobox.Popup>
      </Combobox.Positioner>
    </Combobox.Portal>
  );
}

export function RepositoryPicker(props: RepositoryPickerProps) {
  const { repositories, trigger, label } = props;
  const names: Names = new Map(repositories.map(({ path, name }) => [path, name]));
  const shared = {
    items: [...names.keys()],
    itemToStringLabel: (path: string) => names.get(path) ?? path,
    autoHighlight: true,
  };
  const content = (
    <>
      <Combobox.Trigger render={trigger} aria-label={label} />
      <PickerPopup label={label} names={names} />
    </>
  );
  return props.multiple ? (
    <Combobox.Root {...shared} multiple value={props.value} onValueChange={props.onChange}>
      {content}
    </Combobox.Root>
  ) : (
    <Combobox.Root
      {...shared}
      value={props.value || null}
      onValueChange={(path: string | null) => path !== null && props.onChange(path)}
    >
      {content}
    </Combobox.Root>
  );
}
