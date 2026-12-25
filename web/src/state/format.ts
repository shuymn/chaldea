import type { ToolCounts, TurnResult } from "./protocol";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export function formatDuration(milliseconds: number): string {
  const seconds = milliseconds / 1000;
  if (seconds < 9.95) {
    return `${seconds.toFixed(1)}s`;
  }
  const whole = Math.round(seconds);
  if (whole < 60) {
    return `${whole}s`;
  }
  const minutes = Math.floor(whole / 60);
  return minutes < 60
    ? `${minutes}m ${whole % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatElapsed(since: string, now: number): string {
  const elapsed = now - Date.parse(since);
  if (elapsed < minute) {
    return "now";
  }
  if (elapsed < hour) {
    return `${Math.floor(elapsed / minute)}m`;
  }
  return elapsed < day ? `${Math.floor(elapsed / hour)}h` : `${Math.floor(elapsed / day)}d`;
}

const pad = (value: number) => String(value).padStart(2, "0");

export function formatClock(timestamp: string): string {
  const date = new Date(timestamp);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const activities: [keyof ToolCounts, verb: string, noun: string][] = [
  ["read", "read", "file"],
  ["edit", "edited", "file"],
  ["execute", "ran", "command"],
  ["other", "used", "tool"],
];

const endings: Record<string, string> = {
  cancelled: "Stopped",
  max_tokens: "Token limit reached",
  max_turn_requests: "Request limit reached",
  refusal: "Refused",
};

function endingLabel(stopReason: string | undefined): string {
  return !stopReason || stopReason === "end_turn"
    ? ""
    : (endings[stopReason] ?? `Ended: ${stopReason}`);
}

export function foldSummary({ tools, durationMs = 0, stopReason }: TurnResult): string {
  const duration = formatDuration(durationMs);
  const phrases = activities.flatMap(([key, verb, noun]) => {
    const count = tools?.[key] ?? 0;
    return count === 0 ? [] : [`${verb} ${count} ${noun}${count === 1 ? "" : "s"}`];
  });
  const ending = endingLabel(stopReason);
  if (phrases.length === 0) {
    return ending ? `${ending} · ${duration}` : `Worked for ${duration}`;
  }
  const activity = phrases.join(", ");
  const summary = `${activity.charAt(0).toUpperCase()}${activity.slice(1)} · ${duration}`;
  return ending ? `${ending} · ${summary}` : summary;
}
