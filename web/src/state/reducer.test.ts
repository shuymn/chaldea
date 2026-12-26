import { describe, expect, test } from "vitest";

import type {
  BootstrapFrame,
  DaemonEvent,
  Host,
  LiveFrame,
  Session,
  Terminal,
  TranscriptPage,
} from "./protocol";
import { finalMessage } from "./transcript";
import {
  applyBootstrap,
  applyEarlier,
  applyEvent,
  applyLive,
  applyTranscript,
  awaitTranscript,
  enabledTargets,
  initialState,
  type State,
} from "./reducer";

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
  pendingHandoffFrom: "",
  pendingHandoffSession: "",
  readOnly: false,
  canCancel: false,
  description: "",
};

const host = (id: string, name: string): Host => ({
  id,
  name,
  address: id === "" ? "" : `${id}.example.test`,
  scratchDir: "",
  repositoryCommand: [],
  worktreeCommand: [],
  defaultTarget: "",
  defaultConfig: {},
  local: id === "",
  createdAt: "",
  updatedAt: "",
});

function bootstrap(changes: Partial<BootstrapFrame> = {}): BootstrapFrame {
  return {
    type: "bootstrap",
    seq: 0,
    sessions: [session],
    drafts: {},
    preferences: {},
    targets: [],
    targetCatalog: [],
    hosts: [host("", "Local")],
    terminals: [],
    queues: {},
    scratchDir: "/data/scratch",
    defaultScratchDir: "/data/scratch",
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

const page = (changes: Partial<TranscriptPage> = {}): TranscriptPage => ({
  sessionId: "s1",
  seq: 0,
  events: [],
  live: [],
  hasEarlier: false,
  beforeSeq: 0,
  ...changes,
});

const live = (segmentId: string, offset: number, text: string): LiveFrame => ({
  type: "live",
  sessionId: "s1",
  turnId: "t1",
  kind: "acp/agent.message.chunk",
  offset,
  payload: { segmentId, messageId: "", content: { type: "text", text } },
  createdAt: "2026-01-01T00:01:00Z",
});

const apply = (state: State, list: DaemonEvent[]) =>
  list.reduce((current, event) => applyEvent(current, event, saved), state);

const chunk = (text: string): [DaemonEvent["kind"], unknown] => [
  "acp/agent.message.chunk",
  { content: { type: "text", text } },
];

const target = (id: string, currentModeId: string, hostId = "") => ({
  id,
  host: hostId,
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

describe("workbench slices", () => {
  const terminal: Terminal = {
    id: "p1",
    sessionId: "s1",
    title: "zsh · demo-app",
    cols: 80,
    rows: 24,
    running: true,
    exitCode: null,
    createdAt: "",
  };
  const item = {
    id: "q1",
    sessionId: "s1",
    position: 0,
    prompt: { parts: [{ text: "next" }] },
    createdAt: "",
  };
  const opened = applyBootstrap(
    initialState,
    bootstrap({ terminals: [terminal], queues: { s1: [item] }, initialTranscript: page() }),
    saved,
  );

  test("hosts stay ordered and keep their own targets", () => {
    const state = apply(
      opened,
      events(
        1,
        ["host/updated", host("z", "Beta")],
        ["host/updated", host("a", "Zeta")],
        ["target/updated", target("example", "remote", "z")],
        ["host/updated", host("a", "Alpha")],
      ),
    );
    expect(state.hosts.map(({ name }) => name)).toEqual(["Local", "Alpha", "Beta"]);
    expect(state.targets).toEqual([]);
    expect(state.hostTargets).toEqual({ z: [target("example", "remote", "z")] });
    const removed = apply(state, events(5, ["host/removed", { id: "z" }]));
    expect(removed.hosts.map(({ id }) => id)).toEqual(["", "a"]);
    expect(removed.hostTargets).toEqual({});
  });

  test("terminals follow their lifecycle", () => {
    expect(opened.terminals).toEqual({ p1: terminal });
    const exited = { ...terminal, running: false, exitCode: 3 };
    const closed = ["terminal/closed", { terminalId: "p1", sessionId: "s1" }] as const;
    const state = apply(opened, events(1, ["terminal/updated", { terminal: exited }]));
    expect(state.terminals).toEqual({ p1: exited });
    const late = apply(state, events(2, [...closed], ["terminal/updated", { terminal: exited }]));
    expect(late.terminals).toEqual({});
    const added = events(4, ["terminal/created", { requestId: "r1", terminal }]);
    expect(apply(late, added).terminals).toEqual({ p1: terminal });
  });

  test("queues are replaced and leave when drained", () => {
    expect(opened.queues).toEqual({ s1: [item] });
    const changed = { ...item, text: "changed" };
    const state = apply(opened, events(1, ["session/queue.updated", { items: [changed] }]));
    expect(state.queues).toEqual({ s1: [changed] });
    expect(state.sessions.s1).toEqual(session);
    const drained = apply(state, events(2, ["session/queue.updated", { items: [] }]));
    expect(drained.queues).toEqual({});
  });

  test("questions wait for input until they are resolved", () => {
    const question = { questionId: "q", message: "Which?", questions: [] };
    const state = apply(opened, events(1, ["acp/question.requested", question]));
    expect(state.sessions.s1).toMatchObject({ status: "input", unread: true });
    expect(state.transcripts.s1?.questions).toMatchObject([{ questionId: "q", turnId: "t1" }]);
    const resolved = apply(
      state,
      events(2, ["acp/question.resolved", { questionId: "q", outcome: { outcome: "answered" } }]),
    );
    expect(resolved.sessions.s1?.status).toBe("working");
    expect(resolved.transcripts.s1?.questions).toEqual([]);
  });
});

describe("bootstrap boundary", () => {
  test("events missed while disconnected extend the transcript without reverting metadata", () => {
    const opened = applyBootstrap(initialState, bootstrap({ initialTranscript: page() }), saved);
    const state = apply(applyBootstrap({ ...opened, lastSeq: 1 }, bootstrap({ seq: 5 }), saved), [
      ...events(2, ["session/updated", { session: { ...session, title: "Old" } }]),
      ...events(3, ["acp/turn.started", {}], ["acp/user.message", { text: "hi" }], chunk("yo")),
    ]);
    expect(state.sessions.s1).toEqual(session);
    expect(state.transcripts.s1?.turns.t1).toMatchObject({
      prompt: { parts: [{ text: "hi" }] },
      segments: [{ type: "message", text: "yo" }],
    });
    expect(state.lastSeq).toBe(5);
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

  test.each([
    { status: "input", expected: "input" },
    { status: undefined, expected: "working" },
  ])("a started turn announces $expected", ({ status, expected }) => {
    const started = apply(applyBootstrap(initialState, bootstrap(), saved), [
      ...events(1, ["acp/turn.started", { requestId: "r", status }]),
    ]);
    expect(started.sessions.s1?.status).toBe(expected);
  });

  test("a returned queue goes before the current draft once", () => {
    const returned = events(5, [
      "session/queue.updated",
      { items: [], returned: [{ parts: [{ text: "one" }] }, { parts: [{ text: "two" }] }] },
    ])[0]!;
    const typing = applyBootstrap(
      initialState,
      bootstrap({ seq: 4, drafts: { "session:s1": ["typing"] } }),
      saved,
    );
    const next = applyEvent(typing, returned, saved);
    expect(next.drafts).toEqual({ "session:s1": ["one\n\ntwo\n\ntyping"] });
    expect(applyEvent(next, returned, saved)).toBe(next);
    const cold = applyBootstrap(initialState, bootstrap({ seq: 5 }), saved);
    expect(applyEvent({ ...cold, lastSeq: 4 }, returned, saved).drafts).toEqual({});
  });

  test("reconnecting keeps the transcript and unsaved drafts", () => {
    const state = apply(
      applyBootstrap(initialState, bootstrap({ initialTranscript: page() }), saved),
      events(1, ["acp/turn.started", {}], chunk("kept")),
    );
    const typing = { ...state, drafts: { a: "local", b: "stale" } };
    const unsaved = { drafts: new Set(["a"]), preferences: new Set<string>() };
    const next = applyBootstrap(typing, bootstrap({ seq: 9, drafts: { b: "remote" } }), unsaved);
    expect(next.drafts).toEqual({ a: "local", b: "remote" });
    expect(finalMessage(next.transcripts.s1!.turns.t1!)?.text).toBe("kept");
    expect(next.lastSeq).toBe(2);
  });

  test("starts over when the daemon has a shorter history", () => {
    const opened = applyBootstrap(initialState, bootstrap({ initialTranscript: page() }), saved);
    const state = applyBootstrap({ ...opened, lastSeq: 40 }, bootstrap({ seq: 3 }), saved);
    expect([state.lastSeq, state.transcripts]).toEqual([3, {}]);
  });
});

describe("transcript", () => {
  const base = applyBootstrap(initialState, bootstrap({ initialTranscript: page() }), saved);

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
    expect(finalMessage(turn)?.text).toBe("Done");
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

const assembled = (segmentId: string, text: string): [DaemonEvent["kind"], unknown] => [
  "acp/agent.message",
  { segmentId, messageId: "", content: { type: "text", text } },
];

const segmentsOf = (state: State) => state.transcripts.s1?.turns.t1?.segments;

const turnEvents = (turnId: string, seq: number) =>
  events(seq, ["acp/turn.started", {}], ["acp/user.message", { text: turnId }]).map(
    (event) => ({ ...event, turnId }) as DaemonEvent,
  );

describe("on-demand transcripts", () => {
  test("the first bootstrap hydrates the open session and its live tail", () => {
    const initialTranscript = page({
      seq: 2,
      events: events(1, ["acp/turn.started", {}], ["acp/user.message", { text: "hi" }]),
      live: [live("a", 0, "so far")],
    });
    const state = applyBootstrap(initialState, bootstrap({ seq: 2, initialTranscript }), saved);
    expect(state.transcripts.s1).toMatchObject({ loaded: true, order: ["t1"] });
    expect(segmentsOf(state)).toMatchObject([{ id: "a", text: "so far" }]);
    expect(state.lastSeq).toBe(2);
  });

  test("closed sessions keep their status but no partial transcript", () => {
    const closed = applyBootstrap(initialState, bootstrap(), saved);
    const requested = { permissionId: "p1", toolCall: { toolCallId: "a" }, options: [] };
    const state = apply(
      applyLive(closed, live("a", 0, "x")),
      events(1, ["acp/turn.started", {}], ["acp/permission.requested", requested]),
    );
    expect(state.transcripts).toEqual({});
    const resolve = (status: string) =>
      apply(state, events(3, ["acp/permission.resolved", { permissionId: "p1", status }]));
    expect(resolve("working").sessions.s1?.status).toBe("working");
    expect(resolve("approval").sessions.s1?.status).toBe("approval");
  });

  test("updates that arrive while loading are applied once and in order", () => {
    let state = applyBootstrap(initialState, bootstrap(), saved);
    state = apply(awaitTranscript(state, "s1"), events(1, ["acp/turn.started", {}]));
    state = applyLive(state, live("a", 3, "two"));
    state = apply(state, events(2, assembled("a", "onetwo")));
    state = applyLive(state, live("b", 0, "next"));
    state = apply(state, events(3, ["acp/tool.call", { toolCallId: "t" }]));
    state = applyTranscript(
      state,
      page({
        seq: 2,
        events: events(1, ["acp/turn.started", {}], assembled("a", "onetwo")),
        live: [live("b", 0, "nex")],
      }),
    );
    expect(segmentsOf(state)).toMatchObject([
      { id: "a", text: "onetwo" },
      { id: "b", text: "next" },
      { type: "activity" },
    ]);
    expect(state.arrivals).toEqual({});
  });

  test("a session created in this tab needs no request", () => {
    const created = events(1, ["session/created", { requestId: "r", session }]);
    const state = apply(applyBootstrap(initialState, bootstrap(), saved), created);
    expect(state.transcripts.s1?.loaded).toBe(true);
  });

  test("earlier turns are prepended once", () => {
    const initialTranscript = page({
      seq: 6,
      events: turnEvents("t3", 5),
      hasEarlier: true,
      beforeSeq: 5,
    });
    const state = applyBootstrap(initialState, bootstrap({ seq: 6, initialTranscript }), saved);
    const earlier = page({
      events: [...turnEvents("t1", 1), ...turnEvents("t2", 3)],
      beforeSeq: 1,
    });
    const extended = applyEarlier(state, 5, earlier);
    expect(extended.transcripts.s1).toMatchObject({
      order: ["t1", "t2", "t3"],
      hasEarlier: false,
      beforeSeq: 1,
    });
    expect(extended.transcripts.s1?.turns.t3).toBe(state.transcripts.s1?.turns.t3);
    expect(applyEarlier(extended, 5, earlier)).toBe(extended);
  });
});

test("targets are offered on the hosts that enable them", () => {
  const targetCatalog = [
    { id: "everywhere", hosts: [] },
    { id: "here", hosts: [""] },
    { id: "there", hosts: ["devbox"] },
  ];
  const state = applyBootstrap(initialState, bootstrap({ targetCatalog }), saved);
  expect(enabledTargets(state, "")).toEqual(["everywhere", "here"]);
  expect(enabledTargets(state, "devbox")).toEqual(["everywhere", "there"]);
});

const hostUpdated = (seq: number, changes: Partial<Host>): DaemonEvent => ({
  seq,
  sessionId: "",
  turnId: "",
  kind: "host/updated",
  inHandoff: false,
  payload: { ...host("", ""), ...changes },
  createdAt: "2026-01-01T00:00:00Z",
});

test("the scratch directory follows the local host", () => {
  const state = { ...initialState, scratchDir: "/old", defaultScratchDir: "/data/scratch" };
  const moved = applyEvent(state, hostUpdated(1, { scratchDir: "/srv/work" }), saved);
  expect(moved.scratchDir).toBe("/srv/work");
  const remote = applyEvent(
    moved,
    hostUpdated(2, { local: false, id: "devbox", scratchDir: "/x" }),
    saved,
  );
  expect(remote.scratchDir).toBe("/srv/work");
  expect(applyEvent(remote, hostUpdated(3, {}), saved).scratchDir).toBe("/data/scratch");
});

test("a finished turn keeps the session waiting for an open question", () => {
  const base: State = { ...initialState, sessions: { s1: session } };
  const finish = (payload: object) =>
    applyEvent(
      base,
      {
        seq: 1,
        sessionId: "s1",
        turnId: "t1",
        kind: "acp/turn.completed",
        inHandoff: false,
        payload,
        createdAt: "2026-01-01T00:00:01Z",
      },
      saved,
    ).sessions.s1?.status;
  expect(finish({ status: "input" })).toBe("input");
  expect(finish({})).toBe("idle");
});
