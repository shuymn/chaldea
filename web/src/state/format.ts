import type { ToolCounts, TurnResult } from "./protocol";
import { countTools, isSettled, presentStep, type Step } from "./steps";
import type { ActivitySegment } from "./transcript";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0.1, milliseconds / 1000);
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

export function formatRunning(since: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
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

const sizeUnits = ["B", "KB", "MB", "GB", "TB"];

export function formatSize(bytes: number): string {
  const power = Math.min(bytes < 1 ? 0 : Math.floor(Math.log2(bytes) / 10), sizeUnits.length - 1);
  const value = bytes / 1024 ** power;
  return `${power === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${sizeUnits[power]}`;
}

const pad = (value: number) => String(value).padStart(2, "0");

export function formatClock(timestamp: string): string {
  const date = new Date(timestamp);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const activities: [keyof ToolCounts, verb: string, noun: string][] = [
  ["read", "read", "file"],
  ["search", "searched", "pattern"],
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

function withEnding(activity: string, { durationMs = 0, stopReason }: TurnResult): string {
  return [endingLabel(stopReason), activity, formatDuration(durationMs)]
    .filter(Boolean)
    .join(" · ");
}

export function foldSummary(result: TurnResult): string {
  const { tools, durationMs = 0, stopReason } = result;
  const phrases = activities.flatMap(([key, verb, noun]) => {
    const count = tools?.[key] ?? 0;
    return count === 0 ? [] : [`${verb} ${count} ${noun}${count === 1 ? "" : "s"}`];
  });
  const activity = phrases.join(", ");
  return activity === "" && endingLabel(stopReason) === ""
    ? `Worked for ${formatDuration(durationMs)}`
    : withEnding(`${activity.charAt(0).toUpperCase()}${activity.slice(1)}`, result);
}

export function activitySummary(
  steps: readonly Step[],
  cwd: string,
  ending: Pick<TurnResult, "durationMs" | "stopReason">,
): string {
  const [tool, ...others] = steps.filter((step) => step.type === "tool");
  if (tool === undefined) {
    return withEnding(steps.length > 0 ? "Thought" : "Updated plan", ending);
  }
  if (others.length > 0) {
    return foldSummary({ ...ending, tools: countTools(steps) });
  }
  const { verb, target } = presentStep(tool, { cwd, active: false });
  return withEnding(`${verb} ${target}`.trim(), ending);
}

export function liveActivity(
  { steps, plan }: Pick<ActivitySegment, "steps" | "plan">,
  cwd: string,
): string {
  const current = plan.find(({ status }) => status === "in_progress");
  if (current) {
    const done = plan.filter(({ status }) => status === "completed").length;
    return `${current.content} ${done}/${plan.length}`;
  }
  const step = steps.findLast((candidate) => !isSettled(candidate)) ?? steps.at(-1);
  if (!step) {
    return "Working…";
  }
  const { verb, target } = presentStep(step, { cwd, active: true });
  return `${verb} ${target}`.trim();
}
