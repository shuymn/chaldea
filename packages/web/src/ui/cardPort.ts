// The page's side of the key bar's card mode (docs/design/t2-terminal.md §2.5, §6.0 "Write
// latch"), handed to the terminal chunk as its `CardPort`: the thread copy's cards (from the
// stream only, T2-13) and W2's HTTP command path for card `key` requests, slot `key` per
// thread, with W2's replies, Retry gate, and Forget.

import type { KeyToken } from "@chaldea/contracts/generated/KeyToken";

import { canKey, canRetry, keyOutcome, lockReason, slots, targetGate } from "../commands/controls";
import { commandText } from "../commands/messages";
import type { CommandRunner } from "../commands/runner";
import type { Runner } from "../sync/runner";
import { threadCopy } from "../sync/state";
import type { CardPort } from "../terminal/keys";

export function cardPort(sync: Runner, commands: CommandRunner, thread: string, newId = () => crypto.randomUUID()): CardPort {
  const slot = slots.key(thread);
  const find = (id: string) => {
    const c = commands.getState().slots[slot];
    return c?.commandId === id ? c : null;
  };
  const port: CardPort = {
    copy: () => {
      const s = sync.getState();
      return { current: lockReason(s, thread) === null, cards: threadCopy(s, thread)?.cards ?? [] };
    },
    subscribe: (listener) => {
      const a = sync.subscribe(listener);
      const b = commands.subscribe(listener);
      return () => {
        a();
        b();
      };
    },
    newId,
    send: (commandId, launch, keys: readonly KeyToken[], approval) =>
      commands.gesture({
        slot,
        name: "key",
        thread,
        args: { thread_id: thread, launch_id: launch, keys: [...keys], approval_id: approval },
        allowed: (s) => canKey(s, thread, launch, approval),
        commandId,
      }),
    slot: () => {
      const c = commands.getState().slots[slot];
      if (c === undefined) return null;
      let args: { launch_id?: unknown; approval_id?: unknown } = {};
      try {
        args = (JSON.parse(c.body) as { args?: typeof args }).args ?? {};
      } catch {
        return null;
      }
      if (typeof args.launch_id !== "string" || typeof args.approval_id !== "string") return null;
      return {
        id: c.commandId,
        approval: args.approval_id,
        launch: args.launch_id,
        outcome: keyOutcome(c),
        retryable: canRetry(commands.getState(), sync.getState(), slot),
        unknown: c.phase === "check_thread",
        text: commandText(c),
        phase: c.phase,
      };
    },
    command: (id) => {
      const c = port.slot();
      return c?.id === id ? c : null;
    },
    retry: (id) => {
      const c = find(id);
      if (c !== null) commands.retry(slot, c.attempt, "key", targetGate(c));
    },
    forget: (id) => {
      if (find(id) !== null) commands.dispatch({ type: "forget", slot });
    },
  };
  return port;
}
