// The Operate switch (docs/design/t2-terminal.md §2.3, D4, D10): a native
// `<input type="checkbox" switch>` in its label, off on every new socket. No polyfill: where
// `switch` is unsupported it is a checkbox, which suffices.

import type { Ref } from "react";

// React passes the unknown boolean attribute through as written.
const SWITCH = { switch: "" } as Record<string, string>;

export function OperateSwitch(props: {
  ref: Ref<HTMLInputElement>;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="operate flex items-center gap-2">
      <input
        ref={props.ref}
        type="checkbox"
        {...SWITCH}
        checked={props.checked}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.currentTarget.checked)}
      />
      Operate
    </label>
  );
}
