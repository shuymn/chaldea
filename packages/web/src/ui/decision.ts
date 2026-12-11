export interface DecisionOption {
  readonly label: string;
  readonly text: string;
}

export interface Decision {
  readonly id: string;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  /** Every label is non-empty, without whitespace or `/`, so each can be an answer button. */
  readonly tappable: boolean;
}

const PATTERN = /^(D-[0-9a-fA-F]{4}):\s*([\s\S]*?)\s*Options:\s*(.+?)[.。]?$/;
const LABEL_END = /:|（| \(/;

export function parseDecision(summary: string): Decision | null {
  const m = PATTERN.exec(summary.trim());
  if (m === null) return null;
  const [, id = "", question = "", list = ""] = m;
  const options = list
    .split(", ")
    .filter((o) => o !== "")
    .map((text) => ({ label: text.split(LABEL_END, 1)[0] ?? "", text }));
  const tappable = options.length > 0 && options.every((o) => o.label !== "" && !/[\s/]/.test(o.label));
  return { id, question, options, tappable };
}

/** The draft an option tap writes: the owner's answer form in the role skill. */
export const fill = (d: Decision, label: string): string => `${d.id}: ${label}`;

/** The draft holds nothing the owner typed: it is empty, or a previous fill of `d`. */
export const fillable = (d: Decision, draft: string): boolean =>
  draft === "" || d.options.some((o) => draft === fill(d, o.label));
