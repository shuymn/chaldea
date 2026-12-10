// `toItems` (C5): what the conversation shows for each event kind, and how recorded tool
// entries fold.

import { decode } from "@chaldea/contracts";
import type { EventEnvelope } from "@chaldea/contracts/generated/EventEnvelope";
import { describe, expect, test } from "vitest";

import { threadId } from "../sync/model/server";
import { foldSummary, type Item, toItems } from "./items";

const T = threadId(1);

let n = 0;
function ev(seq: number, kind: string, payload: unknown): EventEnvelope {
  n += 1;
  return {
    stream_id: `thread:${T}`,
    seq,
    event_id: `01930000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`,
    schema_version: 1,
    idempotency_key: `k${n}`,
    kind,
    thread_id: T,
    launch_id: null,
    command_id: null,
    source: { kind: "daemon", agent: null, cli_version: null, transcript: null },
    occurred_at: "2026-01-01T00:00:00Z",
    recorded_at: "2026-01-01T00:00:00Z",
    payload,
  } as EventEnvelope;
}

const text = (inline: string) => ({ inline, encoding: "utf8" });
const L = "0193cccc-0000-7000-8000-000000000001";
const user = (seq: number, t: string) => ev(seq, "user_message", { prompt: text(t), input_id: null });
const assistant = (seq: number, t: string) => ev(seq, "assistant_message", { text: text(t), turn_ref: null });
const tool = (seq: number, name: string, id: string | null, phase = "started") =>
  ev(seq, "tool_activity", { phase, tool_name: name, tool_use_id: id, turn_ref: null, input: text(`in ${seq}`), output: null });
const hidden = (seq: number) => ev(seq, "status_changed", { field: "turn_state", from: "idle", to: "running", cause: "prompt_submitted" });

/** Each item as `kind lo-hi` plus what it shows. */
const shape = (items: Item[]) =>
  items.map((i) => {
    const at = `${i.kind} ${i.lo}-${i.hi}`;
    switch (i.kind) {
      case "user":
      case "assistant":
        return `${at} ${i.text.body}`;
      case "task":
        return `${at} ${i.state}: ${i.summary}`;
      case "approval":
        return `${at} ${i.tool} ${i.preview}`;
      case "exit":
        return `${at} ${i.text}`;
      case "tools":
        return `${at} ${foldSummary(i)} [${i.entries.map((e) => e.seq).join(",")}]`;
    }
  });

describe("toItems", () => {
  test("maps each shown kind, and leaves every other kind to Events", () => {
    const items = toItems([
      ev(1, "thread_registered", { thread_id: T, agent: "claude", cwd: "/w", workspace_id: "ws", parent_thread_id: null, role: "standard", task: null }),
      user(2, "日本語🎌\n二行目"),
      hidden(3),
      assistant(4, "done"),
      ev(5, "task_set", { to: "blocked", by: "human", summary: "D-9c2e: 承認しますか？" }),
      ev(6, "task_set", { to: "active", by: "human", summary: null }),
      ev(7, "approval_requested", {
        approval_id: "0193eeee-0000-7000-8000-000000000001",
        launch_id: L,
        turn_ref: null,
        tool_name: "Bash‮",
        tool_input: text('{"command":"rm -rf target/tmp"}'),
        correlation: null,
      }),
      ev(8, "launch_exited", { launch_id: L, code: 1, signal: null, reason: "exit", death_confirmed: true }),
      ev(9, "future_kind", { anything: true }),
      ev(10, "input_created", { input_id: "0193dddd-0000-7000-8000-000000000001", launch_id: null, initial_state: "queued", text: text("x"), encoding: "bracketed_paste", origin: "pwa", created_by: "human" }),
    ]);
    expect(shape(items)).toEqual([
      "user 2-2 日本語🎌\n二行目",
      "assistant 4-4 done",
      "task 5-5 blocked: D-9c2e: 承認しますか？",
      'approval 7-7 Bash\\u202E {"command":"rm -rf target/tmp"}',
      "exit 8-8 exit, code 1",
    ]);
  });

  test("consecutive tool entries fold into one item across hidden kinds; a shown kind splits them", () => {
    const between = [
      hidden(2),
      ev(5, "input_state_changed", { input_id: "0193dddd-0000-7000-8000-000000000001", from: "queued", to: "sending", reason: { kind: "gate_opened" }, sent_after_seq: null, by: null }),
    ];
    expect(between.map((e) => decode(e).outcome)).toEqual(["typed", "typed"]);
    const items = toItems([
      tool(1, "Bash", "a"),
      between[0]!,
      tool(3, "Bash", "a", "completed"),
      tool(4, "Read", "b"),
      between[1]!,
      tool(6, "Edit", "c"),
      tool(7, "Write", "d"),
      user(8, "next"),
      tool(9, "Grep", "e"),
    ]);
    expect(shape(items)).toEqual([
      "tools 1-7 4 tool calls · Bash, Read, Edit [1,3,4,6,7]",
      "user 8-8 next",
      "tools 9-9 1 tool call · Grep [9]",
    ]);
    expect(items[0]?.key).toBe("tools:1");
  });

  test("a fold counts only non-null tool ids, and says tool activity with none", () => {
    expect(shape(toItems([tool(1, "Bash", null), tool(2, "Bash", null)]))).toEqual(["tools 1-2 tool activity · Bash [1,2]"]);
    expect(shape(toItems([tool(1, "Bash", null), tool(2, "Read", "x"), tool(3, "Read", "x", "completed")]))).toEqual([
      "tools 1-3 1 tool call · Bash, Read [1,2,3]",
    ]);
  });

  test("a fold that grows at its old end keeps its key; one merged with an older page holds the old range", () => {
    const page2 = [tool(4, "Bash", "a"), tool(5, "Read", "b")];
    const before = toItems(page2);
    const live = toItems([...page2, tool(6, "Edit", "c")]);
    expect(live[0]?.key).toBe(before[0]?.key);
    const merged = toItems([user(1, "go"), tool(2, "Grep", "z"), hidden(3), ...page2]);
    expect(shape(merged)).toEqual(["user 1-1 go", "tools 2-5 3 tool calls · Grep, Bash, Read [2,4,5]"]);
    const old = before[0]!;
    expect(merged.some((i) => i.lo <= old.lo && old.hi <= i.hi)).toBe(true);
  });
});
