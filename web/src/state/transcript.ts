import type { DaemonEvent, ToolPayload, TurnResult } from "./protocol";

export type ToolStep = { type: "tool"; id: string } & Omit<ToolPayload, "toolCallId">;
export type ThoughtStep = { type: "thought"; id: string; text: string };
export type Step = ToolStep | ThoughtStep;

export type Turn = {
  id: string;
  phase: "running" | "completed" | "failed" | "detached";
  startedAt: string;
  endedAt: string;
  userText: string | null;
  text: string;
  breakPending: boolean;
  contextReset: boolean;
  steps: Step[];
  activity: string;
  result: TurnResult;
};

export type Transcript = {
  order: readonly string[];
  turns: Readonly<Record<string, Turn>>;
  permissions: readonly string[];
};

export const emptyTranscript: Transcript = { order: [], turns: {}, permissions: [] };

export function runningTurn(transcript: Transcript | undefined): Turn | undefined {
  const last = transcript?.order.at(-1);
  const turn = last === undefined ? undefined : transcript?.turns[last];
  return turn?.phase === "running" ? turn : undefined;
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
    text: "",
    breakPending: false,
    contextReset: false,
    steps: [],
    activity: "",
    result: {},
  };
  return {
    ...transcript,
    order: existing ? transcript.order : [...transcript.order, id],
    turns: { ...transcript.turns, [id]: change(turn) },
  };
}

function appendText(turn: Turn, text: string): Turn {
  const separator = turn.breakPending && turn.text !== "" ? "\n\n" : "";
  return { ...turn, text: turn.text + separator + text, breakPending: false };
}

function appendThought(turn: Turn, text: string, seq: number): Turn {
  const last = turn.steps.at(-1);
  const steps: Step[] =
    last?.type === "thought"
      ? [...turn.steps.slice(0, -1), { ...last, text: last.text + text }]
      : [...turn.steps, { type: "thought", id: `thought:${seq}`, text }];
  return { ...turn, steps, breakPending: true };
}

function mergeTool(turn: Turn, { toolCallId, ...changes }: ToolPayload): Turn {
  const provided = Object.fromEntries(
    Object.entries(changes).filter(([, value]) => value !== null && value !== undefined),
  );
  const known = turn.steps.some((step) => step.type === "tool" && step.id === toolCallId);
  const steps: Step[] = known
    ? turn.steps.map((step) =>
        step.type === "tool" && step.id === toolCallId
          ? { ...step, ...provided, id: step.id }
          : step,
      )
    : [...turn.steps, { ...provided, type: "tool", id: toolCallId }];
  return { ...turn, steps, activity: changes.title || turn.activity, breakPending: true };
}

function markContextReset(transcript: Transcript): Transcript {
  const last = transcript.order.at(-1);
  const turn = last === undefined ? undefined : transcript.turns[last];
  return turn
    ? { ...transcript, turns: { ...transcript.turns, [turn.id]: { ...turn, contextReset: true } } }
    : transcript;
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
      const text = event.payload.content?.text;
      return text ? changeTurn(transcript, event, (turn) => appendText(turn, text)) : transcript;
    }
    case "acp/agent.thought.chunk": {
      const text = event.payload.content?.text;
      return text
        ? changeTurn(transcript, event, (turn) => appendThought(turn, text, event.seq))
        : transcript;
    }
    case "acp/tool.call":
    case "acp/tool.update":
      return changeTurn(transcript, event, (turn) => mergeTool(turn, event.payload));
    case "acp/turn.completed":
    case "acp/turn.failed":
      return changeTurn(transcript, event, (turn) => ({
        ...turn,
        phase: event.kind === "acp/turn.failed" ? "failed" : "completed",
        endedAt: event.createdAt,
        result: event.payload,
      }));
    case "acp/permission.requested":
      return {
        ...transcript,
        permissions: [...transcript.permissions, event.payload.permissionId],
      };
    case "acp/permission.resolved":
      return {
        ...transcript,
        permissions: transcript.permissions.filter((id) => id !== event.payload.permissionId),
      };
    default:
      return transcript;
  }
}
