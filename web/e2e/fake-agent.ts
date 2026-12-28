import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

type Message = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
};

const sessionId = `fixture-${process.pid}`;
const values: Record<string, string> = { model: "swift", effort: "medium" };
let modeId = "ask";
let cancel = () => {};
const answers = new Map<Message["id"], (result: unknown) => void>();
let requests = 0;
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
    ...(process.env.FAKE_AGENT_FULL_ACCESS ? [{ id: "full-access", name: "Full access" }] : []),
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

function request(method: string, params: object): Promise<unknown> {
  const id = `fixture-request-${++requests}`;
  return new Promise((resolve) => {
    answers.set(id, resolve);
    send({ id, method, params: { sessionId, ...params } });
  });
}

const askPermission = (title: string) =>
  request("session/request_permission", {
    toolCall: { toolCallId: "gate-1", title, kind: "execute" },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      ...(title.startsWith("curl")
        ? [
            {
              optionId: "always",
              name: "Always",
              kind: "allow_always",
              _meta: { "agy.security.warning": "Later requests to any address run unasked." },
            },
          ]
        : []),
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  });

const askQuestion = (meta: object = {}) =>
  request("elicitation/create", {
    ...meta,
    mode: "form",
    message: "Which store should hold the latency samples?",
    requestedSchema: {
      type: "object",
      properties: {
        question_0: {
          type: "string",
          title: "Storage",
          oneOf: [
            { const: "sqlite", title: "SQLite", description: "Embedded, one file per workspace" },
            { const: "postgres", title: "PostgreSQL", description: "Shared across machines" },
            { const: "memory", title: "Memory only" },
          ],
        },
        question_0_custom: { type: "string", title: "Other" },
      },
    },
  });

const askForm = () =>
  request("elicitation/create", {
    mode: "form",
    message: "Release details",
    requestedSchema: {
      type: "object",
      required: ["channel", "notes"],
      properties: {
        channel: {
          type: "string",
          title: "Channel",
          description: "Which channel?",
          oneOf: [
            { const: "stable", title: "Stable" },
            { const: "beta", title: "Beta" },
          ],
        },
        notes: { type: "string", title: "Notes", description: "What changed?" },
      },
    },
  });

const choice = (names: readonly string[]) =>
  names.map((name) => ({ const: name.toLowerCase(), title: name }));

const askSurvey = () =>
  request("elicitation/create", {
    mode: "form",
    message: "Rollout details",
    requestedSchema: {
      type: "object",
      properties: {
        owner: { type: "string", title: "Owner", description: "Who approves the rollout?" },
        contact: { type: "string", title: "Who is on call?" },
        region: {
          type: "string",
          title: "Region",
          description: "Which region goes first?",
          oneOf: choice(["East", "West"]),
        },
        window: {
          type: "string",
          title: "Window",
          description: "When should it start?",
          oneOf: choice(["Morning", "Evening", "Night"]),
        },
        notes: { type: "string", title: "Notes", description: "Anything else?" },
      },
    },
  });

const askNoted = () =>
  request("elicitation/create", {
    mode: "form",
    message: "Codex needs your input to continue.",
    requestedSchema: {
      type: "object",
      required: ["region"],
      properties: {
        region: {
          type: "string",
          title: "Which region?",
          description: "Region",
          _meta: { codex: { isOther: true } },
          oneOf: ["East", "West", "None of the above"].map((name) => ({
            const: name,
            title: name,
          })),
        },
        region_note: {
          type: "string",
          _meta: { codex: { role: "user_note", questionId: "region" } },
        },
      },
    },
  });

const planEntries = (done: number) =>
  ["Read the parser", "Fix the parser", "Run the tests"].map((content, index) => ({
    content,
    priority: "medium",
    status: index < done ? "completed" : index === done ? "in_progress" : "pending",
  }));

const untilCancelled = () =>
  new Promise<void>((resolve) => {
    cancel = resolve;
  });

async function plan(): Promise<string> {
  const compaction = (fields: object) =>
    update("compaction_update", { compactionId: "compaction-1", ...fields });
  update("plan", { entries: planEntries(1) });
  update("plan_update", {
    plan: { type: "markdown", planId: "design", content: "## Rollout\n\nShip behind a flag." },
  });
  compaction({ status: "in_progress" });
  await untilCancelled();
  compaction({ status: "completed", summary: [{ type: "text", text: "Kept the parser notes" }] });
  update("plan", { entries: planEntries(3) });
  update("plan_removed", { planId: "design" });
  return "end_turn";
}

const childId = `${sessionId}-child`;

async function native(): Promise<string> {
  const child = (sessionUpdate: string, fields: object) =>
    send({
      method: "session/update",
      params: { sessionId: childId, update: { sessionUpdate, ...fields } },
    });
  const state = (current: object) =>
    update("subagent_update", {
      sessionId: childId,
      title: "Counter",
      capabilities: { cancel: {} },
      state: current,
    });
  state({ state: "running" });
  child("config_option_update", { configOptions: configOptions() });
  child("usage_update", { used: 50_000, size: 200_000 });
  child("tool_call", { toolCallId: "list-1", title: "ls", kind: "execute", status: "pending" });
  await request("session/request_permission", {
    sessionId: childId,
    toolCall: { toolCallId: "list-1", title: "ls" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  });
  child("agent_message_chunk", { content: { type: "text", text: "Counting" } });
  await untilCancelled();
  state({ state: "idle", stopReason: "cancelled" });
  update("agent_message_chunk", { content: { type: "text", text: "the child stopped" } });
  return "end_turn";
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
      const answered = new Promise<unknown>((resolve) => {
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
  if (text.startsWith("permit ")) {
    const result = await askPermission(text.slice("permit ".length));
    update("agent_message_chunk", { content: { type: "text", text: JSON.stringify(result) } });
    return "end_turn";
  }
  if (text === "ask later") {
    void askQuestion({ _meta: { codex: { delivery: "async" } } });
    return "end_turn";
  }
  if (text === "question") {
    const result = await askQuestion();
    update("agent_message_chunk", { content: { type: "text", text: JSON.stringify(result) } });
    return "end_turn";
  }
  const ask = { form: askForm, noted: askNoted, survey: askSurvey }[text];
  if (ask) {
    const result = await ask();
    update("agent_message_chunk", { content: { type: "text", text: JSON.stringify(result) } });
    return "end_turn";
  }
  if (text === "/compact") {
    await delay(300);
    return "end_turn";
  }
  if (text === "links") {
    update("agent_thought_chunk", {
      content: { type: "text", text: "**Choosing the `files`**\n\nThe **archive** comes first." },
    });
    update("agent_message_chunk", {
      content: {
        type: "text",
        text:
          "Built [配布用の書庫](dist/app%20one.zip), changed [the parser](src/../src/parser.ts#L3), " +
          "drew [the logo](logo.svg), wrote [the notes](docs/notes.md), [the `plan`](docs/notes.md#L2-L3) and read " +
          "[the site](https://example.com) and `src/parser.ts`. [Gone](missing.txt) and [docs](docs).",
      },
    });
    return "end_turn";
  }
  if (text === "plan") {
    return plan();
  }
  if (text === "native question") {
    update("subagent_update", {
      sessionId: childId,
      title: "Counter",
      state: { state: "running" },
    });
    await askQuestion({ sessionId: childId });
    return "end_turn";
  }
  if (text === "native") {
    return native();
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

async function handle({ id, method, params = {}, result }: Message): Promise<void> {
  const respond = (response: object) => send({ id, result: response });
  switch (method) {
    case "initialize":
      if (initDelay > 0) {
        await delay(initDelay);
      }
      return respond({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: true },
          mcpCapabilities: { http: true },
          sessionCapabilities: {
            additionalDirectories: {},
            ...(process.env.FAKE_AGENT_FORK ? { fork: {} } : {}),
          },
        },
      });
    case "session/fork":
    case "session/new":
      writeFileSync(
        join(process.env.FAKE_AGENT_TOOLS ?? "", sessionId),
        JSON.stringify(params.mcpServers),
      );
      return respond({ sessionId, configOptions: configOptions(), modes: modes() });
    case "session/set_config_option":
      return configure(String(params.configId), String(params.value))
        ? respond({ configOptions: configOptions() })
        : send({ id, error: { code: -32602, message: "value is not offered" } });
    case "session/set_mode":
      modeId = String(params.modeId);
      return respond({});
    case "session/prompt": {
      const blocks = params.prompt as { type: string; text?: string; mimeType?: string }[];
      const [{ text = "" } = {}] = blocks;
      if (blocks.some(({ type }) => type === "image")) {
        const received = blocks.map((block) => block.text ?? `<${block.mimeType}>`).join("|");
        update("agent_message_chunk", { content: { type: "text", text: `blocks: ${received}` } });
        return respond({ stopReason: "end_turn" });
      }
      return respond({ stopReason: await prompt(text) });
    }
    case "session/cancel":
      return cancel();
    case undefined:
      answers.get(id)?.(result);
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  void handle(JSON.parse(line) as Message);
}
