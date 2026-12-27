import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";

import type { CompactionSegment, Plan } from "../state/transcript";
import { CompactionFold } from "./CompactionFold";
import { PlanView } from "./PlanView";

const origin = { sourceId: "t1:plan:a", kind: "message", title: "Chat", sessionId: "s" } as const;
const plan: Plan = {
  id: "a",
  markdown: "",
  path: "",
  entries: [
    { content: "Read the parser", status: "completed" },
    { content: "Fix the parser", status: "in_progress" },
    { content: "Run the tests", status: "pending" },
  ],
};

describe("plans", () => {
  test("a running plan lists every entry with its state", () => {
    const markup = renderToStaticMarkup(
      createElement(PlanView, { plan, running: true, origin, sessionId: "s1" }),
    );
    expect(markup).toContain("1/3");
    expect([...markup.matchAll(/data-status="(\w+)"/g)].map(([, status]) => status)).toEqual([
      "completed",
      "in_progress",
      "pending",
    ]);
    expect(
      [...markup.matchAll(/role="img" aria-label="([^"]+)"/g)].map(([, name]) => name),
    ).toEqual(["Completed", "In progress", "Pending"]);
  });

  test("a finished plan keeps only its progress", () => {
    const markup = renderToStaticMarkup(
      createElement(PlanView, { plan, running: false, origin, sessionId: "s1" }),
    );
    expect(markup).toContain("1/3");
    expect(markup).not.toContain("Fix the parser");
  });
});

describe("compactions", () => {
  const segment: CompactionSegment = {
    type: "compaction",
    id: "c",
    createdAt: "2026-01-01T00:00:00Z",
    status: "in_progress",
    summary: "",
    error: "",
  };
  const render = (changes: Partial<CompactionSegment>) =>
    renderToStaticMarkup(createElement(CompactionFold, { segment: { ...segment, ...changes } }));

  test.each([
    { changes: {}, label: "Compacting context…", expandable: false },
    { changes: { summary: "partial" }, label: "Compacting context…", expandable: false },
    { changes: { status: "completed" }, label: "Context compacted", expandable: false },
    {
      changes: { status: "completed", summary: "Kept the plan" },
      label: "Context compacted",
      expandable: true,
    },
    { changes: { status: "cancelled" }, label: "Context compaction cancelled", expandable: false },
    {
      changes: { status: "failed", error: "Too long" },
      label: "Context compaction failed",
      expandable: true,
    },
  ])("$changes reads $label", ({ changes, label, expandable }) => {
    const markup = render(changes);
    expect(markup).toContain(label);
    expect(markup.includes("aria-expanded")).toBe(expandable);
    expect(markup).toContain('class="handoff-label');
    expect(markup.includes("<time")).toBe(changes.status !== undefined);
  });
});
