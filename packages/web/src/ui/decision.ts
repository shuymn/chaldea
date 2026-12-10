// A decision a role reported in its task summary, in the role skill's documented form
// `D-xxxx: <question> Options: <a>, <b>.` Presentation only: nothing parsed here enters sync
// or a command.

export interface Decision {
  readonly id: string;
  readonly question: string;
  readonly options: readonly string[];
}

const PATTERN = /^(D-[0-9a-fA-F]{4}):\s*([\s\S]*?)\s*Options:\s*(.+?)[.。]?$/;

export function parseDecision(summary: string): Decision | null {
  const m = PATTERN.exec(summary.trim());
  if (m === null) return null;
  const [, id = "", question = "", list = ""] = m;
  const options = list
    .split(", ")
    .filter((o) => o.trim() !== "")
    .map((o) => o.split(/:|（| \(/, 1)[0]?.trim() ?? "");
  return { id, question, options };
}
