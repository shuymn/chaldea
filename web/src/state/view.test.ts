import { describe, expect, test } from "vitest";

import {
  addressedSession,
  parseRoute,
  parseSessionLink,
  sessionAddress,
  sessionHash,
  sessionLink,
} from "../client/route";
import { socketUrl } from "../client/daemon";
import {
  agentColumns,
  modelName,
  appliesSelections,
  choiceName,
  noSelections,
  offeredSelections,
  select,
} from "./agent-config";
import { foldSummary, formatDuration, formatElapsed, formatSize } from "./format";
import type { Session } from "./protocol";
import { defaultFilter, sectionSessions } from "./sessions";

test.each([
  [0, "0 B"],
  [1023, "1023 B"],
  [2055, "2.0 KB"],
  [1 << 20, "1.0 MB"],
  [300 * 1024, "300 KB"],
  [3 * 1024 ** 5, "3072 TB"],
])("%d bytes read %s", (bytes, text) => {
  expect(formatSize(bytes)).toBe(text);
});

describe("fold summary", () => {
  test.each([
    [
      { durationMs: 1400, tools: { read: 2, edit: 1, execute: 1, other: 0 } },
      "Read 2 files, edited 1 file, ran 1 command · 1.4s",
    ],
    [{ durationMs: 1400, tools: { read: 0, edit: 0, execute: 0, other: 0 } }, "Worked for 1.4s"],
    [
      { durationMs: 1400, tools: { read: 0, search: 2, edit: 0, execute: 1, other: 0 } },
      "Searched 2 patterns, ran 1 command · 1.4s",
    ],
    [
      { durationMs: 72_000, tools: { read: 0, edit: 0, execute: 0, other: 3 } },
      "Used 3 tools · 1m 12s",
    ],
    [{}, "Worked for 0.1s"],
    [{ durationMs: 1400, stopReason: "end_turn" }, "Worked for 1.4s"],
    [{ durationMs: 1400, stopReason: "cancelled" }, "Stopped · 1.4s"],
    [
      {
        durationMs: 1400,
        stopReason: "max_tokens",
        tools: { read: 1, edit: 0, execute: 0, other: 0 },
      },
      "Token limit reached · Read 1 file · 1.4s",
    ],
    [{ durationMs: 1400, stopReason: "refusal" }, "Refused · 1.4s"],
    [{ durationMs: 1400, stopReason: "paused" }, "Ended: paused · 1.4s"],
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

  test("names a model by its offered choice", () => {
    expect(modelName(projection, "small")).toBe("Small");
    expect(modelName(projection, "retired")).toBe("retired");
    expect(modelName(undefined, "small")).toBe("small");
  });

  test("selections override the agent's current values", () => {
    const effort = select(noSelections, { source: "option", id: "effort" }, "high");
    const columns = agentColumns(projection, select(effort, { source: "mode" }, "code"));
    expect(choiceName(columns.effort)).toBe("High");
    expect(choiceName(columns.permission)).toBe("Code");
  });

  test("a session applies its selections once each is the current value", () => {
    const config = { ...projection, selectedModeId: "", usage: null };
    const applied = (selections: Record<string, string> | null) =>
      appliesSelections({ ...config, selections });
    expect(applied(null)).toBe(true);
    expect(applied({ llm: "small", missing: "x" })).toBe(true);
    expect(applied({ llm: "small", effort: "high" })).toBe(false);
  });

  test("changing the model clears selections its options no longer offer", () => {
    const chosen = { configOptions: { effort: "high", thinking: false }, modeId: "code" };
    const next = {
      configOptions: projection.configOptions.map((option) =>
        option.id === "effort"
          ? { ...option, options: [{ value: "medium", name: "Medium" }] }
          : option,
      ),
      modes: { currentModeId: "ask", availableModes: [{ id: "ask" }] },
    };
    const selections = select(chosen, { source: "option", id: "llm" }, "small");
    expect(offeredSelections(projection, selections)).toEqual(selections);
    expect(offeredSelections(next, selections)).toEqual({
      configOptions: { llm: "small", thinking: false },
      modeId: "",
    });
    const columns = agentColumns(next, selections);
    expect(choiceName(columns.effort)).toBe("Medium");
    expect(choiceName(columns.permission)).toBe("ask");
  });
});

test("socket addresses stay relative to the page", () => {
  expect(socketUrl(0, "http://127.0.0.1:80/_cap_00/#/sessions/a%2Fb")).toBe(
    "ws://127.0.0.1/_cap_00/ws?since=0&session=a%2Fb",
  );
  expect(socketUrl(7, "http://127.0.0.1:80/_cap_00/#/sessions/a")).toBe(
    "ws://127.0.0.1/_cap_00/ws?since=7",
  );
  expect(socketUrl(0, "https://example.com/")).toBe("wss://example.com/ws?since=0");
});

test("routes round-trip session identifiers", () => {
  expect(parseRoute(sessionHash("A/B"))).toBe("A/B");
  expect(parseRoute(sessionHash(null))).toBeNull();
});

test.each(["#/sessions/%", "#/sessions/%E0%A4%A", "#/sessions/", "#/other"])(
  "malformed route %s opens no session",
  (hash) => {
    expect(parseRoute(hash)).toBeNull();
  },
);

test("session links are independent of the page address", () => {
  expect(sessionLink("A/B")).toBe("chaldea://sessions/A%2FB");
});

test.each(["S1", "A/B", "a?b#c d%"])("the link and address of session %s lead back to it", (id) => {
  expect(parseSessionLink(sessionLink(id))).toBe(id);
  expect(addressedSession(sessionAddress(id))).toBe(id);
});

test.each([
  "chaldea://sessions/",
  "chaldea://sessions/%",
  "chaldea://sessions/a/b",
  "chaldea://sessions/a?b",
  "chaldea://sessions/a#b",
  "chaldea://settings/a",
  "https://example.com/sessions/a",
  "a",
])("%s links to no session", (url) => {
  expect(parseSessionLink(url)).toBeNull();
  expect(addressedSession(url)).toBeNull();
});

test("held sidebar rows stay in their shelf until interaction ends", () => {
  const base: Session = {
    id: "S1",
    parentId: "",
    kind: "main",
    title: "Build",
    titleLocked: false,
    host: "",
    target: "claude",
    acpSessionId: "",
    cwd: "/work",
    additionalDirectories: [],
    branch: "",
    status: "idle",
    lifecycle: "active",
    unread: false,
    config: { configOptions: [], modes: null, selections: null, selectedModeId: "", usage: null },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    pendingHandoffFrom: "",
    pendingHandoffSession: "",
    readOnly: false,
    canCancel: false,
    description: "",
  };
  const held = sectionSessions([base], defaultFilter, null, { id: "S1", section: "working" });
  expect(held.working.map(({ id }) => id)).toEqual(["S1"]);
  expect(held.main).toEqual([]);

  const released = sectionSessions([base], defaultFilter, null, null);
  expect(released.working).toEqual([]);
  expect(released.main.map(({ id }) => id)).toEqual(["S1"]);

  const archived = sectionSessions([{ ...base, lifecycle: "archived" }], defaultFilter, null, {
    id: "S1",
    section: "working",
  });
  expect(archived.working).toEqual([]);
  expect(archived.main).toEqual([]);
});
