// An independent model of the daemon's sync side, for the client's tests (test only).
// It imports nothing from sync/: its replay decision is written from mvp §2.4
// "Replay" (not shared with the reducer), its projections from the store's rules (a
// thread's axes on its stream, membership and `closed` on the host stream), and its
// sockets from http §2.6 (heads known per socket, frames built at send selection).

import type { ApprovalRequested } from "@chaldea/contracts/generated/ApprovalRequested";
import type { AttentionCause } from "@chaldea/contracts/generated/AttentionCause";
import type { EventEnvelope } from "@chaldea/contracts/generated/EventEnvelope";
import type { EventsResponse } from "@chaldea/contracts/generated/EventsResponse";
import type { InputInfo } from "@chaldea/contracts/generated/InputInfo";
import type { InputReason } from "@chaldea/contracts/generated/InputReason";
import type { InputState } from "@chaldea/contracts/generated/InputState";
import type { LaunchInfo } from "@chaldea/contracts/generated/LaunchInfo";
import type { ProcessState } from "@chaldea/contracts/generated/ProcessState";
import type { StreamHeadEntry } from "@chaldea/contracts/generated/StreamHeadEntry";
import type { TaskState } from "@chaldea/contracts/generated/TaskState";
import type { ThreadInfo } from "@chaldea/contracts/generated/ThreadInfo";
import type { TurnState } from "@chaldea/contracts/generated/TurnState";
import type { WsServerMessage } from "@chaldea/contracts/generated/WsServerMessage";

export interface ModelConfig {
  /** Scaled `REPLAY_MAX_EVENTS` and `REPLAY_MAX_BYTES` (payload bytes). */
  readonly replayMaxEvents: number;
  readonly replayMaxBytes: number;
  /** `SNAPSHOT_RECENT_EVENTS`. */
  readonly recent: number;
}

export interface Axes {
  process: ProcessState;
  turn: TurnState;
  task: TaskState;
  attention: AttentionCause[];
}

interface ThreadRec {
  readonly id: string;
  readonly agent: "claude" | "codex";
  readonly cwd: string;
  closed: boolean;
  axes: Axes;
  launch: LaunchInfo | null;
  /** Inputs not yet terminal, in creation order. */
  inputs: InputInfo[];
  /** Open approvals, in opening order (`proj_approvals` with no outcome). */
  approvals: ApprovalRequested[];
}

const TERMINAL: readonly InputState[] = ["acked", "rejected", "cancelled", "dismissed"];

interface Db {
  readonly epoch: string;
  readonly logs: Map<string, EventEnvelope[]>;
  readonly threads: Map<string, ThreadRec>;
  /** The paired token is in this database. */
  readonly tokens: boolean;
}

export type Query = {
  readonly stream: string;
  readonly afterSeq: number | null;
  readonly beforeSeq: number | null;
  readonly limit: number;
  readonly epoch: string | null;
};

export type Answer =
  | { readonly status: 200; readonly body: EventsResponse }
  | { readonly status: 400 | 401 | 404 };

const TS = "2026-11-22T09:45:00.000Z";
const hex = (n: number, w: number) => n.toString(16).padStart(w, "0");
export const threadId = (n: number) => `0193abcd-ef01-7000-8000-${hex(n, 12)}`;

/** Bytes of a payload as the store counts `cum_bytes` (its JSON in UTF-8). */
const payloadBytes = (p: unknown) => new TextEncoder().encode(JSON.stringify(p)).length;

export class ModelServer {
  db: Db;
  private epochN = 1;
  private eventN = 1;
  private readonly ever = new Set<string>();
  private readonly cfg: ModelConfig;
  /** Commit listeners: the sockets' `merge` of committed heads. */
  readonly onCommit = new Set<(stream: string, head: number) => void>();

  constructor(cfg: ModelConfig) {
    this.cfg = cfg;
    this.db = this.freshDb(true);
  }

  private freshDb(tokens: boolean): Db {
    const db: Db = {
      epoch: `epoch-${this.epochN}`,
      logs: new Map([["host", []]]),
      threads: new Map(),
      tokens,
    };
    this.epochN += 1;
    return db;
  }

  // ---- writes ---------------------------------------------------------------------------

  private append(stream: string, kind: string, payload: unknown, thread: string | null): void {
    const log = this.db.logs.get(stream);
    if (!log) throw new Error(`no stream ${stream}`);
    const seq = log.length + 1;
    const n = this.eventN++;
    log.push({
      stream_id: stream,
      seq,
      event_id: `01930000-0000-7000-8000-${hex(n, 12)}`,
      schema_version: 1,
      idempotency_key: `model:${n}`,
      kind,
      thread_id: thread,
      launch_id: null,
      command_id: null,
      source: { kind: "daemon", agent: null, cli_version: null, transcript: null },
      occurred_at: TS,
      recorded_at: TS,
      payload,
    });
    for (const f of this.onCommit) f(stream, seq);
  }

  /**
   * Registers thread `n`. A thread id is new once (ids are UUIDs): only a database swap
   * that keeps the thread registers it again, before any client can subscribe in it.
   */
  register(n: number, task: boolean, again = false): void {
    const id = threadId(n);
    if (this.db.threads.has(id) || (this.ever.has(id) && !again)) return;
    this.ever.add(id);
    const rec: ThreadRec = {
      id,
      agent: n % 2 === 0 ? "claude" : "codex",
      cwd: `/work/p${n % 3}`,
      closed: false,
      axes: { process: "exited", turn: "unknown", task: task ? "active" : "none", attention: [] },
      launch: null,
      inputs: [],
      approvals: [],
    };
    this.db.threads.set(id, rec);
    this.db.logs.set(`thread:${id}`, []);
    this.append(
      "host",
      "thread_registered",
      {
        thread_id: id,
        agent: rec.agent,
        cwd: rec.cwd,
        workspace_id: "ws-model",
        parent_thread_id: null,
        role: "standard",
        task: task ? "a task" : null,
      },
      id,
    );
  }

  close(id: string): void {
    const t = this.db.threads.get(id);
    if (!t || t.closed) return;
    t.closed = true;
    this.append("host", "thread_closed", { thread_id: id, by: "human" }, id);
  }

  status<F extends keyof Axes>(id: string, field: F, to: Axes[F]): void {
    const t = this.db.threads.get(id);
    if (!t) return;
    const from = t.axes[field];
    t.axes[field] = to;
    const wire = { process: "process_state", turn: "turn_state", task: "task_state", attention: "attention" }[field];
    this.append(`thread:${id}`, "status_changed", { field: wire, from, to, cause: "spawned" }, id);
  }

  /** An event with a text payload of `size` code units (`text` repeated). */
  message(id: string, size: number, text = "x"): void {
    if (!this.db.threads.has(id)) return;
    const points = Array.from(text);
    const inline = Array.from({ length: Math.max(1, size) }, (_, k) => points[k % points.length]).join("");
    this.append(`thread:${id}`, "assistant_message", { text: { inline, encoding: "utf8" }, turn_ref: null }, id);
  }

  /** A prompt the CLI recorded. */
  userMessage(id: string, text: string): void {
    if (!this.db.threads.has(id)) return;
    this.append(`thread:${id}`, "user_message", { prompt: { inline: text, encoding: "utf8" }, input_id: null }, id);
  }

  /** `task_set` with its `status_changed`, as `chaldea task set` records them. */
  taskSet(id: string, to: Axes["task"], summary: string | null): void {
    if (!this.db.threads.has(id)) return;
    this.append(`thread:${id}`, "task_set", { to, by: `thread:${id}`, summary }, id);
    this.status(id, "task", to);
  }

  toolActivity(id: string, tool: string): void {
    if (!this.db.threads.has(id)) return;
    const input = { inline: JSON.stringify({ command: `run ${tool}` }), encoding: "utf8" };
    this.append(`thread:${id}`, "tool_activity", { phase: "started", tool_name: tool, tool_use_id: null, turn_ref: null, input, output: null }, id);
  }

  /** An event the reader cannot decode (an unknown kind), on a thread stream. */
  unknown(id: string): void {
    if (!this.db.threads.has(id)) return;
    this.append(`thread:${id}`, "future_kind", { anything: true }, id);
  }

  /**
   * A `raw_unknown` event on `host` or a thread's stream: with a valid payload (typed), or
   * one the reader cannot decode (generic). The daemon counts both.
   */
  rawUnknown(stream: string, typed: boolean): void {
    if (!this.db.logs.has(stream)) return;
    const payload = typed
      ? {
          source: "hook",
          reason: "unparseable",
          agent: "claude",
          cli_version: null,
          content_type: "application/json",
          raw: { inline: "{", encoding: "utf8" },
        }
      : { source: 42 };
    this.append(stream, "raw_unknown", payload, stream === "host" ? null : stream.slice("thread:".length));
  }

  /** `launch_reserved`: `launch` becomes the thread's current launch. */
  launchReserved(id: string, launch: string): void {
    const t = this.db.threads.get(id);
    if (!t) return;
    t.launch = { launch_id: launch, pid: null, manual: false, exit_reason: null, death_confirmed: false };
    this.append(
      `thread:${id}`,
      "launch_reserved",
      { launch_id: launch, expected_previous: null, agent: t.agent, argv_digest: "00", manual: false, worktree_id: null },
      id,
    );
  }

  launchExited(id: string, reason: "exit" | "stopped" | "daemon_restart", deathConfirmed: boolean): void {
    const t = this.db.threads.get(id);
    const l = t?.launch;
    if (!t || !l || l.exit_reason !== null) return;
    t.launch = { ...l, exit_reason: reason, death_confirmed: deathConfirmed };
    this.append(
      `thread:${id}`,
      "launch_exited",
      { launch_id: l.launch_id, code: null, signal: null, reason, death_confirmed: deathConfirmed },
      id,
    );
  }

  deathConfirmed(id: string): void {
    const t = this.db.threads.get(id);
    const l = t?.launch;
    if (!t || !l || l.death_confirmed) return;
    t.launch = { ...l, death_confirmed: true };
    this.append(`thread:${id}`, "launch_death_confirmed", { launch_id: l.launch_id, method: "session_scan" }, id);
  }

  inputCreated(id: string, input: string, text: string): void {
    const t = this.db.threads.get(id);
    if (!t || t.inputs.some((i) => i.input_id === input)) return;
    const info: InputInfo = {
      input_id: input,
      launch_id: t.launch?.launch_id ?? null,
      state: "queued",
      text: { inline: text, encoding: "utf8" },
      encoding: "bracketed_paste",
      created_by: "human",
      sent_after_seq: null,
    };
    t.inputs.push(info);
    this.append(
      `thread:${id}`,
      "input_created",
      {
        input_id: input,
        launch_id: info.launch_id,
        initial_state: "queued",
        text: info.text,
        encoding: info.encoding,
        origin: "pwa",
        created_by: "human",
      },
      id,
    );
  }

  inputState(id: string, input: string, to: InputState, reason: InputReason, by: string | null = null): void {
    const t = this.db.threads.get(id);
    const cur = t?.inputs.find((i) => i.input_id === input);
    if (!t || !cur) return;
    const from = cur.state;
    if (TERMINAL.includes(to)) t.inputs = t.inputs.filter((i) => i.input_id !== input);
    else cur.state = to;
    this.append(
      `thread:${id}`,
      "input_state_changed",
      { input_id: input, from, to, reason, sent_after_seq: null, by },
      id,
    );
  }

  /** `approval_requested` for the current launch (a thread without one opens nothing). */
  approvalRequested(id: string, approval: string, tool: string): void {
    const t = this.db.threads.get(id);
    const l = t?.launch;
    if (!t || !l || t.approvals.some((a) => a.approval_id === approval)) return;
    const a: ApprovalRequested = {
      approval_id: approval,
      launch_id: l.launch_id,
      turn_ref: null,
      tool_name: tool,
      tool_input: { inline: JSON.stringify({ command: `run ${tool}` }), encoding: "utf8" },
      correlation: null,
    };
    t.approvals.push(a);
    this.append(`thread:${id}`, "approval_requested", a, id);
  }

  /** `approval_resolved` of an open card. */
  approvalResolved(id: string, approval: string, outcome: "ran" | "expired" | "superseded"): void {
    const t = this.db.threads.get(id);
    if (!t?.approvals.some((a) => a.approval_id === approval)) return;
    t.approvals = t.approvals.filter((a) => a.approval_id !== approval);
    this.append(`thread:${id}`, "approval_resolved", { approval_id: approval, outcome }, id);
  }

  /**
   * A new database: the next epoch with empty streams. Threads in `keep` are registered
   * again in it; `tokens` false is a database without the paired token.
   */
  swap(keep: readonly number[], tokens = true): void {
    this.db = this.freshDb(tokens);
    for (const n of keep) if (this.ever.has(threadId(n))) this.register(n, false, true);
  }

  // ---- reads ----------------------------------------------------------------------------

  head(stream: string): number {
    return this.db.logs.get(stream)?.length ?? 0;
  }

  /** The stream's `raw_unknown` events at or below its head, as the daemon counts them. */
  rawUnknownCount(stream: string): number {
    return this.log(stream).reduce((n, e) => n + (e.kind === "raw_unknown" ? 1 : 0), 0);
  }

  exists(stream: string): boolean {
    return this.db.logs.has(stream);
  }

  log(stream: string): readonly EventEnvelope[] {
    return this.db.logs.get(stream) ?? [];
  }

  thread(id: string): ThreadRec | undefined {
    return this.db.threads.get(id);
  }

  threadIds(): string[] {
    return [...this.db.threads.keys()];
  }

  private info(t: ThreadRec): ThreadInfo {
    return {
      thread_id: t.id,
      agent: t.agent,
      cwd: t.cwd,
      workspace_id: "ws-model",
      parent_thread_id: null,
      role: "standard",
      name: null,
      closed: t.closed,
      process_state: t.axes.process,
      turn_state: t.axes.turn,
      task_state: t.axes.task,
      attention: [...t.axes.attention],
    };
  }

  /** mvp §2.4 "Replay", from the query, the head, and the epoch. */
  private decideReplay(
    q: Query,
    head: number,
    bytesAfter: number,
  ): { plan: "forward" } | { plan: "backward" } | { plan: "snapshot"; reason: "epoch_changed" | "cursor_ahead" | "too_many_events" | "too_many_bytes" } {
    if (q.beforeSeq !== null) return { plan: "backward" };
    const after = q.afterSeq ?? 0;
    if (q.epoch !== null && q.epoch !== this.db.epoch) return { plan: "snapshot", reason: "epoch_changed" };
    if (after > head) return { plan: "snapshot", reason: "cursor_ahead" };
    if (head - after > this.cfg.replayMaxEvents) return { plan: "snapshot", reason: "too_many_events" };
    if (bytesAfter > this.cfg.replayMaxBytes) return { plan: "snapshot", reason: "too_many_bytes" };
    return { plan: "forward" };
  }

  /** One read, as `GET /api/events` answers it. */
  answer(q: Query): Answer {
    if (!this.db.tokens) return { status: 401 };
    const log = this.db.logs.get(q.stream);
    if (!log) return { status: 404 };
    // `decide_replay`'s 400s, after the 404 as in the daemon: a limit out of range, or
    // both cursors.
    if (q.limit < 1 || q.limit > 1000 || (q.afterSeq !== null && q.beforeSeq !== null)) {
      return { status: 400 };
    }
    const head = log.length;
    const after = q.afterSeq ?? 0;
    const bytesAfter = log.slice(after).reduce((n, e) => n + payloadBytes(e.payload), 0);
    const d = this.decideReplay(q, head, bytesAfter);
    const epoch = this.db.epoch;
    if (d.plan === "forward") {
      const events = log.slice(after, after + q.limit);
      return {
        status: 200,
        body: {
          mode: "replay",
          stream_id: q.stream,
          epoch,
          events,
          head_seq: head,
          has_more: after + q.limit < head,
          has_more_before: after >= 1 && head >= 1,
        },
      };
    }
    if (d.plan === "backward") {
      const before = q.beforeSeq ?? 1;
      const hi = Math.min(before - 1, head);
      const lo = Math.max(1, hi - q.limit + 1);
      const events = hi >= 1 ? log.slice(lo - 1, hi) : [];
      return {
        status: 200,
        body: {
          mode: "replay",
          stream_id: q.stream,
          epoch,
          events,
          head_seq: head,
          has_more: hi < head,
          has_more_before: hi >= 1 && lo > 1,
        },
      };
    }
    const rawUnknownCount = this.rawUnknownCount(q.stream);
    if (q.stream === "host") {
      return {
        status: 200,
        body: {
          mode: "snapshot",
          stream_id: q.stream,
          epoch,
          snapshot: {
            stream: "host",
            threads: [...this.db.threads.values()].map((t) => this.info(t)),
            worktrees: [],
            surfaces: [],
            raw_unknown_count: rawUnknownCount,
          },
          as_of_seq: head,
          reason: d.reason,
        },
      };
    }
    const t = this.db.threads.get(q.stream.slice("thread:".length));
    if (!t) return { status: 404 };
    return {
      status: 200,
      body: {
        mode: "snapshot",
        stream_id: q.stream,
        epoch,
        snapshot: {
          stream: "thread",
          thread: this.info(t),
          launch: t.launch === null ? null : { ...t.launch },
          session: null,
          gate: {
            readiness_seq: null,
            readiness_evidence: null,
            last_write_seq: null,
            last_human_write_seq: null,
            last_turn_start_seq: null,
          },
          inputs: t.inputs.map((i) => ({ ...i })),
          open_approvals: t.approvals.map((a) => ({ ...a })),
          worktree: null,
          surfaces: [],
          vt_snapshot: null,
          recent_events: log.slice(Math.max(0, head - this.cfg.recent)),
          raw_unknown_count: rawUnknownCount,
        },
        as_of_seq: head,
        reason: d.reason,
      },
    };
  }

  heads(streams: Iterable<string>): StreamHeadEntry[] {
    const out: StreamHeadEntry[] = [];
    for (const s of streams) {
      const log = this.db.logs.get(s);
      if (log) out.push({ stream_id: s, head_seq: log.length });
    }
    return out;
  }
}

/**
 * One `/api/ws` socket's server side (http §2.6): the subscription set, the heads it
 * knows and announced, and frames built at send selection, never queued.
 */
export class ModelSocket {
  private s: string[] = [];
  private readonly known = new Map<string, number>();
  private readonly announced = new Map<string, number>();
  private headsDue = false;
  private helloSent = false;
  readonly inbox: string[][] = [];
  private readonly server: ModelServer;
  private readonly listener: (stream: string, head: number) => void;

  constructor(server: ModelServer) {
    this.server = server;
    this.listener = (stream, head) => this.merge([{ stream_id: stream, head_seq: head }], false);
    server.onCommit.add(this.listener);
  }

  close(): void {
    this.server.onCommit.delete(this.listener);
  }

  private merge(entries: StreamHeadEntry[], snapshot: boolean): void {
    for (const e of entries) {
      if (!this.s.includes(e.stream_id)) continue;
      this.known.set(e.stream_id, Math.max(this.known.get(e.stream_id) ?? 0, e.head_seq));
    }
    if (snapshot) this.headsDue = true;
  }

  /** Takes one `subscribe` in: the set is replaced by the existing streams of it. */
  receive(): boolean {
    const ids = this.inbox.shift();
    if (!ids) return false;
    this.s = ids.filter((id) => this.server.exists(id));
    for (const k of [...this.known.keys()]) if (!this.s.includes(k)) this.known.delete(k);
    for (const k of [...this.announced.keys()]) if (!this.s.includes(k)) this.announced.delete(k);
    this.merge(this.server.heads(this.s), true);
    return true;
  }

  /** The periodic refresh: a heads read, then a `heads` frame is due. */
  refresh(): void {
    this.merge(this.server.heads(this.s), true);
  }

  /** Builds the next frame at selection, or none. */
  select(): WsServerMessage | null {
    if (!this.helloSent) {
      this.helloSent = true;
      return { type: "hello", epoch: this.server.db.epoch, server_time: "2026-11-22T09:45:00Z" };
    }
    if (this.headsDue) {
      this.headsDue = false;
      const heads = this.s.map((id) => ({ stream_id: id, head_seq: this.known.get(id) ?? 0 }));
      for (const h of heads) this.announced.set(h.stream_id, h.head_seq);
      return { type: "heads", heads };
    }
    for (const id of this.s) {
      const k = this.known.get(id) ?? 0;
      if (k > (this.announced.get(id) ?? 0)) {
        this.announced.set(id, k);
        return { type: "stream_advanced", stream_id: id, head_seq: k };
      }
    }
    return null;
  }
}
