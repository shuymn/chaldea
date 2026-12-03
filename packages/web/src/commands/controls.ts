// When each control is available (docs/design/w2-composer.md §2.2 table and "Dispatch"),
// from the sync state alone. Every command needs `live`; send, ready, and the input
// commands also need a current copy of their thread; Stop and Resume use the latest valid
// copy and the launch the dialog pinned; Spawn needs only `live`.

import { current, HOST, type State, status, threadCopy, threadStream } from "../sync/state";
import { type CmdState, type Command, type Context, retryable } from "./reducer";

/** The session key of the context: socket, its `hello` epoch, the copies' epoch, the generation. */
export function context(s: State): Context {
  const sock = s.socket;
  const session =
    sock?.phase === "open" && sock.epoch !== null && typeof s.generation === "string"
      ? `${sock.id}|${sock.epoch}|${s.epoch ?? ""}|${s.generation}`
      : null;
  return { session, gone: s.gone };
}

export const sameContext = (a: Context, b: Context) => a.session === b.session && a.gone === b.gone;

const live = (s: State) => status(s) === "live";

/** The thread is listed and open (the host owns `closed`, F1); callers drop gone threads through `threadCopy`. */
function open(s: State, thread: string): boolean {
  const host = s.streams[HOST]?.copy;
  if (host?.kind !== "host") return false;
  const row = host.threads[thread];
  return row !== undefined && !row.info.closed;
}

/** Why the thread's send, ready, and input commands are locked now, or null. */
export function lockReason(s: State, thread: string): string | null {
  if (!live(s)) return "Commands wait until the page is live.";
  if (!current(s, threadStream(thread))) return "Commands wait until this thread is caught up.";
  return null;
}

/** Why a refused gesture on `thread` sent nothing, for its notice. */
export function refusal(s: State, name: Command["name"], thread: string | null, retry = false): string {
  if (!live(s)) return "the page is not live";
  // Send, Ready, and the input commands need a current copy; Stop and Resume need one only
  // for a Retry (their first dispatch uses the latest valid copy).
  const needsCurrent = name !== "spawn" && (retry || (name !== "stop" && name !== "resume"));
  if (needsCurrent && thread !== null && !current(s, threadStream(thread))) return "waiting for the thread to catch up";
  if (name === "ready") return "the launch is not available or its open permission cards changed";
  return "it is not available now";
}

export function canSend(s: State, thread: string): boolean {
  const c = threadCopy(s, thread);
  return (
    lockReason(s, thread) === null &&
    open(s, thread) &&
    c !== null &&
    (c.process === "starting" || c.process === "running")
  );
}

/** The launch Mark ready would pin, or null when it is unavailable. */
export function readyLaunch(s: State, thread: string): string | null {
  const c = threadCopy(s, thread);
  if (lockReason(s, thread) !== null || !open(s, thread) || c === null || c.process !== "running") return null;
  return c.launch !== null && !c.launch.exited ? c.launch.id : null;
}

/**
 * The open cards of `launch`, sorted: the set a Mark ready pinned to it names
 * (docs/design/esc-orphan-card.md E2, E6). Another launch's cards never count.
 */
export function readyCards(s: State, thread: string, launch: string): string[] {
  return (threadCopy(s, thread)?.cards ?? [])
    .filter((k) => k.launch === launch)
    .map((k) => k.approvalId)
    .sort();
}

/**
 * Whether a Mark ready pinned to `launch` and naming `cards` (sorted; empty for a plain
 * ready) may go: the launch is still the one Mark ready would pin, and its open cards are
 * exactly `cards`.
 */
export function canReady(s: State, thread: string, launch: string, cards: readonly string[]): boolean {
  if (readyLaunch(s, thread) !== launch) return false;
  const now = readyCards(s, thread, launch);
  return now.length === cards.length && now.every((c, i) => c === cards[i]);
}

/** The launch Stop would pin, or null. */
export function stopLaunch(s: State, thread: string): string | null {
  const c = threadCopy(s, thread);
  if (!live(s) || !open(s, thread) || c?.launch == null || c.launch.exited) return null;
  return c.launch.id;
}

/** The launch Resume would name, or null. */
export function resumeLaunch(s: State, thread: string): string | null {
  const c = threadCopy(s, thread);
  if (!live(s) || !open(s, thread) || c?.launch == null || !c.launch.exited || !c.launch.deathConfirmed) return null;
  return c.launch.id;
}

/** The exited launch whose death is not confirmed: the page shows the hint instead of Resume. */
export function hintLaunch(s: State, thread: string): string | null {
  const c = threadCopy(s, thread);
  if (!open(s, thread) || c?.launch == null || !c.launch.exited || c.launch.deathConfirmed) return null;
  return c.launch.id;
}

function inputState(s: State, thread: string, input: string): string | null {
  return threadCopy(s, thread)?.inputs.find((i) => i.id === input)?.state ?? null;
}

export function canResolve(s: State, thread: string, input: string): boolean {
  return lockReason(s, thread) === null && inputState(s, thread, input) === "unconfirmed";
}

export function canCancel(s: State, thread: string, input: string): boolean {
  return lockReason(s, thread) === null && inputState(s, thread, input) === "queued";
}

export const canSpawn = live;

/**
 * Whether a card key for `approval` may go to `launch` (docs/design/t2-terminal.md §2.5):
 * `live`, a current copy of an open thread whose running launch is `launch`, and the card
 * open there.
 */
export function canKey(s: State, thread: string, launch: string, approval: string): boolean {
  return (
    readyLaunch(s, thread) === launch &&
    (threadCopy(s, thread)?.cards.some((k) => k.approvalId === approval && k.launch === launch) ?? false)
  );
}

/** Error codes that prove a card key wrote no byte (docs/design/t2-terminal.md §6.0 "Write latch"). */
const KEY_ZERO: ReadonlySet<string> = new Set(["card_closed", "key_not_written", "no_live_launch", "launch_changed"]);

/**
 * A card key command as the write latch reads it: `inflight` until its reply; then `written`,
 * `zero` only when the outcome proves no byte was written (W2's not-done, a 401, nothing sent,
 * or one of `KEY_ZERO`'s refusals), else `uncertain`. W2's `settled` is never zero-byte proof
 * by itself: `unknown_after_crash` and every other refusal stay uncertain.
 */
export function keyOutcome(c: Pick<Command, "phase" | "reply">): "inflight" | "written" | "zero" | "uncertain" {
  if (c.phase === "inflight") return "inflight";
  const r = c.reply;
  if (r === null) return "uncertain";
  switch (r.kind) {
    case "ok":
      return "outcome" in r.result && r.result.outcome === "written" ? "written" : "uncertain";
    case "settled":
      return r.code !== null && KEY_ZERO.has(r.code) ? "zero" : "uncertain";
    case "not_done":
    case "unauthorized":
    case "not_sent":
      return "zero";
    case "unreadable":
    case "unknown":
      return "uncertain";
  }
}

/**
 * The gate of a command's target, read from its frozen body: the launch it named must be
 * the one its control would pin now (Ready, Stop, Resume), Ready's cards the launch's open
 * ones, and the input must still be in
 * the state its command acts on. A Retry is shown and dispatched only through this gate.
 */
export function targetGate(c: Pick<Command, "name" | "thread" | "body">): (s: State) => boolean {
  const t = c.thread ?? "";
  let args: Record<string, unknown> = {};
  try {
    args = (JSON.parse(c.body) as { args?: Record<string, unknown> }).args ?? {};
  } catch {
    return () => false;
  }
  const launch = typeof args.expected_launch_id === "string" ? args.expected_launch_id : null;
  const input = typeof args.input_id === "string" ? args.input_id : null;
  const dismiss = args.dismiss_approval_ids;
  const cards = Array.isArray(dismiss) && dismiss.every((x) => typeof x === "string") ? [...(dismiss as string[])].sort() : null;
  switch (c.name) {
    case "send":
      return (s) => canSend(s, t);
    case "ready":
      // A Retry of a dismissal needs the same open cards; a plain one, none.
      return (s) => launch !== null && (cards !== null || dismiss === undefined) && canReady(s, t, launch, cards ?? []);
    // Stop and Resume dispatch on the latest valid copy, but their Retry also waits for a
    // current one: a refollow still paging may show a launch already replaced.
    case "stop":
    case "resume": {
      const pinned = c.name === "stop" ? stopLaunch : resumeLaunch;
      return (s) => launch !== null && current(s, threadStream(t)) && pinned(s, t) === launch;
    }
    case "input_resolve":
      return (s) => input !== null && canResolve(s, t, input);
    case "input_cancel":
      return (s) => input !== null && canCancel(s, t, input);
    case "spawn":
      return canSpawn;
    case "key": {
      const keyLaunch = typeof args.launch_id === "string" ? args.launch_id : null;
      const approval = typeof args.approval_id === "string" ? args.approval_id : null;
      return (s) => keyLaunch !== null && approval !== null && canKey(s, t, keyLaunch, approval);
    }
  }
}

/** Whether the slot's Retry is offered now: not done, in session, after `retry_after`, and its target unchanged. */
export function canRetry(cmds: CmdState, s: State, slot: string): boolean {
  const c = cmds.slots[slot];
  return c !== undefined && retryable(cmds, slot) && targetGate(c)(s);
}

/** A thread as notices name it: agent, cwd, and the first 8 characters of its id. */
export function threadLabel(s: State, thread: string): string {
  const host = s.streams[HOST]?.copy;
  const info = host?.kind === "host" ? host.threads[thread]?.info : undefined;
  const id = thread.slice(0, 8);
  return info ? `${info.agent} ${info.cwd} [${id}]` : `thread [${id}]`;
}

/** The slot of each command. Ready and Stop/Resume are separate, so an unknown Ready never blocks Stop. */
export const slots = {
  spawn: "spawn",
  send: (thread: string) => `send:${thread}`,
  ready: (thread: string) => `ready:${thread}`,
  launch: (thread: string) => `launch:${thread}`,
  input: (input: string) => `input:${input}`,
  /** Card keys (docs/design/t2-terminal.md §2.5): one per thread. */
  key: (thread: string) => `key:${thread}`,
} as const;
