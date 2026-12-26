import { expect, test } from "vitest";

import { reduceAll, sequence } from "../__tests__/traces";
import type { QueueItem, Session } from "./protocol";
import { isUntouched } from "./sessions";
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
