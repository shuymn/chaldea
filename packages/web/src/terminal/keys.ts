// The key bar's keys (docs/design/t2-terminal.md §2.5, D1, D2): each a `KeyToken`
// (supervisor-send §2.6), written as attach bytes in plain mode, arrows by the emulator's
// DECCKM, or sent as a card `key` request in card mode, arrows staged first. The page side of
// card mode (the thread copy's cards, the W2 command path) reaches the view only through
// `CardPort`, so this directory still imports no sync or command state (T2-13).

import type { KeyToken } from "@chaldea/contracts/generated/KeyToken";

import { imeOwnsEnter } from "../ui/keys";

/** The bar, in order (§2.5): Esc, Tab, Ctrl-C | ←, ↑, ↓, → | 1, 2, 3 | Enter. */
export const BAR: readonly (readonly { readonly token: KeyToken; readonly label: string; readonly name: string }[])[] = [
  [
    { token: "escape", label: "Esc", name: "Escape" },
    { token: "tab", label: "Tab", name: "Tab" },
    { token: "ctrl_c", label: "Ctrl-C", name: "Control C" },
  ],
  [
    { token: "left", label: "←", name: "Left" },
    { token: "up", label: "↑", name: "Up" },
    { token: "down", label: "↓", name: "Down" },
    { token: "right", label: "→", name: "Right" },
  ],
  [
    { token: { char: "1" }, label: "1", name: "1" },
    { token: { char: "2" }, label: "2", name: "2" },
    { token: { char: "3" }, label: "3", name: "3" },
  ],
  [{ token: "enter", label: "Enter", name: "Enter" }],
];

/** `MAX_KEYS` (supervisor-send §2.6): a card request is at most 31 staged arrows and its deciding key. */
export const MAX_KEYS = 32;
export const MAX_STAGED = MAX_KEYS - 1;

const ARROW: Readonly<Record<string, string>> = { up: "A", down: "B", right: "C", left: "D" };

/** The tokens that move a dialog's selection without answering it (`card_nav_keys`). */
export function isNav(t: KeyToken): boolean {
  return typeof t === "string" && t in ARROW;
}

/**
 * The bytes of one token as `encode_keys` writes them: arrows `ESC [ A`…, or `ESC O A`… under
 * DECCKM (application cursor mode).
 */
export function keyBytes(t: KeyToken, appCursor: boolean): string {
  if (typeof t !== "string") return t.char;
  switch (t) {
    case "enter":
      return "\r";
    case "escape":
      return "\x1b";
    case "tab":
      return "\t";
    case "backspace":
      return "\x7f";
    case "ctrl_c":
      return "\x03";
    default:
      return `\x1b${appCursor ? "O" : "["}${ARROW[t]}`;
  }
}

/** The shown name of a token, for the staged keys. */
export function tokenLabel(t: KeyToken): string {
  const bytes = keyBytes(t, false);
  return BAR.flat().find((k) => keyBytes(k.token, false) === bytes)?.label ?? bytes;
}

/** `staged` with `t` added, or null when it is full (Clear first). */
export function stage(staged: readonly KeyToken[], t: KeyToken): readonly KeyToken[] | null {
  return staged.length >= MAX_STAGED ? null : [...staged, t];
}

/**
 * The view's IME rule for the bar (W2's guard, `ui/keys.ts` `imeOwnsEnter`): while the
 * terminal's composition holds Enter, or within its window after `compositionend`, the bar's
 * Enter belongs to the IME and sends nothing.
 */
export function barImeOwns(t: KeyToken, composing: boolean, timeStamp: number, lastCompositionEnd: number | null): boolean {
  if (t !== "enter") return false;
  return imeOwnsEnter({
    key: "Enter",
    isComposing: composing,
    keyCode: 0,
    composingFlag: composing,
    timeStamp,
    lastCompositionEnd,
  });
}

/** One open card as the page's thread copy has it. */
export interface Card {
  readonly approvalId: string;
  readonly launch: string;
  readonly toolName: string;
  readonly preview: string;
}

/** The thread copy as card mode reads it. */
export interface CardCopy {
  /** The page is live and the thread's copy current: only then may a card key go. */
  readonly current: boolean;
  /** The copy's open cards. */
  readonly cards: readonly Card[];
}

/** How a card request ended, as the write latch reads it (`inflight` until its reply). */
export type CardOutcome = "inflight" | "written" | "zero" | "uncertain";

/** One card key command, as the page's W2 command state has it. */
export interface CardCommand {
  readonly outcome: CardOutcome;
  /** W2's Retry is offered: not done, in session, after `retry_after`, its card unchanged. */
  readonly retryable: boolean;
  /** The outcome is unknown: only Forget is offered (W2). */
  readonly unknown: boolean;
  /** Its result line. */
  readonly text: string;
}

/** The command in W2's `key` slot, with its id and the card and launch it named. */
export interface SlotCommand extends CardCommand {
  readonly id: string;
  readonly approval: string;
  readonly launch: string;
}

/**
 * The page's side of card mode, built outside the terminal chunk (`ui/cardPort.ts`): the
 * thread copy's cards, and W2's HTTP command path for card `key` requests (slot `key` per
 * thread, its replies and Retry).
 */
export interface CardPort {
  copy(): CardCopy;
  /** Calls `listener` after every change of the copy or the commands. */
  subscribe(listener: () => void): () => void;
  /** A command id, minted before the latch admits the request. */
  newId(): string;
  /** W2's gesture for `key { thread_id, launch_id, keys, approval_id }` under `commandId`. */
  send(commandId: string, launch: string, keys: readonly KeyToken[], approval: string): void;
  /** The command `commandId`, while the page still holds it. */
  command(commandId: string): CardCommand | null;
  /** The command W2's per-thread `key` slot holds now, whichever view sent it. */
  slot(): SlotCommand | null;
  /** W2's Retry of `commandId`: the same id and body bytes. */
  retry(commandId: string): void;
  /** W2's Forget of an unknown `commandId`. */
  forget(commandId: string): void;
}

/** An "Answer in terminal" request: bind the bar to the card and focus the Operate switch. */
export interface AnswerRequest {
  readonly approvalId: string;
  /** Distinguishes repeated requests for the same card. */
  readonly seq: number;
  /**
   * The Answer button, when at the click focus was on it or on nothing; null when focus was
   * anywhere else (the click came without moving it, e.g. from a script while composing).
   * Operate takes focus only for a button, and only while focus is still on it or on nothing,
   * so a delayed view never pulls focus from where the owner is.
   */
  readonly from: Element | null;
}

/**
 * What card mode remembers per page, beside the latches (it outlives views and attempts):
 * which card requests are outstanding, which cards a request may have answered (their
 * deciding keys stay disabled until the stream closes them).
 */
export class CardMemory {
  /** Card request ids awaiting their outcome, with their card. */
  private readonly requests = new Map<string, string>();
  /** Cards with a request that may have written, or is in flight. */
  private readonly attempted = new Set<string>();

  sent(commandId: string, approval: string): void {
    this.requests.set(commandId, approval);
    this.attempted.add(approval);
  }

  /**
   * Applies each outstanding request's outcome once known: a proven zero-byte one frees its
   * card's deciding keys; any other keeps them disabled.
   */
  settle(outcome: (commandId: string) => CardOutcome | null): void {
    for (const [id, approval] of this.requests) {
      const o = outcome(id);
      if (o === null || o === "inflight") continue;
      this.requests.delete(id);
      if (o === "zero") this.attempted.delete(approval);
    }
  }

  wasAttempted(approval: string): boolean {
    return this.attempted.has(approval);
  }
}

/** How long a released press waits for its click (it follows `pointerup` or `keyup`). */
export const CLICK_WINDOW_MS = 1000;

/**
 * The key bar's activation guard (docs/design/t2-terminal.md §2.5): a press observed starting
 * (`pointerdown` per pointer, or `keydown`) records its control and the generation it began
 * under, and its click acts only if it completes on that control under that generation; any
 * other click after an observed start is dropped. A click with no observed start (click-only
 * assistive activation) acts. A release keeps the start only until its click (or
 * `CLICK_WINDOW_MS`); a cancel or blur drops it.
 */
export class ActivationGuard {
  private readonly starts = new Map<string, { key: string; generation: number; released: number | null }>();

  /** `source` is the pointer (`p<pointerId>`) or the keyboard (`kbd`). */
  start(source: string, key: string, generation: number): void {
    this.starts.set(source, { key, generation, released: null });
  }

  release(source: string, at: number): void {
    const s = this.starts.get(source);
    if (s !== undefined && s.released === null) s.released = at;
  }

  /** `pointercancel` of `source`, or every start (`blur`). */
  cancel(source?: string): void {
    if (source === undefined) this.starts.clear();
    else this.starts.delete(source);
  }

  /** A click on `key` at `at` under `generation`: whether it may act. */
  click(key: string, generation: number, at: number): boolean {
    for (const [src, s] of this.starts) if (s.released !== null && at - s.released > CLICK_WINDOW_MS) this.starts.delete(src);
    if (this.starts.size === 0) return true;
    let acts = false;
    for (const [src, s] of this.starts) {
      if (s.key === key && s.generation === generation) acts = true;
      // A click ends its own press and every released one: they had their click.
      if (s.key === key || s.released !== null) this.starts.delete(src);
    }
    return acts;
  }
}
