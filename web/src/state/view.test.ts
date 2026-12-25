import { describe, expect, test } from "vitest";

import { parseRoute, sessionHash } from "../client/route";
import { socketUrl } from "../client/daemon";
import { agentColumns, choiceName, noSelections, select } from "./agent-config";
import { foldSummary, formatDuration, formatElapsed } from "./format";

describe("fold summary", () => {
  test.each([
    [
      { durationMs: 1400, tools: { read: 2, edit: 1, execute: 1, other: 0 } },
      "Read 2 files, edited 1 file, ran 1 command · 1.4s",
    ],
    [{ durationMs: 1400, tools: { read: 0, edit: 0, execute: 0, other: 0 } }, "Worked for 1.4s"],
    [
      { durationMs: 72_000, tools: { read: 0, edit: 0, execute: 0, other: 3 } },
      "Used 3 tools · 1m 12s",
    ],
    [{}, "Worked for 0.0s"],
  ])("summarizes %j", (result, summary) => {
    expect(foldSummary(result)).toBe(summary);
  });

  test("keeps durations on one unit boundary", () => {
    expect(["9.94", "9.96", "59.6", "3725"].map((s) => formatDuration(Number(s) * 1000))).toEqual([
      "9.9s",
      "10s",
      "1m 0s",
      "1h 2m",
    ]);
  });
});

test("elapsed time uses the largest unit", () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  const elapsed = [30, 600, 7200, 172_800].map((seconds) =>
    formatElapsed("2026-01-01T00:00:00Z", start + seconds * 1000),
  );
  expect(elapsed).toEqual(["now", "10m", "2h", "2d"]);
});

describe("agent columns", () => {
  const projection = {
    configOptions: [
      {
        id: "llm",
        category: "model",
        type: "select",
        currentValue: "small",
        options: [{ group: "g", name: "Group", options: [{ value: "small", name: "Small" }] }],
      },
      {
        id: "effort",
        name: "Effort",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      { id: "thinking", type: "boolean", currentValue: true },
    ],
    modes: { currentModeId: "ask", availableModes: [{ id: "ask" }, { id: "code", name: "Code" }] },
  };

  test("projects model, effort, and permission", () => {
    const columns = agentColumns(projection, noSelections);
    expect(choiceName(columns.model)).toBe("Small");
    expect(choiceName(columns.effort)).toBe("Medium");
    expect(choiceName(columns.permission)).toBe("ask");
  });

  test("selections override the agent's current values", () => {
    const effort = select(noSelections, { source: "option", id: "effort" }, "high");
    const columns = agentColumns(projection, select(effort, { source: "mode" }, "code"));
    expect(choiceName(columns.effort)).toBe("High");
    expect(choiceName(columns.permission)).toBe("Code");
  });
});

test("socket addresses stay relative to the page", () => {
  expect(socketUrl(7, "http://127.0.0.1:80/_cap_00/#/sessions/a")).toBe(
    "ws://127.0.0.1/_cap_00/ws?since=7",
  );
  expect(socketUrl(0, "https://example.com/")).toBe("wss://example.com/ws?since=0");
});

test("routes round-trip session identifiers", () => {
  expect(parseRoute(sessionHash("A/B"))).toBe("A/B");
  expect(parseRoute(sessionHash(null))).toBeNull();
});
