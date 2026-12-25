import { describe, expect, test } from "vitest";

import { reduceAll, sequence, stepsOf, traceEvents, traceNames } from "../__tests__/traces";
import { activitySummary, liveActivity } from "./format";
import { presentStep } from "./steps";
import { finalText, type ActivitySegment, type Transcript } from "./transcript";

const cwd = "/workspace/acme-web";
const turnOf = (transcript: Transcript) => transcript.turns.t1!;
const activitiesOf = (transcript: Transcript) =>
  turnOf(transcript).segments.filter(
    (segment): segment is ActivitySegment => segment.type === "activity",
  );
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
    expect(finalText(turn)).toContain("# 動く仕組み");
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
    expect(finalText(turn)).toBe(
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
