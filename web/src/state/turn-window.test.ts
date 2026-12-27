import { expect, test } from "vitest";

import type { Turn } from "./transcript";
import { extendedStart, firstMention, trimmedStart, windowStart } from "./turn-window";

const order = Array.from({ length: 50 }, (_, index) => `t${index}`);
const none = new Set<string>();

test("a conversation opens on its last twelve turns", () => {
  expect(windowStart(order, null)).toBe(38);
  expect(windowStart(order.slice(0, 5), null)).toBe(0);
  expect(windowStart([], null)).toBe(0);
});

test("the first mounted turn stays the first one", () => {
  expect(windowStart([...order, "new"], "t38")).toBe(38);
  expect(windowStart(["older", ...order], "t38")).toBe(39);
  expect(windowStart(order, "gone")).toBe(38);
});

test("ten more turns are mounted at a time", () => {
  expect(extendedStart(38)).toBe(28);
  expect(extendedStart(8)).toBe(0);
});

test("more than thirty-six turns are trimmed to twelve", () => {
  expect(trimmedStart(order, 14, none)).toBe(14);
  expect(trimmedStart(order, 13, none)).toBe(38);
});

test("held turns and everything after them stay mounted", () => {
  expect(trimmedStart(order, 0, new Set(["t45"]))).toBe(38);
  expect(trimmedStart(order, 0, new Set(["t30", "t20"]))).toBe(20);
  expect(trimmedStart(order, 10, new Set(["t3"]))).toBe(38);
});

const turn = (fields: Partial<Turn>): Turn => ({
  id: "",
  phase: "completed",
  startedAt: "",
  endedAt: "",
  prompt: null,
  handoff: null,
  artifacts: [],
  segments: [],
  plans: [],
  plan: [],
  result: {},
  ...fields,
});
const message = (text: string) => ({ type: "message", id: "m", messageId: "m", text }) as const;

test("a search finds the oldest turn that may show the text", () => {
  const transcript = {
    order: ["a", "b", "c", "d"],
    turns: {
      a: turn({ segments: [message("nothing here")] }),
      b: turn({ prompt: { parts: [{ text: "Which Divider?" }] } }),
      c: turn({ segments: [message("the **resize** `divider`")] }),
      d: turn({ segments: [message("a -> b")] }),
    },
  };
  expect(firstMention(transcript, "divider")).toBe("b");
  expect(firstMention(transcript, "Resize divider")).toBe("c");
  expect(firstMention(transcript, "->")).toBe("d");
  expect(firstMention(transcript, "absent")).toBeUndefined();
});
