import type { DaemonEvent, PermissionOption, PlanEntry, TurnResult } from "./protocol";
import { mergeTool, type Step, type ToolStep } from "./steps";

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
export type TurnSegment = ActivitySegment | MessageSegment | NoticeSegment;

export type Turn = {
  id: string;
  phase: "running" | "completed" | "failed" | "detached";
  startedAt: string;
  endedAt: string;
  userText: string | null;
  contextReset: boolean;
  segments: TurnSegment[];
  plan: PlanEntry[];
  result: TurnResult;
};

export type PendingPermission = {
  permissionId: string;
  turnId: string;
  toolCall: ToolStep;
  options: PermissionOption[];
};

export type Transcript = {
  order: readonly string[];
  turns: Readonly<Record<string, Turn>>;
  permissions: readonly PendingPermission[];
  notices: ReadonlySet<string>;
};

type EventOf<Kind extends DaemonEvent["kind"]> = Extract<DaemonEvent, { kind: Kind }>;

export const emptyTranscript: Transcript = {
  order: [],
  turns: {},
  permissions: [],
  notices: new Set(),
};

export function runningTurn(transcript: Transcript | undefined): Turn | undefined {
  const last = transcript?.order.at(-1);
  const turn = last === undefined ? undefined : transcript?.turns[last];
  return turn?.phase === "running" ? turn : undefined;
}

export function finalText(turn: Turn): string {
  return turn.segments.findLast((segment) => segment.type === "message")?.text ?? "";
}

function turnKey(transcript: Transcript, event: DaemonEvent): string {
  if (event.turnId !== "") {
    return event.turnId;
  }
  const last = transcript.order.at(-1);
  return last !== undefined && transcript.turns[last]?.phase === "detached"
    ? last
    : `detached:${event.seq}`;
}

function changeTurn(
  transcript: Transcript,
  event: DaemonEvent,
  change: (turn: Turn) => Turn,
): Transcript {
  const id = turnKey(transcript, event);
  const existing = transcript.turns[id];
  const turn = existing ?? {
    id,
    phase: event.turnId === "" ? "detached" : "running",
    startedAt: event.createdAt,
    endedAt: event.createdAt,
    userText: null,
    contextReset: false,
    segments: [],
    plan: [],
    result: {},
  };
  return {
    ...transcript,
    order: existing ? transcript.order : [...transcript.order, id],
    turns: { ...transcript.turns, [id]: change(turn) },
  };
}

function changeActivity(
  turn: Turn,
  { seq, createdAt }: DaemonEvent,
  change: (activity: ActivitySegment) => Partial<ActivitySegment>,
): Turn {
  const last = turn.segments.at(-1);
  const open = last?.type === "activity" ? last : undefined;
  const activity = open ?? {
    type: "activity",
    id: `activity:${seq}`,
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

function appendMessage(turn: Turn, messageId: string, text: string, seq: number): Turn {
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
  const id = messageId === "" || taken ? `msg:${seq}` : messageId;
  return { ...turn, segments: [...turn.segments, { type: "message", id, messageId, text }] };
}

function appendThought(turn: Turn, event: EventOf<"acp/agent.thought.chunk">): Turn {
  const text = event.payload.content?.text ?? "";
  const messageId = event.payload.messageId ?? "";
  const { createdAt: endedAt, seq } = event;
  return changeActivity(turn, event, ({ steps }) => {
    const last = steps.at(-1);
    if (last?.type !== "thought") {
      const thought = { type: "thought" as const, id: `thought:${seq}`, messageId, text };
      return { steps: [...steps, { ...thought, startedAt: endedAt, endedAt }] };
    }
    const separator = messageId === last.messageId ? "" : "\n\n";
    const joined = { ...last, messageId, text: last.text + separator + text, endedAt };
    return { steps: [...steps.slice(0, -1), joined] };
  });
}

function isBlankThought(transcript: Transcript, event: EventOf<"acp/agent.thought.chunk">) {
  const text = event.payload.content?.text;
  if (typeof text !== "string") {
    return true;
  }
  const last = transcript.turns[turnKey(transcript, event)]?.segments.at(-1);
  const open = last?.type === "activity" && last.steps.at(-1)?.type === "thought";
  return text === "" || (!open && text.trim() === "");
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

function updateTool(turn: Turn, event: EventOf<"acp/tool.call" | "acp/tool.update">): Turn {
  const existing = findTool(turn, event.payload.toolCallId);
  const merged = mergeTool(existing, event.payload, event.createdAt);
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
            ? { ...permission, toolCall: mergeTool(permission.toolCall, payload, createdAt) }
            : permission,
        ),
      }
    : transcript;
}

function updatePlan(turn: Turn, event: EventOf<"acp/plan.updated">): Turn {
  const plan = event.payload.entries ?? [];
  const planned = { ...turn, plan };
  return plan.length > 0 || turn.segments.at(-1)?.type === "activity"
    ? changeActivity(planned, event, () => ({ plan }))
    : planned;
}

function appendNotice(transcript: Transcript, event: EventOf<"acp/notice">): Transcript {
  const { severity = "warning", title, description } = event.payload;
  const key = `${severity}:${title}:${description ?? ""}`;
  if (severity === "info" || transcript.notices.has(key)) {
    return transcript;
  }
  const notice: NoticeSegment = {
    type: "notice",
    id: `notice:${event.seq}`,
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

function markContextReset(transcript: Transcript): Transcript {
  const last = transcript.order.at(-1);
  const turn = last === undefined ? undefined : transcript.turns[last];
  return {
    ...transcript,
    permissions: [],
    turns: turn
      ? { ...transcript.turns, [turn.id]: { ...turn, contextReset: true } }
      : transcript.turns,
  };
}

export function reduceTranscript(transcript: Transcript, event: DaemonEvent): Transcript {
  switch (event.kind) {
    case "session/updated":
      return event.payload.contextReset ? markContextReset(transcript) : transcript;
    case "acp/turn.started":
      return changeTurn(transcript, event, (turn) => turn);
    case "acp/user.message":
      return changeTurn(transcript, event, (turn) => ({ ...turn, userText: event.payload.text }));
    case "acp/agent.message.chunk": {
      const { content, messageId } = event.payload;
      const text = content?.text;
      return text
        ? changeTurn(transcript, event, (turn) =>
            appendMessage(turn, messageId ?? "", text, event.seq),
          )
        : transcript;
    }
    case "acp/agent.thought.chunk":
      return isBlankThought(transcript, event)
        ? transcript
        : changeTurn(transcript, event, (turn) => appendThought(turn, event));
    case "acp/tool.call":
    case "acp/tool.update":
      return changeTurn(updatePermissions(transcript, event), event, (turn) =>
        updateTool(turn, event),
      );
    case "acp/plan.updated":
      return event.payload.entries?.length || transcript.turns[turnKey(transcript, event)]
        ? changeTurn(transcript, event, (turn) => updatePlan(turn, event))
        : transcript;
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
    default:
      return transcript;
  }
}
