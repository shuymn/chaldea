import { describe, expect, test } from "vitest";

import { reduceAll, sequence, stepsOf, traceEvents, traceNames } from "../__tests__/traces";
import { activitySummary, liveActivity } from "./format";
import { presentStep } from "./steps";
import type { DaemonEvent, LiveFrame } from "./protocol";
import {
  finalMessage,
  hydrateTranscript,
  prependTranscript,
  reduceTranscript,
  type ActivitySegment,
  type Transcript,
  type Update,
} from "./transcript";

const cwd = "/workspace/acme-web";
const turnOf = (transcript: Transcript) => transcript.turns.t1!;
const activitiesOf = (transcript: Transcript) =>
  turnOf(transcript).segments.filter(
    (segment): segment is ActivitySegment => segment.type === "activity",
  );
const message = (text: string) => ({ parts: [{ text }] });
const chunk = (text: string, messageId?: string) => ({
  messageId,
  content: { type: "text", text },
});

describe("recorded traces", () => {
  test("claude ends with one answer after one activity", () => {
    const transcript = reduceAll(traceEvents("claude-explore-and-edit"));
    const turn = turnOf(transcript);
    expect(turn.segments.map(({ type }) => type)).toEqual(["activity", "message"]);
    expect(turn.plan.map(({ status }) => status)).toEqual(["completed", "completed"]);
    expect(activitiesOf(transcript)[0]?.plan).toEqual(turn.plan);
    expect(finalMessage(turn)?.text).toContain("# 動く仕組み");
    expect(activitySummary(stepsOf(transcript), cwd, { durationMs: 6200 })).toBe(
      "Read 1 file, edited 1 file, ran 1 command · 6.2s",
    );
  });

  test("codex interleaves messages and activities in order", () => {
    const transcript = reduceAll(traceEvents("codex-interleaved-heredoc"));
    const turn = turnOf(transcript);
    expect(turn.segments.map(({ type, id }) => (type === "message" ? id : type))).toEqual([
      "notice",
      "msg_interim_1",
      "activity",
      "msg_interim_2",
      "activity",
      "msg_final_3",
    ]);
    expect(turn.segments[0]).toMatchObject({
      severity: "warning",
      title: "Under-development features enabled: local_thread_store_compression",
    });
    expect(finalMessage(turn)?.text).toBe(
      "認証ミドルウェアの初期化順序が原因でした。結果は以下のとおりです。",
    );
    const thoughts = stepsOf(transcript).filter(({ type }) => type === "thought");
    expect(thoughts).toMatchObject([
      { text: "Inspecting repository layout before running checks." },
    ]);
  });

  test("antigravity merges repeated calls and waits for an approval", () => {
    const events = traceEvents("antigravity-tools-and-approval");
    const requested = events.findIndex(({ kind }) => kind === "acp/permission.requested");
    const pending = reduceAll(events.slice(0, requested + 1));
    expect(stepsOf(pending).map(({ type }) => type)).toEqual(["thought", "tool"]);
    expect(pending.permissions).toMatchObject([
      {
        permissionId: "p1",
        turnId: "t1",
        options: [{ optionId: "allow" }, { optionId: "allow_session" }, { optionId: "deny" }],
      },
    ]);
    const view = presentStep(pending.permissions[0]!.toolCall, { cwd, active: true });
    expect(view.request).toBe("Run command");
    expect(view.detail.fullCommand).toBe("go test ./internal/...\ngo vet ./...");

    const resolved = sequence([["acp/permission.resolved", { permissionId: "p1" }]], {
      first: 90,
    });
    const finished = reduceAll([...events.slice(requested + 1), ...resolved], pending);
    expect(finished.permissions).toEqual([]);
    expect(stepsOf(finished)).toHaveLength(2);
  });

  test.each(traceNames)("%s never shows its cost", (name) => {
    expect(JSON.stringify(reduceAll(traceEvents(name)))).not.toContain("USD");
  });
});

describe("messages", () => {
  test("a message resumed after a step keeps a unique segment", () => {
    const transcript = reduceAll(
      sequence([
        ["acp/agent.message.chunk", chunk("one", "m")],
        ["acp/tool.call", { toolCallId: "a", kind: "read" }],
        ["acp/agent.message.chunk", chunk("two", "m")],
        ["acp/agent.message.chunk", chunk(" more")],
        ["acp/agent.message.chunk", chunk("three", "n")],
      ]),
    );
    const { segments } = turnOf(transcript);
    expect(new Set(segments.map(({ id }) => id)).size).toBe(4);
    expect(segments.map((segment) => (segment.type === "message" ? segment.text : ""))).toEqual([
      "one",
      "",
      "two more",
      "three",
    ]);
  });

  test("late tool updates reach the activity that owns the step", () => {
    const transcript = reduceAll(
      sequence([
        ["acp/tool.call", { toolCallId: "a", kind: "execute", title: "make" }],
        ["acp/agent.message.chunk", chunk("still running")],
        ["acp/tool.call", { toolCallId: "b", kind: "read", title: "Read a.go" }],
        ["acp/tool.update", { toolCallId: "a", status: "completed" }],
      ]),
    );
    expect(activitiesOf(transcript).map(({ steps }) => steps.map(({ id }) => id))).toEqual([
      ["a"],
      ["b"],
    ]);
    expect(activitiesOf(transcript)[0]?.steps[0]).toMatchObject({ status: "completed" });
  });
});

describe("thoughts", () => {
  test("blank thoughts open nothing but may continue a thought", () => {
    const blank = reduceAll(
      sequence([
        ["acp/agent.thought.chunk", chunk("")],
        ["acp/agent.thought.chunk", chunk(" \n")],
      ]),
    );
    expect(blank.turns).toEqual({});
    const open = reduceAll(
      sequence([
        ["acp/agent.thought.chunk", chunk("a", "r1")],
        ["acp/agent.thought.chunk", chunk("\n", "r1")],
        ["acp/agent.thought.chunk", chunk("b", "r1")],
        ["acp/agent.thought.chunk", chunk("c", "r2")],
      ]),
    );
    expect(stepsOf(open)).toMatchObject([{ type: "thought", text: "a\nb\n\nc" }]);
    expect(activitySummary(stepsOf(open), cwd, { durationMs: 300 })).toBe("Thought · 0.3s");
  });
});

describe("notices", () => {
  test("informational and repeated notices stay out of every turn", () => {
    const notice = { severity: "error", title: "Sandbox disabled" };
    const first = reduceAll(
      sequence([
        ["acp/notice", { severity: "info", title: "Connected" }],
        ["acp/notice", notice],
      ]),
    );
    const second = reduceAll(sequence([["acp/notice", notice]], { turnId: "t2", first: 5 }), first);
    expect(second).toBe(first);
    expect(turnOf(first).segments).toHaveLength(1);
  });
});

describe("plans", () => {
  const entries = [
    { content: "Read the parser", status: "completed" },
    { content: "Fix the parser", status: "in_progress" },
  ];

  test("the running entry labels the activity until the plan is removed", () => {
    const planned = reduceAll(sequence([["acp/plan.updated", { entries }]]));
    expect(liveActivity(activitiesOf(planned)[0]!, cwd)).toBe("Fix the parser 1/2");
    const removed = reduceAll(
      sequence([["acp/plan.updated", { entries: [] }]], { first: 5 }),
      planned,
    );
    expect([turnOf(removed).plan, activitiesOf(removed)[0]?.plan]).toEqual([[], []]);
  });

  test("an empty plan opens no turn", () => {
    expect(reduceAll(sequence([["acp/plan.updated", {}]])).order).toEqual([]);
  });
});

describe("permissions", () => {
  const request = {
    permissionId: "p",
    toolCall: { toolCallId: "a", title: "Terminal", kind: "execute" },
    options: [],
  };

  test("later tool updates enrich the pending request", () => {
    const { permissions } = reduceAll(
      sequence([
        ["acp/permission.requested", request],
        ["acp/tool.update", { toolCallId: "a", rawInput: { command: "make test" } }],
      ]),
    );
    const view = presentStep(permissions[0]!.toolCall, { cwd, active: true });
    expect(view.target).toBe("make test");
  });

  test("a context reset drops unresolved requests", () => {
    const transcript = reduceAll(
      sequence([
        ["acp/permission.requested", request],
        ["session/updated", { contextReset: true }],
      ]),
    );
    expect(transcript.permissions).toEqual([]);
  });
});

const questionTrace = (outcome: string, summary?: string) => {
  const transcript = reduceAll(
    sequence([
      ["acp/turn.started", {}],
      ["acp/agent.message", chunk("before")],
      ["acp/question.requested", { questionId: "q1", message: "", questions: [] }],
      ["acp/question.resolved", { questionId: "q1", outcome: { outcome }, summary }],
      ["acp/agent.message", chunk("after")],
    ]),
  );
  expect(transcript.questions).toEqual([]);
  return turnOf(transcript).segments.map((segment) =>
    segment.type === "question" ? `${segment.outcome} ${segment.summary}` : segment.type,
  );
};

test("a question leaves a trace where it was resolved", () => {
  expect(questionTrace("answered", "Which? — A")).toEqual([
    "message",
    "answered Which? — A",
    "message",
  ]);
  expect(questionTrace("declined", "Which?")).toEqual(["message", "declined Which?", "message"]);
  expect(questionTrace("cancelled")).toEqual(["message"]);
});

const at = (seq: number, turnId: string, kind: DaemonEvent["kind"], payload: unknown = {}) =>
  sequence([[kind, payload]], { turnId, first: seq })[0]!;
const resetAt = (seq: number, cleared: boolean) =>
  at(seq, "", "session/updated", { contextReset: true, ...(cleared ? { cleared } : {}) });
const pageOf = (events: DaemonEvent[]) => ({
  sessionId: "s1",
  seq: events.at(-1)?.seq ?? 0,
  events,
  live: [],
  hasEarlier: false,
  beforeSeq: events[0]?.seq ?? 0,
});
const resets = ({ order, turns }: Transcript) =>
  order.map((id) => [id, turns[id]?.contextReset ?? false]);

describe("context resets", () => {
  const events = [
    at(1, "t1", "acp/turn.started"),
    at(2, "t1", "acp/user.message", message("first")),
    at(3, "t1", "acp/agent.message", { messageId: "", content: { type: "text", text: "a" } }),
    at(4, "t1", "acp/user.message", message("steered")),
    at(5, "t1", "acp/turn.completed"),
    resetAt(6, true),
    at(7, "t2", "acp/turn.started"),
    at(8, "t2", "acp/user.message", message("second")),
  ];
  const cleared = [
    ["t1", false],
    ["reset:6", true],
    ["t2", false],
  ];

  test("clearing follows the completed turn while streaming, reloading and paging", () => {
    expect(resets(reduceAll(events))).toEqual(cleared);
    expect(resets(hydrateTranscript(pageOf(events), []))).toEqual(cleared);
    for (const boundary of [5, 6]) {
      const recent = hydrateTranscript(pageOf(events.slice(boundary)), []);
      const joined = prependTranscript(recent, pageOf(events.slice(0, boundary)));
      expect(resets(joined)).toEqual(cleared);
    }
  });

  test("a replaced agent session is marked where the agent starts to answer", () => {
    expect(resets(reduceAll([...events.slice(0, 2), resetAt(9, false)]))).toEqual([["t1", true]]);
    for (const answered of [3, 5]) {
      expect(resets(reduceAll([...events.slice(0, answered), resetAt(9, false)]))).toEqual([
        ["t1", false],
        ["reset:9", true],
      ]);
    }
    expect(resets(reduceAll([...events.slice(0, 2), resetAt(9, true)]))).toEqual([
      ["t1", false],
      ["reset:9", true],
    ]);
  });
});

const live = (kind: LiveFrame["kind"], offset: number, payload: unknown) =>
  ({
    type: "live",
    sessionId: "s1",
    turnId: "t1",
    kind,
    offset,
    payload,
    createdAt: "2026-01-01T00:00:01Z",
  }) as LiveFrame;

const written = (text: string, segmentId: string) => ({ segmentId, ...chunk(text) });

const reduce = (updates: Update[], from = reduceAll(sequence([["acp/turn.started", {}]]))) =>
  updates.reduce<Transcript>(reduceTranscript, from);

const output = (field: string, data: string) => ({
  toolCallId: "a",
  _meta: { [field]: { data } },
});

describe("streamed segments", () => {
  test("a committed message replaces its streamed text in place", () => {
    const streamed = reduce([
      live("acp/agent.message.chunk", 0, written("ストリー", "a")),
      live("acp/agent.message.chunk", 4, written("ミング", "a")),
    ]);
    expect(turnOf(streamed).segments).toMatchObject([{ id: "a", text: "ストリーミング" }]);
    const committed = reduce(
      sequence([["acp/agent.message", written("ストリーミング描画", "a")]], { first: 5 }),
      streamed,
    );
    expect(turnOf(committed).segments).toMatchObject([{ id: "a", text: "ストリーミング描画" }]);
    const late = [live("acp/agent.message.chunk", 4, written("ミング", "a"))];
    expect(reduce(late, committed)).toBe(committed);
  });

  test("a committed thought keeps its step and start", () => {
    const streamed = reduce([live("acp/agent.thought.chunk", 0, written("plan", "a"))]);
    const thought = { ...written("planned", "a"), startedAt: "2026-01-01T00:00:01Z" };
    const committed = sequence([["acp/agent.thought", thought]], { first: 50 });
    for (const from of [streamed, undefined]) {
      expect(stepsOf(reduce(committed, from))).toMatchObject([
        { id: "a", text: "planned", startedAt: "2026-01-01T00:00:01Z" },
      ]);
    }
  });

  test("overlapping and disconnected chunks never repeat or misplace text", () => {
    const transcript = reduce([
      live("acp/agent.message.chunk", 3, written("lost", "a")),
      live("acp/agent.message.chunk", 0, written("one two", "a")),
      live("acp/agent.message.chunk", 4, written("two three", "a")),
      live("acp/agent.message.chunk", 40, written("lost", "a")),
    ]);
    expect(turnOf(transcript).segments).toMatchObject([{ text: "one two three" }]);
  });

  test("terminal output streams into its step and settles to the snapshot", () => {
    const called = reduceAll(sequence([["acp/tool.call", { toolCallId: "a", title: "make" }]]));
    const streamed = reduce(
      [
        live("acp/tool.update", 0, output("terminal_output_delta", "1\n")),
        live("acp/tool.update", 2, output("terminal_output_delta", "2\n")),
        live("acp/tool.update", 0, output("terminal_output_delta", "1\n2\n")),
      ],
      called,
    );
    expect(stepsOf(streamed)).toMatchObject([{ title: "make", terminalOutput: "1\n2\n" }]);
    const settled = reduce(
      sequence([["acp/tool.update", output("terminal_output", "1\n2\n3\n")]], { first: 9 }),
      streamed,
    );
    expect(stepsOf(settled)).toMatchObject([{ terminalOutput: "1\n2\n3\n" }]);
  });
});

test("a turn keeps its quotes, handoff and artifacts", () => {
  const quote = {
    sourceId: "m1",
    kind: "message",
    title: "Answer",
    startOffset: 0,
    endOffset: 4,
    excerpt: "text",
    comment: "",
  };
  const handoff = {
    fromTarget: "one",
    fromModel: "small",
    toTarget: "two",
    toModel: "large",
    turns: 1,
    summary: "briefing",
  };
  const artifact = { artifactId: "a1", kind: "widget", title: "Latency Widget", path: "/x.html" };
  const transcript = reduceAll(
    sequence([
      ["acp/turn.started", {}],
      ["acp/handoff", handoff],
      ["acp/user.message", { text: "why?", quotes: [quote] }],
      ["artifact/registered", artifact],
      ["acp/turn.completed", {}],
    ]),
  );
  expect(turnOf(transcript)).toMatchObject({
    prompt: { parts: [{ quote }, { text: "why?" }] },
    handoff,
    artifacts: [artifact],
    segments: [],
  });
});

describe("plans", () => {
  const entries = [{ content: "Read", status: "completed" }];

  test("items and documents are tracked by plan", () => {
    const updates = sequence([
      [
        "acp/plan.updated",
        { sessionUpdate: "plan_update", plan: { type: "items", planId: "a", entries } },
      ],
      [
        "acp/plan.updated",
        { sessionUpdate: "plan_update", plan: { type: "markdown", planId: "b", content: "# One" } },
      ],
      [
        "acp/plan.updated",
        {
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: "b", content: "# Two", path: "/workspace/plan.md" },
        },
      ],
      ["acp/plan.updated", { sessionUpdate: "plan_removed", planId: "a" }],
    ]);
    const before = turnOf(reduceAll(updates.slice(0, 3)));
    expect(before.plan).toEqual(entries);
    expect(before.plans.map(({ id, markdown }) => [id, markdown])).toEqual([
      ["a", ""],
      ["b", "# Two"],
    ]);
    const after = turnOf(reduceAll(updates));
    expect(after.plan).toEqual([]);
    expect(after.plans).toEqual([
      { id: "b", entries: [], markdown: "# Two", path: "/workspace/plan.md" },
    ]);
  });

  test("an unnamed plan is replaced and cleared", () => {
    const updates = sequence([
      ["acp/plan.updated", { entries }],
      ["acp/plan.updated", { entries: [...entries, ...entries] }],
      ["acp/plan.updated", { entries: [] }],
    ]);
    expect(turnOf(reduceAll(updates.slice(0, 2))).plan).toHaveLength(2);
    expect(turnOf(reduceAll(updates)).plans).toEqual([]);
  });
});

test("a plan removed in a later turn leaves the earlier one, unnamed plans stay", () => {
  const entries = [{ content: "Read", status: "completed" }];
  const named = { sessionUpdate: "plan_update", plan: { type: "items", planId: "a", entries } };
  const planned = sequence([
    ["acp/plan.updated", named],
    ["acp/plan.updated", { entries }],
  ]);
  const removed = sequence(
    [
      ["acp/plan.updated", { sessionUpdate: "plan_removed", planId: "a" }],
      ["acp/plan.updated", { entries: [] }],
    ],
    { first: 10 },
  ).map((event) => ({ ...event, turnId: "t2" }));
  const { order, turns } = reduceAll(removed, reduceAll(planned));
  expect(order).toEqual(["t1"]);
  expect(turns.t1?.plans.map(({ id }) => id)).toEqual([""]);
});

test("a re-registered artifact replaces its card", () => {
  const artifact = { artifactId: "w", kind: "widget" as const, title: "Draft", path: "" };
  const { artifacts } = turnOf(
    reduceAll(
      sequence([
        ["artifact/registered", { ...artifact, revision: 1 }],
        ["artifact/registered", { ...artifact, artifactId: "x" }],
        ["artifact/registered", { ...artifact, title: "Final", revision: 2 }],
      ]),
    ),
  );
  expect(artifacts.map(({ artifactId, title }) => [artifactId, title])).toEqual([
    ["w", "Final"],
    ["x", "Draft"],
  ]);
});

test("a compaction is patched in place", () => {
  const { segments } = turnOf(
    reduceAll(
      sequence([
        [
          "acp/compaction.updated",
          { sessionUpdate: "compaction_update", compactionId: "c", status: "in_progress" },
        ],
        [
          "acp/compaction.updated",
          {
            sessionUpdate: "compaction_summary_chunk",
            compactionId: "c",
            content: chunk("one ").content,
          },
        ],
        [
          "acp/compaction.updated",
          {
            sessionUpdate: "compaction_summary_chunk",
            compactionId: "c",
            content: chunk("two").content,
          },
        ],
        ["acp/agent.message.chunk", chunk("after")],
        [
          "acp/compaction.updated",
          { sessionUpdate: "compaction_update", compactionId: "c", status: "completed" },
        ],
      ]),
    ),
  );
  expect(segments).toMatchObject([
    { type: "compaction", status: "completed", summary: "one two", error: "" },
    { type: "message", text: "after" },
  ]);
});

test("a steered message stays between the answers around it", () => {
  const { prompt, segments } = turnOf(
    reduceAll(
      sequence([
        ["acp/user.message", { parts: [{ text: "first" }] }],
        ["acp/agent.message.chunk", chunk("before")],
        ["acp/user.message", { parts: [{ text: "join" }] }],
        ["acp/agent.message.chunk", chunk("after")],
      ]),
    ),
  );
  expect(prompt).toEqual({ parts: [{ text: "first" }] });
  expect(segments).toMatchObject([
    { type: "message", text: "before" },
    { type: "prompt", prompt: { parts: [{ text: "join" }] } },
    { type: "message", text: "after" },
  ]);
});

test("a message that arrives between turns is shown where it arrived", () => {
  const transcript = reduceAll([
    ...sequence([["acp/user.message", message("queued")]], { turnId: "" }),
    ...sequence([["acp/turn.started", {}]], { first: 2 }),
    ...sequence([["acp/agent.message.chunk", chunk("done")]], { first: 3 }),
    ...sequence([["acp/turn.completed", {}]], { first: 4 }),
    ...sequence(
      [
        ["acp/agent.message.chunk", chunk("afterwards")],
        ["acp/user.message", message("more")],
      ],
      { turnId: "", first: 5 },
    ),
  ]);
  const [queued, started, late] = transcript.order.map((id) => transcript.turns[id]);
  expect(transcript.order).toHaveLength(3);
  expect(queued).toMatchObject({ phase: "detached", prompt: message("queued"), segments: [] });
  expect(started).toMatchObject({ phase: "completed", prompt: null });
  expect(late).toMatchObject({
    prompt: null,
    segments: [
      { type: "message", text: "afterwards" },
      { type: "prompt", prompt: message("more") },
    ],
  });
});
