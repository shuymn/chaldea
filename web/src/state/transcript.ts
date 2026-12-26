import type {
  Artifact,
  DaemonEvent,
  Handoff,
  LiveFrame,
  PermissionOption,
  PlanEntry,
  PlanUpdate,
  Prompt,
  Questionnaire,
  TranscriptPage,
  TurnResult,
} from "./protocol";
import { readPrompt } from "./prompt";
import { mergeTool, spliceText, type Step, type ThoughtStep, type ToolStep } from "./steps";

export type ActivitySegment = {
  type: "activity";
  id: string;
  startedAt: string;
  endedAt: string;
  steps: Step[];
  plan: PlanEntry[];
};
export type MessageSegment = { type: "message"; id: string; messageId: string; text: string };
export type NoticeSegment = {
  type: "notice";
  id: string;
  severity: "warning" | "error";
  title: string;
  description?: string;
};
export type PromptSegment = { type: "prompt"; id: string; prompt: Prompt; createdAt: string };
export type CompactionSegment = {
  type: "compaction";
  id: string;
  status: string;
  summary: string;
  error: string;
};
export type QuestionSegment = {
  type: "question";
  id: string;
  outcome: "answered" | "declined";
  summary: string;
};
export type TurnSegment =
  | ActivitySegment
  | MessageSegment
  | NoticeSegment
  | PromptSegment
  | CompactionSegment
  | QuestionSegment;
export type Plan = { id: string; entries: PlanEntry[]; markdown: string; path: string };

export type Turn = {
  id: string;
  phase: "running" | "completed" | "failed" | "detached";
  startedAt: string;
  endedAt: string;
  prompt: Prompt | null;
  handoff: Handoff | null;
  artifacts: readonly Artifact[];
  contextReset: boolean;
  segments: TurnSegment[];
  plans: readonly Plan[];
  plan: PlanEntry[];
  result: TurnResult;
};

export type PendingPermission = {
  permissionId: string;
  turnId: string;
  toolCall: ToolStep;
  options: PermissionOption[];
};

export type PendingQuestion = Questionnaire & { turnId: string };

export type Transcript = {
  order: readonly string[];
  turns: Readonly<Record<string, Turn>>;
  permissions: readonly PendingPermission[];
  questions: readonly PendingQuestion[];
  notices: ReadonlySet<string>;
  loaded: boolean;
  seq: number;
  hasEarlier: boolean;
  beforeSeq: number;
};

export type Update = DaemonEvent | LiveFrame;
type EventOf<Kind extends DaemonEvent["kind"]> = Extract<Update, { kind: Kind }>;
type TextKind = "message" | "thought";
type TextUpdate = EventOf<
  "acp/agent.message" | "acp/agent.message.chunk" | "acp/agent.thought" | "acp/agent.thought.chunk"
>;

export const emptyTranscript: Transcript = {
  order: [],
  turns: {},
  permissions: [],
  questions: [],
  notices: new Set(),
  loaded: false,
  seq: 0,
  hasEarlier: false,
  beforeSeq: 0,
};

const isLive = (update: Update): update is LiveFrame => "type" in update;

function markOf(update: Update): string {
  if (!isLive(update)) {
    return String(update.seq);
  }
  return update.kind === "acp/tool.update"
    ? `${update.payload.toolCallId}:${update.createdAt}`
    : (update.payload.segmentId ?? update.createdAt);
}

export function finalMessage(turn: Turn): MessageSegment | undefined {
  return turn.segments.findLast((segment) => segment.type === "message");
}

function turnKey(transcript: Transcript, event: Update): string {
  if (event.turnId !== "") {
    return event.turnId;
  }
  const last = transcript.order.at(-1);
  return last !== undefined && transcript.turns[last]?.phase === "detached"
    ? last
    : `detached:${markOf(event)}`;
}

function changeTurn(
  transcript: Transcript,
  event: Update,
  change: (turn: Turn) => Turn,
  id = turnKey(transcript, event),
): Transcript {
  const existing = transcript.turns[id];
  const turn = existing ?? {
    id,
    phase: event.turnId === "" ? "detached" : "running",
    startedAt: event.createdAt,
    endedAt: event.createdAt,
    prompt: null,
    handoff: null,
    artifacts: [],
    contextReset: false,
    segments: [],
    plans: [],
    plan: [],
    result: {},
  };
  const changed = change(turn);
  return changed === existing
    ? transcript
    : {
        ...transcript,
        order: existing ? transcript.order : [...transcript.order, id],
        turns: { ...transcript.turns, [id]: changed },
      };
}

function changeActivity(
  turn: Turn,
  event: Update,
  change: (activity: ActivitySegment) => Partial<ActivitySegment>,
): Turn {
  const last = turn.segments.at(-1);
  const open = last?.type === "activity" ? last : undefined;
  const { createdAt } = event;
  const activity = open ?? {
    type: "activity",
    id: `activity:${markOf(event)}`,
    startedAt: createdAt,
    endedAt: createdAt,
    steps: [],
    plan: [],
  };
  return {
    ...turn,
    segments: [
      ...(open ? turn.segments.slice(0, -1) : turn.segments),
      { ...activity, endedAt: createdAt, ...change(activity) },
    ],
  };
}

function appendMessage(turn: Turn, messageId: string, text: string, mark: string): Turn {
  const last = turn.segments.at(-1);
  if (
    last?.type === "message" &&
    (messageId === "" || last.messageId === "" || last.messageId === messageId)
  ) {
    const joined = {
      ...last,
      messageId: last.messageId || messageId,
      text: last.text + text,
    };
    return { ...turn, segments: [...turn.segments.slice(0, -1), joined] };
  }
  const taken = turn.segments.some(({ id }) => id === messageId);
  const id = messageId === "" || taken ? `msg:${mark}` : messageId;
  return { ...turn, segments: [...turn.segments, { type: "message", id, messageId, text }] };
}

function appendThought(turn: Turn, event: TextUpdate, text: string): Turn {
  if (!continuesThought(turn)) {
    return openSegment(turn, "thought", `thought:${markOf(event)}`, event, text);
  }
  const messageId = event.payload.messageId ?? "";
  const { createdAt: endedAt } = event;
  return changeActivity(turn, event, ({ steps }) => ({
    steps: steps.map((step, index) => {
      if (step.type !== "thought" || index < steps.length - 1) {
        return step;
      }
      const separator = messageId === step.messageId ? "" : "\n\n";
      return { ...step, messageId, text: step.text + separator + text, endedAt };
    }),
  }));
}

function continuesThought(turn: Turn | undefined): boolean {
  const last = turn?.segments.at(-1);
  return last?.type === "activity" && last.steps.at(-1)?.type === "thought";
}

function writtenText(turn: Turn | undefined, id: string): string | undefined {
  for (const segment of turn?.segments ?? []) {
    if (segment.type === "message" && segment.id === id) {
      return segment.text;
    }
    const thought =
      segment.type === "activity"
        ? segment.steps.find((step) => step.type === "thought" && step.id === id)
        : undefined;
    if (thought?.type === "thought") {
      return thought.text;
    }
  }
  return undefined;
}

function rewriteText(turn: Turn, id: string, text: string, endedAt: string): Turn {
  return {
    ...turn,
    segments: turn.segments.map((segment) => {
      if (segment.type === "message") {
        return segment.id === id ? { ...segment, text } : segment;
      }
      if (segment.type !== "activity" || !segment.steps.some((step) => step.id === id)) {
        return segment;
      }
      const steps = segment.steps.map((step) =>
        step.type === "thought" && step.id === id ? { ...step, text, endedAt } : step,
      );
      return { ...segment, endedAt, steps };
    }),
  };
}

function openSegment(
  turn: Turn,
  kind: TextKind,
  id: string,
  event: TextUpdate,
  text: string,
): Turn {
  const messageId = event.payload.messageId ?? "";
  if (kind === "message") {
    return { ...turn, segments: [...turn.segments, { type: "message", id, messageId, text }] };
  }
  const { createdAt: endedAt } = event;
  const startedAt = event.payload.startedAt ?? endedAt;
  const thought: ThoughtStep = { type: "thought", id, messageId, text, startedAt, endedAt };
  return changeActivity(turn, event, ({ steps, startedAt: opened }) => ({
    startedAt: steps.length === 0 ? startedAt : opened,
    steps: [...steps, thought],
  }));
}

function writeText(transcript: Transcript, kind: TextKind, event: TextUpdate): Transcript {
  const { content, segmentId, messageId } = event.payload;
  const text = content?.text;
  if (!text) {
    return transcript;
  }
  const turn = transcript.turns[turnKey(transcript, event)];
  if (segmentId === undefined) {
    if (kind === "message") {
      return changeTurn(transcript, event, (current) =>
        appendMessage(current, messageId ?? "", text, markOf(event)),
      );
    }
    return text.trim() === "" && !continuesThought(turn)
      ? transcript
      : changeTurn(transcript, event, (current) => appendThought(current, event, text));
  }
  const written = writtenText(turn, segmentId);
  const offset = isLive(event) ? event.offset : undefined;
  if (written === undefined) {
    return offset
      ? transcript
      : changeTurn(transcript, event, (current) =>
          openSegment(current, kind, segmentId, event, text),
        );
  }
  const next = isLive(event) ? spliceText(written, text, offset) : text;
  return next === written
    ? transcript
    : changeTurn(transcript, event, (current) =>
        rewriteText(current, segmentId, next, event.createdAt),
      );
}

function findTool(turn: Turn | undefined, id: string): ToolStep | undefined {
  for (const segment of turn?.segments ?? []) {
    const step =
      segment.type === "activity"
        ? segment.steps.find((item) => item.type === "tool" && item.id === id)
        : undefined;
    if (step?.type === "tool") {
      return step;
    }
  }
  return undefined;
}

const offsetOf = (event: EventOf<"acp/tool.call" | "acp/tool.update">) =>
  isLive(event) ? event.offset : undefined;

function updateTool(turn: Turn, event: EventOf<"acp/tool.call" | "acp/tool.update">): Turn {
  const existing = findTool(turn, event.payload.toolCallId);
  const merged = mergeTool(existing, event.payload, event.createdAt, offsetOf(event));
  if (!existing) {
    return changeActivity(turn, event, ({ steps }) => ({ steps: [...steps, merged] }));
  }
  return {
    ...turn,
    segments: turn.segments.map((segment) =>
      segment.type === "activity" && segment.steps.includes(existing)
        ? {
            ...segment,
            endedAt: event.createdAt,
            steps: segment.steps.map((step) => (step === existing ? merged : step)),
          }
        : segment,
    ),
  };
}

function updatePermissions(
  transcript: Transcript,
  event: EventOf<"acp/tool.call" | "acp/tool.update">,
): Transcript {
  const { payload, createdAt, turnId } = event;
  const concerns = (permission: PendingPermission) =>
    permission.turnId === turnId && permission.toolCall.id === payload.toolCallId;
  return transcript.permissions.some(concerns)
    ? {
        ...transcript,
        permissions: transcript.permissions.map((permission) =>
          concerns(permission)
            ? {
                ...permission,
                toolCall: mergeTool(permission.toolCall, payload, createdAt, offsetOf(event)),
              }
            : permission,
        ),
      }
    : transcript;
}

function changedPlan({ plan, entries, planId = "" }: PlanUpdate): Plan {
  if (plan?.type === "markdown") {
    return { id: plan.planId, entries: [], markdown: plan.content, path: plan.path ?? "" };
  }
  return {
    id: plan?.planId ?? planId,
    entries: plan?.entries ?? entries ?? [],
    markdown: "",
    path: "",
  };
}

const isEmptyPlan = (update: PlanUpdate): boolean => {
  const { entries, markdown } = changedPlan(update);
  return entries.length === 0 && markdown === "";
};

function updatePlan(turn: Turn, event: EventOf<"acp/plan.updated">): Turn {
  const changed = changedPlan(event.payload);
  const known = turn.plans.some(({ id }) => id === changed.id);
  const plans = known
    ? turn.plans.map((plan) => (plan.id === changed.id ? changed : plan))
    : [...turn.plans, changed];
  const plan = plans.flatMap(({ entries }) => entries);
  const planned = { ...turn, plans, plan };
  return plan.length > 0 || turn.segments.at(-1)?.type === "activity"
    ? changeActivity(planned, event, () => ({ plan }))
    : planned;
}

function removePlan(transcript: Transcript, event: EventOf<"acp/plan.updated">): Transcript {
  const { id: planId } = changedPlan(event.payload);
  const current = turnKey(transcript, event);
  const holds = ({ id: turnId, plans }: Turn) =>
    (planId !== "" || turnId === current) && plans.some(({ id }) => id === planId);
  const holding = Object.values(transcript.turns).filter(holds);
  if (holding.length === 0) {
    return transcript;
  }
  const cleared = holding.map((turn) => {
    const plans = turn.plans.filter(({ id }) => id !== planId);
    const plan = plans.flatMap(({ entries }) => entries);
    const last = turn.segments.at(-1);
    const segments =
      last?.type === "activity"
        ? [...turn.segments.slice(0, -1), { ...last, plan }]
        : turn.segments;
    return [turn.id, { ...turn, plans, plan, segments }] as const;
  });
  return { ...transcript, turns: { ...transcript.turns, ...Object.fromEntries(cleared) } };
}

export function planProgress({ entries }: Pick<Plan, "entries">): string {
  const done = entries.filter(({ status }) => status === "completed").length;
  return entries.length === 0 ? "" : `${done}/${entries.length}`;
}

export function compactionLabel({ status }: Pick<CompactionSegment, "status">): string {
  switch (status) {
    case "completed":
      return "Compacted context";
    case "cancelled":
      return "Context compaction cancelled";
    case "failed":
      return "Context compaction failed";
    default:
      return "Compacting context…";
  }
}

const joinedText = (blocks: readonly { text?: string }[]): string =>
  blocks.map(({ text = "" }) => text).join("");

function updateCompaction(turn: Turn, event: EventOf<"acp/compaction.updated">): Turn {
  const { compactionId, status, summary, error, content } = event.payload;
  const id = `compaction:${compactionId}`;
  const isCompaction = (segment: TurnSegment): segment is CompactionSegment =>
    segment.type === "compaction" && segment.id === id;
  const known = turn.segments.find(isCompaction);
  const previous = known ?? {
    type: "compaction",
    id,
    status: "in_progress",
    summary: "",
    error: "",
  };
  const changed: CompactionSegment = {
    ...previous,
    type: "compaction",
    status: status ?? previous.status,
    summary:
      (summary === undefined ? previous.summary : joinedText(summary ?? [])) +
      (content ? joinedText([content]) : ""),
    error: error === undefined ? previous.error : (error ?? ""),
  };
  return {
    ...turn,
    segments: known
      ? turn.segments.map((segment) => (segment === known ? changed : segment))
      : [...turn.segments, changed],
  };
}

function writePrompt(turn: Turn, event: EventOf<"acp/user.message">): Turn {
  const prompt = readPrompt(event.payload);
  if (!turn.prompt && turn.segments.length === 0) {
    return { ...turn, prompt };
  }
  const { createdAt } = event;
  const steered: PromptSegment = {
    type: "prompt",
    id: `prompt:${markOf(event)}`,
    prompt,
    createdAt,
  };
  return { ...turn, segments: [...turn.segments, steered] };
}

function appendNotice(transcript: Transcript, event: EventOf<"acp/notice">): Transcript {
  const { severity = "warning", title, description } = event.payload;
  const key = `${severity}:${title}:${description ?? ""}`;
  if (severity === "info" || transcript.notices.has(key)) {
    return transcript;
  }
  const notice: NoticeSegment = {
    type: "notice",
    id: `notice:${markOf(event)}`,
    severity,
    title,
    ...(description ? { description } : {}),
  };
  return {
    ...changeTurn(transcript, event, (turn) => ({
      ...turn,
      segments: [...turn.segments, notice],
    })),
    notices: new Set([...transcript.notices, key]),
  };
}

function markContextReset(transcript: Transcript, event: EventOf<"session/updated">): Transcript {
  const last = transcript.turns[transcript.order.at(-1) ?? ""];
  const starting = last?.phase === "running" && last.segments.length === 0;
  const id = !event.payload.cleared && starting ? last.id : `reset:${markOf(event)}`;
  return changeTurn(
    { ...transcript, permissions: [], questions: [] },
    event,
    (turn) => ({ ...turn, contextReset: true }),
    id,
  );
}

function resolveQuestion(
  transcript: Transcript,
  event: EventOf<"acp/question.resolved">,
): Transcript {
  const { questionId: resolved, summary = "" } = event.payload;
  const { outcome } = event.payload.outcome;
  const questions = transcript.questions.filter(({ questionId }) => questionId !== resolved);
  if (outcome === "cancelled" || summary === "") {
    return { ...transcript, questions };
  }
  const trace: QuestionSegment = {
    type: "question",
    id: `question:${resolved}`,
    outcome,
    summary,
  };
  return changeTurn({ ...transcript, questions }, event, (turn) => ({
    ...turn,
    segments: [...turn.segments, trace],
  }));
}

export function reduceTranscript(transcript: Transcript, event: Update): Transcript {
  switch (event.kind) {
    case "session/updated":
      return event.payload.contextReset ? markContextReset(transcript, event) : transcript;
    case "acp/turn.started":
      return changeTurn(transcript, event, (turn) => turn);
    case "acp/user.message":
      return changeTurn(transcript, event, (turn) => writePrompt(turn, event));
    case "acp/handoff":
      return changeTurn(transcript, event, (turn) => ({ ...turn, handoff: event.payload }));
    case "artifact/registered":
      return changeTurn(transcript, event, (turn) => ({
        ...turn,
        artifacts: turn.artifacts.some(({ artifactId }) => artifactId === event.payload.artifactId)
          ? turn.artifacts.map((artifact) =>
              artifact.artifactId === event.payload.artifactId ? event.payload : artifact,
            )
          : [...turn.artifacts, event.payload],
      }));
    case "acp/agent.message":
    case "acp/agent.message.chunk":
      return writeText(transcript, "message", event);
    case "acp/agent.thought":
    case "acp/agent.thought.chunk":
      return writeText(transcript, "thought", event);
    case "acp/tool.call":
    case "acp/tool.update":
      return changeTurn(updatePermissions(transcript, event), event, (turn) =>
        updateTool(turn, event),
      );
    case "acp/plan.updated":
      return isEmptyPlan(event.payload)
        ? removePlan(transcript, event)
        : changeTurn(transcript, event, (turn) => updatePlan(turn, event));
    case "acp/compaction.updated":
      return changeTurn(transcript, event, (turn) => updateCompaction(turn, event));
    case "acp/notice":
      return appendNotice(transcript, event);
    case "acp/turn.completed":
    case "acp/turn.failed":
      return changeTurn(transcript, event, (turn) => ({
        ...turn,
        phase: event.kind === "acp/turn.failed" ? "failed" : "completed",
        endedAt: event.createdAt,
        result: event.payload,
      }));
    case "acp/permission.requested": {
      const { permissionId, toolCall, options } = event.payload;
      const known = findTool(transcript.turns[turnKey(transcript, event)], toolCall.toolCallId);
      const permission = {
        permissionId,
        turnId: event.turnId,
        toolCall: mergeTool(known, toolCall, event.createdAt),
        options,
      };
      return { ...transcript, permissions: [...transcript.permissions, permission] };
    }
    case "acp/permission.resolved":
      return {
        ...transcript,
        permissions: transcript.permissions.filter(
          ({ permissionId }) => permissionId !== event.payload.permissionId,
        ),
      };
    case "acp/question.requested":
      return {
        ...transcript,
        questions: [...transcript.questions, { ...event.payload, turnId: event.turnId }],
      };
    case "acp/question.resolved":
      return resolveQuestion(transcript, event);
    default:
      return transcript;
  }
}

export function hydrateTranscript(page: TranscriptPage, arrivals: readonly Update[]): Transcript {
  const { events, live, seq, hasEarlier, beforeSeq } = page;
  const later = arrivals.filter((update) => isLive(update) || update.seq > seq);
  const transcript = [...events, ...live, ...later].reduce<Transcript>(
    reduceTranscript,
    emptyTranscript,
  );
  return { ...transcript, loaded: true, seq, hasEarlier, beforeSeq };
}

export function prependTranscript(transcript: Transcript, page: TranscriptPage): Transcript {
  const earlier = page.events.reduce<Transcript>(reduceTranscript, emptyTranscript);
  return {
    ...transcript,
    order: [...earlier.order.filter((id) => !transcript.turns[id]), ...transcript.order],
    turns: { ...earlier.turns, ...transcript.turns },
    notices: new Set([...earlier.notices, ...transcript.notices]),
    hasEarlier: page.hasEarlier,
    beforeSeq: page.beforeSeq,
  };
}
