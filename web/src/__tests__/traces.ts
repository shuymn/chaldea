import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { DaemonEvent, ToolPayload } from "../state/protocol";
import type { Step } from "../state/steps";
import { emptyTranscript, reduceTranscript, type Transcript } from "../state/transcript";

export const traceNames = [
  "claude-explore-and-edit",
  "codex-interleaved-heredoc",
  "antigravity-tools-and-approval",
] as const;
export type TraceName = (typeof traceNames)[number];

type Frame = {
  method: string;
  params: {
    update?: { sessionUpdate: string } & Record<string, unknown>;
    toolCall?: ToolPayload;
    options?: unknown[];
  };
};

const directory = resolve(import.meta.dirname, "../../../testdata/acp-traces");
const start = Date.parse("2026-01-01T00:00:00Z");

const kinds: Record<string, DaemonEvent["kind"]> = {
  agent_message_chunk: "acp/agent.message.chunk",
  agent_thought_chunk: "acp/agent.thought.chunk",
  tool_call: "acp/tool.call",
  tool_call_update: "acp/tool.update",
  plan: "acp/plan.updated",
  notice: "acp/notice",
  usage_update: "acp/usage.updated",
};

export function sequence(
  parts: [kind: DaemonEvent["kind"], payload: unknown][],
  { turnId = "t1", first = 1 } = {},
): DaemonEvent[] {
  return parts.map(
    ([kind, payload], index) =>
      ({
        seq: first + index,
        sessionId: "s1",
        turnId,
        kind,
        inHandoff: false,
        payload,
        createdAt: new Date(start + (first + index) * 100).toISOString(),
      }) as DaemonEvent,
  );
}

export function traceEvents(name: TraceName): DaemonEvent[] {
  const frames = readFileSync(resolve(directory, `${name}.ndjson`), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Frame);
  const parts = frames.map(({ params }): [DaemonEvent["kind"], unknown] => {
    if (!params.update) {
      const { toolCall, options } = params;
      return ["acp/permission.requested", { permissionId: "p1", toolCall, options }];
    }
    const kind = kinds[params.update.sessionUpdate];
    if (!kind) {
      throw new Error(`unknown update ${params.update.sessionUpdate}`);
    }
    return [kind, params.update];
  });
  return sequence([["acp/turn.started", {}], ...parts]);
}

export const reduceAll = (events: DaemonEvent[], from: Transcript = emptyTranscript): Transcript =>
  events.reduce(reduceTranscript, from);

export function stepsOf(transcript: Transcript, turnId = "t1"): Step[] {
  return (transcript.turns[turnId]?.segments ?? []).flatMap((segment) =>
    segment.type === "activity" ? segment.steps : [],
  );
}
