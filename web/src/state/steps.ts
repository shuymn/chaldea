import type {
  DiffContent,
  PermissionOption,
  ToolContent,
  ToolCounts,
  ToolLocation,
  ToolPayload,
} from "./protocol";
import { plainLine } from "./plain-line";

export type ToolStep = {
  type: "tool";
  id: string;
  name: string;
  title: string;
  kind: string;
  status: string;
  locations: ToolLocation[];
  rawInput: Record<string, unknown>;
  rawOutput: unknown;
  content: ToolContent[];
  toolResponse: string;
  terminalOutput: string;
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
};
export type ThoughtStep = {
  type: "thought";
  id: string;
  messageId: string;
  text: string;
  startedAt: string;
  endedAt: string;
};
export type Step = ToolStep | ThoughtStep;

export type DiffRow = { type: "context" | "added" | "removed" | "gap" | "file"; text: string };
export type DiffStat = { added: number; removed: number };
export type StepDetail = {
  thought: string;
  diff: DiffRow[];
  fullCommand: string;
  output: string;
};
export type StepAction =
  | "read"
  | "search"
  | "fetch"
  | "edit"
  | "write"
  | "delete"
  | "move"
  | "execute"
  | "think"
  | "other";
export type StepCategory = "read" | "search" | "edit" | "execute" | "thought" | "other";
export type StepIcon =
  | "file"
  | "pencil"
  | "trash"
  | "search"
  | "globe"
  | "terminal"
  | "sparkles"
  | "wrench";
export type StepView = {
  category: StepCategory;
  icon: StepIcon;
  verb: string;
  request: string;
  target: string;
  failed: boolean;
  diffStat: DiffStat | null;
  exitCode: number | null;
  durationMs: number | null;
  detail: StepDetail;
  hasDetail: boolean;
};

type Fields = Record<string, unknown>;
type ActionStyle = Pick<StepView, "category" | "icon" | "request"> & {
  active: string;
  settled: string;
};

const actions: Record<StepAction, ActionStyle> = {
  read: {
    category: "read",
    icon: "file",
    active: "Reading",
    settled: "Read",
    request: "Read file",
  },
  search: {
    category: "search",
    icon: "search",
    active: "Searching",
    settled: "Searched",
    request: "Search",
  },
  fetch: {
    category: "search",
    icon: "globe",
    active: "Fetching",
    settled: "Fetched",
    request: "Fetch URL",
  },
  edit: {
    category: "edit",
    icon: "pencil",
    active: "Editing",
    settled: "Edited",
    request: "Edit file",
  },
  write: {
    category: "edit",
    icon: "pencil",
    active: "Writing",
    settled: "Wrote",
    request: "Write file",
  },
  delete: {
    category: "edit",
    icon: "trash",
    active: "Deleting",
    settled: "Deleted",
    request: "Delete file",
  },
  move: {
    category: "edit",
    icon: "pencil",
    active: "Moving",
    settled: "Moved",
    request: "Move file",
  },
  execute: {
    category: "execute",
    icon: "terminal",
    active: "Running",
    settled: "Ran",
    request: "Run command",
  },
  think: {
    category: "thought",
    icon: "sparkles",
    active: "Thinking",
    settled: "Thought",
    request: "Think",
  },
  other: {
    category: "other",
    icon: "wrench",
    active: "",
    settled: "",
    request: "Use tool",
  },
};

const commandLimit = 96;
const targetLimit = 120;
const contextLines = 3;
const maxEdits = 1000;

const placeholderTitle = "Terminal";
const writeTools = new Set(["Write", "write_file"]);
const searchFields = ["pattern", "query", "url"];
const escapeCharacter = String.fromCharCode(27);
const ansiSequence = new RegExp(`${escapeCharacter}\\[[0-9;?]*[a-zA-Z]`, "g");
const emptyOutput =
  /^\s*(?:\(Bash completed with no output\)|Command exited with code \d+\.\s+No output from the command\.)\s*$/;
const outerFence = /^(`{3,})[^\n]*\n([\s\S]*?)\n?\1$/;
const shellInvocation =
  /^(?:\/usr\/bin\/env\s+)?(?:\/bin\/)?(?:z|ba)?sh\s+-(?:l?c|cl)\s+([\s\S]+)$/;
const leadingVerb =
  /^(?:read(?:ing)?|search(?:ed|ing)?(?: for)?|(?:fetch|fetched|fetching)|edit(?:ed|ing)?|writ(?:e|ing)|wrote|delet(?:e|ed|ing)|mov(?:e|ed|ing))\s+/i;
const heredocMarker = /\s*<<-?\s*(['"]?)\w+\1\s*$/;
const titleRange = /\s*\((\d+)\s*-\s*(\d+)\)\s*$/;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const fieldsOf = (value: unknown): Fields => (isFields(value) ? value : {});
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
const numberOf = (value: unknown): number | null => (typeof value === "number" ? value : null);
const terminalText = (value: unknown): string => textOf(value) || textOf(fieldsOf(value).data);

export const isSettled = (step: Step): boolean => step.type === "thought" || step.endedAt !== null;

function newStep(id: string, startedAt: string): ToolStep {
  return {
    type: "tool",
    id,
    name: "",
    title: "",
    kind: "",
    status: "",
    locations: [],
    rawInput: {},
    rawOutput: null,
    content: [],
    toolResponse: "",
    terminalOutput: "",
    exitCode: null,
    startedAt,
    endedAt: null,
  };
}

export function spliceText(text: string, chunk: string, offset = text.length): string {
  const covered = offset + chunk.length <= text.length;
  return covered || offset > text.length ? text : text.slice(0, offset) + chunk;
}

export function mergeTool(
  existing: ToolStep | undefined,
  payload: ToolPayload,
  createdAt: string,
  offset?: number,
): ToolStep {
  const step = existing ?? newStep(payload.toolCallId, createdAt);
  const { _meta } = payload;
  const meta = _meta ?? {};
  const response = fieldsOf(fieldsOf(meta.claudeCode).toolResponse);
  const status = payload.status || step.status;
  const finished = status === "completed" || status === "failed";
  return {
    ...step,
    name: payload.name || step.name,
    title: payload.title || step.title,
    kind: payload.kind || step.kind,
    status,
    locations: payload.locations?.length ? payload.locations : step.locations,
    rawInput: { ...step.rawInput, ...payload.rawInput },
    rawOutput: payload.rawOutput ?? step.rawOutput,
    content: payload.content?.length ? payload.content : step.content,
    toolResponse:
      [response.stdout, response.stderr].map(textOf).filter(Boolean).join("\n") ||
      step.toolResponse,
    terminalOutput:
      terminalText(meta.terminal_output) ||
      spliceText(step.terminalOutput, terminalText(meta.terminal_output_delta), offset),
    exitCode:
      numberOf(fieldsOf(meta.terminal_exit).exit_code) ??
      numberOf(fieldsOf(payload.rawOutput).exit_code) ??
      step.exitCode,
    endedAt: finished ? (step.endedAt ?? createdAt) : null,
  };
}

function unquoteWord(word: string): string {
  const segment = /'([^']*)'|"([^"\\]*(?:\\[\s\S][^"\\]*)*)"|\\([\s\S])/y;
  let text = "";
  while (segment.lastIndex < word.length) {
    const match = segment.exec(word);
    if (!match) {
      return word;
    }
    text += match[1] ?? match[2]?.replaceAll(/\\(["\\$`])/g, "$1") ?? match[3];
  }
  return text;
}

export function unwrapShellCommand(command: string): string {
  const trimmed = command.trim();
  const script = shellInvocation.exec(trimmed)?.[1];
  return script === undefined ? trimmed : unquoteWord(script).trim();
}

export function displayPath(path: string, cwd: string): string {
  if (cwd === "") {
    return path;
  }
  if (path === cwd) {
    return ".";
  }
  return path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
}

const firstLine = (text: string): string => (text.trim().split("\n", 1)[0] ?? "").trim();

const ellipsize = (text: string): string =>
  `${[...text]
    .slice(0, targetLimit - 2)
    .join("")
    .trimEnd()} …`;
const clip = (text: string): string => ([...text].length > targetLimit ? ellipsize(text) : text);

function commandTarget(command: string): string {
  const line = firstLine(command).replace(heredocMarker, "");
  return !command.includes("\n") && [...line].length <= commandLimit ? line : ellipsize(line);
}

const shellCommand = ({ rawInput }: ToolStep): string =>
  textOf(rawInput.command) || textOf(rawInput.CommandLine);

function actionOf(step: ToolStep, diffs: DiffContent[]): StepAction {
  switch (step.kind) {
    case "read":
    case "search":
    case "fetch":
    case "delete":
    case "move":
      return step.kind;
    case "edit":
      return writeTools.has(step.name) || (diffs[0] && !diffs[0].oldText) ? "write" : "edit";
    default:
      return step.kind === "execute" || shellCommand(step) !== "" ? "execute" : "other";
  }
}

const strippedTitle = (step: ToolStep): string =>
  firstLine(step.title).replace(titleRange, "").replace(leadingVerb, "");

function readTarget(step: ToolStep, cwd: string): string {
  const location = step.locations[0];
  const range = titleRange.exec(firstLine(step.title));
  const line = location?.line ? `:${location.line}` : "";
  const suffix = range ? `:${range[1]}-${range[2]}` : line;
  return displayPath(location?.path ?? strippedTitle(step), cwd) + suffix;
}

function searchTarget(step: ToolStep): string {
  const field = searchFields.map((name) => textOf(step.rawInput[name])).find(Boolean);
  return clip(firstLine(field ?? strippedTitle(step)));
}

function commandOf(step: ToolStep): string {
  const title = step.title === placeholderTitle ? "" : step.title;
  return unwrapShellCommand(shellCommand(step) || title);
}

function cleanOutput(text: string): string {
  return emptyOutput.test(text) ? "" : text.replaceAll(ansiSequence, "").trimEnd();
}

function contentOutput(step: ToolStep): string {
  return step.content
    .flatMap((item) => (item.type === "content" && item.content?.text ? [item.content.text] : []))
    .filter((text) => text !== step.rawInput.description)
    .map((text) => cleanOutput(outerFence.exec(text.trim())?.[2] ?? text))
    .filter(Boolean)
    .join("\n");
}

function outputOf(step: ToolStep): string {
  return (
    cleanOutput(step.terminalOutput) ||
    cleanOutput(textOf(step.rawOutput) || textOf(fieldsOf(step.rawOutput).output)) ||
    cleanOutput(step.toolResponse) ||
    contentOutput(step)
  );
}

const splitLines = (text: string): string[] =>
  text === "" ? [] : text.replace(/\n$/, "").split("\n");

const row = (type: DiffRow["type"]) => (text: string) => ({ type, text });

function previousDiagonal(
  frontier: Int32Array,
  origin: number,
  edits: number,
  diagonal: number,
): number {
  const below = frontier[origin + diagonal - 1] ?? 0;
  const above = frontier[origin + diagonal + 1] ?? 0;
  return diagonal === -edits || (diagonal !== edits && below < above) ? diagonal + 1 : diagonal - 1;
}

function shortestEdit(before: string[], after: string[]): DiffRow[] {
  const limit = Math.min(before.length + after.length, maxEdits);
  const origin = limit + 1;
  const frontier = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let edits = 0; edits <= limit; edits++) {
    trace.push(frontier.slice());
    for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
      const from = previousDiagonal(frontier, origin, edits, diagonal);
      let x = frontier[origin + from]! + (from < diagonal ? 1 : 0);
      while (
        x < before.length &&
        x - diagonal < after.length &&
        before[x] === after[x - diagonal]
      ) {
        x++;
      }
      frontier[origin + diagonal] = x;
      if (x >= before.length && x - diagonal >= after.length) {
        return retrace(before, after, trace, origin);
      }
    }
  }
  return [...before.map(row("removed")), ...after.map(row("added"))];
}

function retrace(
  before: string[],
  after: string[],
  trace: Int32Array[],
  origin: number,
): DiffRow[] {
  const reversed: DiffRow[] = [];
  let x = before.length;
  let y = after.length;
  for (let edits = trace.length - 1; edits >= 0; edits--) {
    const frontier = trace[edits]!;
    const from = previousDiagonal(frontier, origin, edits, x - y);
    const fromX = frontier[origin + from]!;
    while (x > fromX && y > fromX - from) {
      reversed.push({ type: "context", text: before[--x]! });
      y--;
    }
    if (edits > 0) {
      reversed.push(
        x > fromX ? { type: "removed", text: before[--x]! } : { type: "added", text: after[--y]! },
      );
    }
  }
  return reversed.toReversed();
}

export function diffLines(oldText: string, newText: string): DiffRow[] {
  const before = splitLines(oldText);
  const after = splitLines(newText);
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) {
    head++;
  }
  let tail = 0;
  while (tail < shorter - head && before.at(-1 - tail) === after.at(-1 - tail)) {
    tail++;
  }
  return [
    ...before.slice(0, head).map(row("context")),
    ...shortestEdit(
      before.slice(head, before.length - tail),
      after.slice(head, after.length - tail),
    ),
    ...before.slice(before.length - tail).map(row("context")),
  ];
}

export function diffHunks(rows: DiffRow[]): DiffRow[] {
  const changes = rows.flatMap(({ type }, index) => (type === "context" ? [] : [index]));
  const hunks: DiffRow[] = [];
  let end = 0;
  for (const change of changes) {
    const start = Math.max(end, change - contextLines);
    const hidden = hunks.length === 0 ? 0 : start - end;
    if (hidden === 1) {
      hunks.push(rows[end]!);
    } else if (hidden > 1) {
      hunks.push({ type: "gap", text: `⋯ ${hidden} unmodified lines` });
    }
    const next = Math.min(rows.length, change + contextLines + 1);
    hunks.push(...rows.slice(start, next));
    end = Math.max(end, next);
  }
  return hunks;
}

function describeDiffs(diffs: DiffContent[], cwd: string) {
  const files = diffs.map(({ path = "", oldText, newText }) => ({
    path: displayPath(path, cwd),
    rows: diffLines(oldText ?? "", newText ?? ""),
  }));
  const rows = files.flatMap((file) => file.rows);
  const count = (type: DiffRow["type"]) => rows.filter((item) => item.type === type).length;
  return {
    stat: files.length === 0 ? null : { added: count("added"), removed: count("removed") },
    rows: files.flatMap(({ path, rows: lines }) => [
      ...(files.length > 1 ? [{ type: "file" as const, text: path }] : []),
      ...diffHunks(lines),
    ]),
  };
}

const elapsed = (step: Step): number | null =>
  step.endedAt === null ? null : Date.parse(step.endedAt) - Date.parse(step.startedAt);

function presentThought(step: ThoughtStep, active: boolean): StepView {
  const { active: thinking, settled, ...style } = actions.think;
  return {
    ...style,
    verb: active ? thinking : settled,
    target: clip(plainLine(firstLine(step.text))),
    failed: false,
    diffStat: null,
    exitCode: null,
    durationMs: elapsed(step),
    detail: { thought: step.text, diff: [], fullCommand: "", output: "" },
    hasDetail: true,
  };
}

export function presentStep(
  step: Step,
  { cwd, active }: { cwd: string; active: boolean },
): StepView {
  if (step.type === "thought") {
    return presentThought(step, active);
  }
  const diffs = step.content.filter((item) => item.type === "diff");
  const action = actionOf(step, diffs);
  const { active: running, settled, ...style } = actions[action];
  const command = action === "execute" ? commandOf(step) : "";
  const summary = firstLine(textOf(step.rawInput.description) || textOf(step.rawInput.toolSummary));
  const target = () => {
    switch (style.category) {
      case "read":
        return readTarget(step, cwd);
      case "search":
        return searchTarget(step);
      case "edit":
        return displayPath(diffs[0]?.path ?? step.locations[0]?.path ?? strippedTitle(step), cwd);
      case "other":
        return clip(firstLine(step.title) || summary || step.name || "Tool");
      default:
        return command === "" ? clip(summary || "command") : commandTarget(command);
    }
  };
  const failed = step.status === "failed" || (step.exitCode !== null && step.exitCode !== 0);
  const line = target();
  const diff = describeDiffs(diffs, cwd);
  const output = diffs.length > 0 && !failed ? "" : outputOf(step);
  const fullCommand = command === line ? "" : command;
  return {
    ...style,
    verb: active && !isSettled(step) ? running : settled,
    target: line,
    failed,
    diffStat: diff.stat,
    exitCode: step.exitCode,
    durationMs: elapsed(step),
    detail: { thought: "", diff: diff.rows, fullCommand, output },
    hasDetail: diff.rows.length > 0 || output !== "" || fullCommand !== "",
  };
}

export function countTools(steps: readonly Step[]): ToolCounts {
  const counts = { read: 0, search: 0, edit: 0, execute: 0, other: 0 };
  for (const step of steps) {
    if (step.type === "thought") {
      continue;
    }
    switch (step.kind) {
      case "read":
      case "fetch":
        counts.read++;
        break;
      case "search":
        counts.search++;
        break;
      case "edit":
      case "delete":
      case "move":
        counts.edit++;
        break;
      case "execute":
        counts.execute++;
        break;
      default:
        counts.other++;
    }
  }
  return counts;
}

export function permissionWarnings(options: readonly PermissionOption[]): string[] {
  const warnings = options.map(({ _meta }) => textOf(_meta?.["agy.security.warning"]));
  return [...new Set(warnings)].filter((warning) => warning !== "");
}
