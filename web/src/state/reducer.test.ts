import { describe, expect, test } from "vitest";

import type { BootstrapFrame, DaemonEvent, Session } from "./protocol";
import { finalText } from "./transcript";
import { applyBootstrap, applyEvent, initialState, type State } from "./reducer";

const saved = { drafts: new Set<string>(), preferences: new Set<string>() };

const session: Session = {
  id: "s1",
  parentId: "",
  kind: "main",
  title: "Demo",
  titleLocked: false,
  host: "",
  target: "example",
  acpSessionId: "",
  cwd: "/workspace/demo-app",
  additionalDirectories: [],
  branch: "main",
  status: "idle",
  lifecycle: "active",
  unread: false,
  config: { configOptions: [], modes: null, selections: {}, selectedModeId: "", usage: null },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function bootstrap(changes: Partial<BootstrapFrame> = {}): BootstrapFrame {
  return {
    type: "bootstrap",
    seq: 0,
    sessions: [session],
    drafts: {},
    preferences: {},
    targets: [],
    hosts: [{ id: "", name: "Local" }],
    scratchDir: "/data/scratch",
    ...changes,
  };
}

function events(first: number, ...parts: [DaemonEvent["kind"], unknown][]): DaemonEvent[] {
  return parts.map(
    ([kind, payload], index) =>
      ({
        seq: first + index,
        sessionId: "s1",
        turnId: "t1",
        kind,
        inHandoff: false,
        payload,
        createdAt: "2026-01-01T00:01:00Z",
      }) as DaemonEvent,
  );
}

const apply = (state: State, list: DaemonEvent[]) =>
  list.reduce((current, event) => applyEvent(current, event, saved), state);

const chunk = (text: string): [DaemonEvent["kind"], unknown] => [
  "acp/agent.message.chunk",
  { content: { type: "text", text } },
];

const target = (id: string, currentModeId: string) => ({
  id,
  configOptions: [],
  modes: { currentModeId, availableModes: [] },
});

test("an updated target replaces its predecessor in order", () => {
  const state = applyBootstrap(
    initialState,
    bootstrap({ seq: 1, targets: [target("b", "old"), target("c", "old")] }),
    saved,
  );
  const changed = apply(state, [
    ...events(1, ["target/updated", target("b", "replayed")]),
    ...events(2, ["target/updated", target("b", "new")], ["target/updated", target("a", "new")]),
  ]);
  expect(changed.targets).toEqual([target("a", "new"), target("b", "new"), target("c", "old")]);
});

describe("bootstrap boundary", () => {
  test("replayed events rebuild the transcript without reverting metadata", () => {
    const state = apply(applyBootstrap(initialState, bootstrap({ seq: 4 }), saved), [
      ...events(1, ["session/updated", { session: { ...session, title: "Old" } }]),
      ...events(2, ["acp/turn.started", {}], ["acp/user.message", { text: "hi" }], chunk("yo")),
    ]);
    expect(state.sessions.s1).toEqual(session);
    expect(state.transcripts.s1?.turns.t1).toMatchObject({
      userText: "hi",
      segments: [{ type: "message", text: "yo" }],
    });
    expect(state.lastSeq).toBe(4);
  });

  test("live events derive the session status", () => {
    const started = apply(
      applyBootstrap(initialState, bootstrap(), saved),
      events(
        1,
        ["acp/turn.started", {}],
        [
          "acp/permission.requested",
          { permissionId: "p1", toolCall: { toolCallId: "a" }, options: [] },
        ],
      ),
    );
    expect(started.sessions.s1).toMatchObject({ status: "approval", unread: true });
    const resumed = apply(started, events(3, ["acp/permission.resolved", { permissionId: "p1" }]));
    expect(resumed.sessions.s1?.status).toBe("working");
    const finished = apply(resumed, events(4, ["acp/turn.completed", { durationMs: 10 }]));
    expect(finished.sessions.s1?.status).toBe("idle");
  });

  test("ignores events that were already applied", () => {
    const state = apply(
      applyBootstrap(initialState, bootstrap(), saved),
      events(1, ["acp/turn.started", {}], chunk("once")),
    );
    expect(apply(state, events(2, chunk("once")))).toBe(state);
  });

  test("reconnecting keeps the transcript and unsaved drafts", () => {
    const state = apply(
      applyBootstrap(initialState, bootstrap(), saved),
      events(1, ["acp/turn.started", {}], chunk("kept")),
    );
    const typing = { ...state, drafts: { a: "local", b: "stale" } };
    const unsaved = { drafts: new Set(["a"]), preferences: new Set<string>() };
    const next = applyBootstrap(typing, bootstrap({ seq: 9, drafts: { b: "remote" } }), unsaved);
    expect(next.drafts).toEqual({ a: "local", b: "remote" });
    expect(finalText(next.transcripts.s1!.turns.t1!)).toBe("kept");
    expect(next.lastSeq).toBe(2);
  });

  test("starts over when the daemon has a shorter history", () => {
    const state = { ...initialState, lastSeq: 40 };
    expect(applyBootstrap(state, bootstrap({ seq: 3 }), saved).lastSeq).toBe(0);
  });
});

describe("transcript", () => {
  const base = applyBootstrap(initialState, bootstrap(), saved);

  test("joins streamed chunks and orders messages around steps", () => {
    const state = apply(
      base,
      events(
        1,
        ["acp/turn.started", {}],
        chunk("ストリー"),
        chunk("ミング"),
        ["acp/tool.call", { toolCallId: "a", title: "Read main.go", kind: "read" }],
        ["acp/tool.update", { toolCallId: "a", title: null, status: "completed" }],
        chunk("Done"),
      ),
    );
    const turn = state.transcripts.s1!.turns.t1!;
    expect(turn.segments).toMatchObject([
      { type: "message", text: "ストリーミング" },
      {
        type: "activity",
        steps: [
          { type: "tool", id: "a", title: "Read main.go", kind: "read", status: "completed" },
        ],
      },
      { type: "message", text: "Done" },
    ]);
    expect(finalText(turn)).toBe("Done");
  });

  test("ignores chunks without text", () => {
    const started = apply(base, events(1, ["acp/turn.started", {}], chunk("kept")));
    const state = apply(
      started,
      events(
        3,
        ["acp/agent.message.chunk", {}],
        ["acp/agent.thought.chunk", { content: null }],
        ["acp/agent.message.chunk", { content: { type: "image" } }],
      ),
    );
    expect(state.transcripts).toBe(started.transcripts);
  });

  test("marks the turn that started a new agent session", () => {
    const first = apply(base, events(1, ["acp/turn.started", {}], ["acp/turn.completed", {}]));
    const second = apply(first, [
      { ...events(3, ["acp/turn.started", {}])[0]!, turnId: "t2" },
    ] as DaemonEvent[]);
    const updated = (seq: number, contextReset: boolean) =>
      events(seq, ["session/updated", { session, contextReset }]).map(
        (event) => ({ ...event, turnId: "" }) as DaemonEvent,
      );
    expect(apply(second, updated(4, false)).transcripts).toBe(second.transcripts);
    const { turns } = apply(second, updated(4, true)).transcripts.s1!;
    expect([turns.t1?.contextReset, turns.t2?.contextReset]).toEqual([false, true]);
  });

  test("streaming into one turn leaves earlier turns and the order untouched", () => {
    const first = apply(base, events(1, ["acp/turn.started", {}], ["acp/turn.completed", {}]));
    const second = apply(first, [
      { ...events(3, ["acp/turn.started", {}])[0]!, turnId: "t2" },
    ] as DaemonEvent[]);
    const streamed = apply(second, [{ ...events(4, chunk("x"))[0]!, turnId: "t2" } as DaemonEvent]);
    expect(streamed.transcripts.s1?.order).toBe(second.transcripts.s1?.order);
    expect(streamed.transcripts.s1?.turns.t1).toBe(first.transcripts.s1?.turns.t1);
  });
});
