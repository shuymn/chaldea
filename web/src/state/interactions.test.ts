import { describe, expect, test } from "vitest";

import { needsTargets, waitingTargets } from "./interactions";
import type { Session } from "./protocol";
import {
  emptyTranscript,
  type PendingPermission,
  type PendingQuestion,
  type Transcript,
} from "./transcript";

const session = (id: string) => ({ id }) as Session;
const permission = (permissionId: string) => ({ permissionId }) as PendingPermission;
const question = (questionId: string) => ({ questionId }) as PendingQuestion;
const transcript = (changes: Partial<Transcript>): Transcript => ({
  ...emptyTranscript,
  ...changes,
});

describe("waiting targets", () => {
  const family = [session("main"), session("a"), session("b")];

  test("offers the first request of every waiting session", () => {
    const waiting = waitingTargets(family, {
      main: transcript({}),
      a: transcript({ permissions: [permission("p1")], questions: [question("q1")] }),
      b: transcript({ questions: [question("q2")] }),
    });
    expect(waiting.map((target) => [target.session.id, target.interaction.kind])).toEqual([
      ["a", "approval"],
      ["b", "question"],
    ]);
  });

  test("waits for transcripts that are not loaded", () => {
    expect(waitingTargets(family, {})).toEqual([]);
  });

  test("names the target unless the session itself has one request", () => {
    const own = (count: number) =>
      waitingTargets(family, {
        main: transcript({
          permissions: Array.from({ length: count }, (_, index) => permission(`p${index}`)),
        }),
      });
    expect(needsTargets(own(1), "main")).toBe(false);
    expect(needsTargets(own(2), "main")).toBe(true);
    expect(
      needsTargets(
        waitingTargets(family, { a: transcript({ questions: [question("q")] }) }),
        "main",
      ),
    ).toBe(true);
  });
});
