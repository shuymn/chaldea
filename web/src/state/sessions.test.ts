import { expect, test } from "vitest";

import { reduceAll, sequence } from "../__tests__/traces";
import type { QueueItem, Session } from "./protocol";
import {
  descendantsOf,
  handoffOrigin,
  isUntouched,
  lineageOf,
  rootOf,
  writableSessionId,
} from "./sessions";
import { emptyTranscript } from "./transcript";

const side: Session = {
  id: "side",
  parentId: "main",
  kind: "side",
  title: "",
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
  createdAt: "",
  updatedAt: "",
  pendingHandoffFrom: "example",
  pendingHandoffSession: "main",
  readOnly: false,
  canCancel: false,
  description: "",
};
const transcript = { ...emptyTranscript, loaded: true };
const nothing = { transcript, queue: undefined, draft: [] };
const prompted = {
  ...reduceAll(sequence([["acp/user.message", { parts: [{ text: "hi" }] }]])),
  loaded: true,
};
const queued: QueueItem = {
  id: "q",
  sessionId: "side",
  position: 0,
  prompt: { parts: [{ text: "later" }] },
  createdAt: "",
};

test("only a side chat without prompts, queue, draft or work is untouched", () => {
  expect(isUntouched(side, nothing)).toBe(true);
  expect(isUntouched(undefined, nothing)).toBe(false);
  expect(isUntouched({ ...side, kind: "subagent" }, nothing)).toBe(false);
  expect(isUntouched({ ...side, status: "working" }, nothing)).toBe(false);
  expect(isUntouched({ ...side, status: "failed" }, nothing)).toBe(false);
  expect(isUntouched(side, { ...nothing, transcript: undefined })).toBe(false);
  expect(isUntouched(side, { ...nothing, transcript: emptyTranscript })).toBe(false);
  expect(isUntouched(side, { ...nothing, transcript: prompted })).toBe(false);
  expect(isUntouched(side, { ...nothing, queue: [queued] })).toBe(false);
  expect(isUntouched(side, { ...nothing, draft: ["unsent"] })).toBe(false);
});

const tree = (parents: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(parents).map(([id, parentId]) => [id, { ...side, id, parentId }]),
  );

test("a read-only session writes to its nearest writable ancestor", () => {
  const sessions = tree({ main: "", spawned: "main", native: "spawned", nested: "native" });
  for (const id of ["native", "nested"]) {
    sessions[id] = { ...sessions[id]!, readOnly: true };
  }
  expect(writableSessionId(sessions, "nested")).toBe("spawned");
  expect(writableSessionId(sessions, "spawned")).toBe("spawned");
  expect(writableSessionId({ native: sessions.native! }, "native")).toBe("native");
  expect(writableSessionId(sessions, "missing")).toBe("missing");
});

test("a family reaches every generation and survives cycles", () => {
  const sessions = tree({ main: "", side: "main", l1: "side", l2: "l1", other: "", o1: "other" });
  const ids = (id: string | null, from = sessions) =>
    descendantsOf(from, id)
      .map((session) => session.id)
      .toSorted();
  expect(ids("main")).toEqual(["l1", "l2", "side"]);
  expect(ids("l1")).toEqual(["l2"]);
  expect(ids(null)).toEqual([]);
  expect(lineageOf(sessions, "l2")).toEqual(["l2", "l1", "side", "main"]);
  expect(rootOf(sessions, "l2")).toBe("main");
  expect(rootOf(sessions, "main")).toBe("main");
  expect(rootOf(tree({ orphan: "gone" }), "orphan")).toBe("orphan");

  const cycle = tree({ a: "b", b: "a" });
  expect(ids("a", cycle)).toEqual(["b"]);
  expect(lineageOf(cycle, "a")).toEqual(["a", "b"]);
});

test("a handoff names the session it came from", () => {
  const main = (id: string, title = ""): Session => ({ ...side, id, title, kind: "main" });
  const sessions = { side, titled: main("titled", "Resizing"), untitled: main("untitled") };
  const origin = (sessionId: string, from: string, transcripts = {}) =>
    handoffOrigin(sessions, transcripts, sessionId, from);
  expect(origin("side", "titled")).toBe("the main chat");
  expect(origin("untitled", "titled")).toBe("Resizing");
  expect(origin("titled", "untitled", { untitled: prompted })).toBe("hi");
  expect(origin("titled", "gone")).toBe("another session");
});
