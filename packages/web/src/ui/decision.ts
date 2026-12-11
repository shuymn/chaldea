export interface Decision {
  readonly id: string;
  readonly question: string;
}

const PATTERN = /^(D-[0-9a-fA-F]{4}):\s*([\s\S]*?)\s*Options:\s*(.+?)[.。]?$/;

export function parseDecision(summary: string): Decision | null {
  const m = PATTERN.exec(summary.trim());
  if (m === null) return null;
  const [, id = "", question = ""] = m;
  return { id, question };
}
