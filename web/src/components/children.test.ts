import { expect, test } from "vitest";

import type { Session } from "../state/protocol";
import { spawnedBy, subagentsOf } from "./children";

const session = (id: string, parentId: string, changes: Partial<Session> = {}) =>
  ({ id, parentId, kind: "subagent", lifecycle: "active", createdAt: id, ...changes }) as Session;

test("subagents of side chats and of other subagents belong to the main session", () => {
  const sessions = Object.fromEntries(
    [
      session("0", "", { kind: "main" }),
      session("4", "3"),
      session("3", "1"),
      session("1", "0"),
      session("2", "0", { kind: "side" }),
      session("5", "2"),
      session("6", "0", { lifecycle: "archived" }),
      session("7", "elsewhere"),
    ].map((entry) => [entry.id, entry]),
  );
  expect(subagentsOf(sessions, "0").map(({ id }) => id)).toEqual(["1", "3", "4", "5"]);
  expect(subagentsOf(sessions, "2").map(({ id }) => id)).toEqual(["5"]);
  expect(subagentsOf(sessions, null)).toEqual([]);
  expect(spawnedBy(sessions, "0").map(({ id }) => id)).toEqual(["1"]);
  expect(spawnedBy(sessions, "1").map(({ id }) => id)).toEqual(["3"]);
  expect(spawnedBy(sessions, "2").map(({ id }) => id)).toEqual(["5"]);
});
