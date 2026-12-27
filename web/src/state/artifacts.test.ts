import { expect, test } from "vitest";

import { artifactsOf } from "./artifacts";
import type { Artifact, Session } from "./protocol";

const session = (id: string, parentId: string) => ({ id, parentId }) as Session;
const artifact = (artifactId: string, sessionId: string): Artifact => ({
  artifactId,
  sessionId,
  kind: "widget",
  title: artifactId,
  path: "",
});

test("a main session lists the artifacts of its family, newest first", () => {
  const sessions = Object.fromEntries(
    [session("main", ""), session("side", "main"), session("deep", "side"), session("o", "")].map(
      (entry) => [entry.id, entry],
    ),
  );
  const artifacts = Object.fromEntries(
    [artifact("a", "main"), artifact("b", "o"), artifact("c", "deep"), artifact("d", "side")].map(
      (entry) => [entry.artifactId, entry],
    ),
  );
  const ids = (mainId: string | null) =>
    artifactsOf({ sessions, artifacts }, mainId).map(({ artifactId }) => artifactId);
  expect(ids("main")).toEqual(["d", "c", "a"]);
  expect(ids("o")).toEqual(["b"]);
  expect(ids(null)).toEqual([]);
});
