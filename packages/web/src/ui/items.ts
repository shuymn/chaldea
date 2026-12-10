// What the conversation shows of the history window: messages, task reports with a summary,
// permission requests, launch exits, and consecutive recorded tool entries folded into one
// item (hidden kinds between them do not split a fold). Every other kind stays in Events.

import { decode } from "@chaldea/contracts";
import type { EventEnvelope } from "@chaldea/contracts/generated/EventEnvelope";

import { type EventText, eventText } from "./eventText";
import { cardPreview, visible } from "./preview";

interface Base {
  /** Stable while the item's first event stays in the window. */
  readonly key: string;
  /** The seqs of its first and last events. */
  readonly lo: number;
  readonly hi: number;
  readonly at: string;
}

export interface ToolEntry {
  readonly seq: number;
  readonly at: string;
  readonly text: EventText;
}

export type Item =
  | (Base & { readonly kind: "user" | "assistant"; readonly text: EventText })
  | (Base & { readonly kind: "task"; readonly state: string; readonly summary: string })
  | (Base & { readonly kind: "approval"; readonly tool: string; readonly preview: string })
  | (Base & { readonly kind: "exit"; readonly text: string })
  | (Base & {
      readonly kind: "tools";
      /** Distinct non-null `tool_use_id`s; 0 when every entry lacks one. */
      readonly calls: number;
      /** Up to three distinct tool names, in order of appearance. */
      readonly names: readonly string[];
      readonly entries: readonly ToolEntry[];
    });

const label = (s: string) => s.replaceAll("_", " ");

export function toItems(events: readonly EventEnvelope[]): Item[] {
  const out: Item[] = [];
  let fold: { entries: ToolEntry[]; ids: Set<string>; names: string[]; lo: number; at: string } | null = null;
  const flush = () => {
    if (fold === null) return;
    out.push({
      kind: "tools",
      key: `tools:${fold.lo}`,
      lo: fold.lo,
      hi: fold.entries.at(-1)?.seq ?? fold.lo,
      at: fold.at,
      calls: fold.ids.size,
      names: fold.names.slice(0, 3),
      entries: fold.entries,
    });
    fold = null;
  };
  for (const e of events) {
    const d = decode(e);
    if (d.outcome !== "typed") continue;
    const ev = d.event;
    const base = { key: `${ev.kind}:${e.seq}`, lo: e.seq, hi: e.seq, at: e.occurred_at };
    switch (ev.kind) {
      case "tool_activity": {
        const p = ev.payload;
        fold ??= { entries: [], ids: new Set(), names: [], lo: e.seq, at: e.occurred_at };
        fold.entries.push({ seq: e.seq, at: e.occurred_at, text: eventText(e) });
        if (p.tool_use_id !== null) fold.ids.add(p.tool_use_id);
        if (!fold.names.includes(p.tool_name)) fold.names.push(p.tool_name);
        break;
      }
      case "user_message":
        flush();
        out.push({ ...base, kind: "user", text: eventText(e) });
        break;
      case "assistant_message":
        flush();
        out.push({ ...base, kind: "assistant", text: eventText(e) });
        break;
      case "task_set":
        if (ev.payload.summary === null) break;
        flush();
        out.push({ ...base, kind: "task", state: label(ev.payload.to), summary: ev.payload.summary });
        break;
      case "approval_requested":
        flush();
        out.push({
          ...base,
          kind: "approval",
          tool: visible(ev.payload.tool_name),
          preview: cardPreview(eventText(e).body ?? ""),
        });
        break;
      case "launch_exited":
        flush();
        out.push({ ...base, kind: "exit", text: eventText(e).body ?? "" });
        break;
      default:
        break;
    }
  }
  flush();
  return out;
}

/** The fold's one-line summary: "N tool calls · up to three names", or "tool activity". */
export function foldSummary(item: Extract<Item, { kind: "tools" }>): string {
  const head = item.calls === 0 ? "tool activity" : item.calls === 1 ? "1 tool call" : `${item.calls} tool calls`;
  return item.names.length === 0 ? head : `${head} · ${item.names.map(visible).join(", ")}`;
}
