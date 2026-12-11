export interface DecisionOption {
  readonly label: string;
  readonly text: string;
}

export interface Decision {
  readonly id: string;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly tappable: boolean;
}

const PATTERN = /^(D-[0-9a-fA-F]{4}):\s*([\s\S]*?)\s*Options:\s*(.+?)[.。]?$/;
const LABEL_END = /: |（| \(/;

export function parseDecision(summary: string): Decision | null {
  const m = PATTERN.exec(summary.trim());
  if (m === null) return null;
  const [, id = "", question = "", list = ""] = m;
  const options = list.split(", ").map((text) => ({ label: text.split(LABEL_END, 1)[0] ?? "", text }));
  const labels = options.map((o) => o.label);
  const described = options.filter((o) => o.label !== o.text).length;
  const tappable =
    labels.every((l) => l !== "" && !/[\s/,]/.test(l)) &&
    new Set(labels).size === labels.length &&
    (described === 0 || described === options.length);
  return { id, question, options, tappable };
}

export const fill = (d: Decision, label: string): string => `${d.id}: ${label}`;

export const draftIsEmptyOrFill = (d: Decision, draft: string): boolean =>
  draft === "" || d.options.some((o) => draft === fill(d, o.label));
