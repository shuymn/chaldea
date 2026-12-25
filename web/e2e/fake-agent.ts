import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

type Message = { id?: number | string; method?: string; params?: Record<string, unknown> };

const sessionId = `fixture-${process.pid}`;
const values: Record<string, string> = { model: "swift", effort: "medium" };
let modeId = "ask";
let cancel = () => {};
const answers = new Map<Message["id"], () => void>();
const traces: Record<string, string> = {
  "trace:claude": "claude-explore-and-edit",
  "trace:codex": "codex-interleaved-heredoc",
  "trace:antigravity": "antigravity-tools-and-approval",
};

const answer = `The resize path now coalesces events.

\`\`\`typescript
const coalesceResize = (sizes: number[]): number => sizes.at(-1) ?? 0;
\`\`\`

- First size is sent at once.
- 最後のサイズだけを送信します。
`;

function send(message: object): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function update(sessionUpdate: string, fields: object): void {
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
}

function select(id: string, category: string, choices: string[][]) {
  return {
    id,
    name: id,
    category,
    type: "select",
    currentValue: values[id],
    options: choices.map(([value, name]) => ({ value, name })),
  };
}

const initDelay = Number(process.env.FAKE_AGENT_INIT_DELAY_MS ?? 0);
const offersPersistent = () =>
  ["swift", "orchestrator-carbon"].some((model) => model === values.model);

const archivedModels = Array.from({ length: 12 }, (_, index) => [
  `archived-${index + 1}`,
  `Archived ${index + 1}`,
]);

function configOptions() {
  return [
    select("model", "model", [
      ["swift", "Swift 1"],
      ["deep", "Deep 2"],
      ["orchestrator-carbon", "Orchestrator (Carbon)"],
      ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
      ...archivedModels,
    ]),
    select("effort", "thought_level", [
      ["medium", "Medium"],
      ["high", "High"],
      ...(offersPersistent() ? [["persistent", "Persistent"]] : []),
    ]),
  ];
}

function configure(id: string, value: string): boolean {
  const option = configOptions().find((candidate) => candidate.id === id);
  if (!option?.options.some((choice) => choice.value === value)) {
    return false;
  }
  values[id] = value;
  if (!offersPersistent() && values.effort === "persistent") {
    values.effort = "medium";
  }
  return true;
}

const modes = () => ({
  currentModeId: modeId,
  availableModes: [
    { id: "ask", name: "Ask first" },
    { id: "edit", name: "Auto-accept edits" },
  ],
});

async function tour(): Promise<void> {
  update("agent_thought_chunk", { content: { type: "text", text: "Looking at the divider" } });
  const tools = [
    ["read-1", "Read src/divider.ts", "read"],
    ["read-2", "Read src/pty.ts", "read"],
    ["edit-1", "Edit src/divider.ts", "edit"],
    ["run-1", "pnpm test divider", "execute"],
  ];
  for (const [toolCallId, title, kind] of tools) {
    update("tool_call", { toolCallId, title, kind, status: "pending" });
    await delay(40);
    update("tool_call_update", {
      toolCallId,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `${toolCallId} finished` } }],
    });
  }
  for (const piece of answer.match(/[\s\S]{1,12}/g) ?? []) {
    update("agent_message_chunk", { content: { type: "text", text: piece } });
    await delay(4);
  }
  update("usage_update", { used: 48_000, size: 200_000 });
  update("session_info_update", { title: "Coalesce resize events" });
}

async function replay(name: string): Promise<void> {
  const path = resolvePath(import.meta.dirname, `../../testdata/acp-traces/${name}.ndjson`);
  for (const line of readFileSync(path, "utf8").trim().split("\n")) {
    const { id, method, params } = JSON.parse(line) as Message;
    const frame = { method, params: { ...params, sessionId } };
    if (id === undefined) {
      send(frame);
      await delay(25);
    } else {
      const answered = new Promise<void>((resolve) => {
        answers.set(id, resolve);
      });
      send({ id, ...frame });
      await answered;
    }
  }
}

async function prompt(text: string): Promise<string> {
  if (text === "fail") {
    process.exit(3);
  }
  if (text === "wait") {
    update("tool_call", { toolCallId: "wait-1", title: "Watching the build", kind: "execute" });
    await new Promise<void>((resolve) => {
      cancel = resolve;
    });
    return "cancelled";
  }
  if (text === "hold") {
    for (const piece of ["streamed ", "before ", "the end"]) {
      update("agent_message_chunk", { content: { type: "text", text: piece } });
      await delay(20);
    }
    await new Promise<void>((resolve) => {
      cancel = resolve;
    });
    return "cancelled";
  }
  const trace = traces[text];
  if (trace) {
    await replay(trace);
  } else if (text === "tour") {
    await tour();
  } else {
    update("agent_message_chunk", { content: { type: "text", text: `echo: ${text}` } });
  }
  return "end_turn";
}

async function handle({ id, method, params = {} }: Message): Promise<void> {
  const respond = (result: object) => send({ id, result });
  switch (method) {
    case "initialize":
      if (initDelay > 0) {
        await delay(initDelay);
      }
      return respond({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          sessionCapabilities: { additionalDirectories: {} },
        },
      });
    case "session/new":
      return respond({ sessionId, configOptions: configOptions(), modes: modes() });
    case "session/set_config_option":
      return configure(String(params.configId), String(params.value))
        ? respond({ configOptions: configOptions() })
        : send({ id, error: { code: -32602, message: "value is not offered" } });
    case "session/set_mode":
      modeId = String(params.modeId);
      return respond({});
    case "session/prompt": {
      const [{ text }] = params.prompt as [{ text: string }];
      return respond({ stopReason: await prompt(text) });
    }
    case "session/cancel":
      return cancel();
    case undefined:
      answers.get(id)?.();
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  void handle(JSON.parse(line) as Message);
}
