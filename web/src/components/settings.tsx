import type { ReactNode } from "react";

export type Row = { key: string; label: string; content: ReactNode };
export type Section = { key: string; name: string; actions?: ReactNode; rows: Row[] };

export function setting(label: string, control: ReactNode): Row {
  return {
    key: label,
    label,
    content: (
      <div className="settings-row">
        <span className="settings-label">{label}</span>
        {control}
      </div>
    ),
  };
}

export function note(text: string): Row {
  return {
    key: text,
    label: text,
    content: (
      <div className="settings-row">
        <span className="settings-note">{text}</span>
      </div>
    ),
  };
}
