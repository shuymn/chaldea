// @vitest-environment jsdom
// W2-4 `composer.keys` (docs/design/w2-composer.md §2.1): each composing guard alone blocks
// submission, the 50 ms window's edges, Shift+Enter, the shortcuts, `repeat`, and the
// pointer rule; then the component: the flag and timestamp reset on blur and on a thread
// switch, a blocked Enter is not prevented, a repeat is; then the draft: the textarea keeps
// an edit whose input event has not run across any render, the queued clear empties it only
// while it holds the submitted text (after a composition ends), and a submit takes the text
// shown.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import { slots } from "../commands/controls";
import { type CmdAction, type CmdState, initialCmdState, reduceCommands } from "../commands/reducer";
import { threadId } from "../sync/model/server";
import { seeded } from "../sync/ops";
import { Composer } from "./Composer";
import { decide, type KeyFacts } from "./keys";
import type { Ops } from "./ops";

afterEach(cleanup);

const BASE: KeyFacts = {
  key: "Enter",
  repeat: false,
  shift: false,
  ctrlOrMeta: false,
  isComposing: false,
  keyCode: 13,
  composingFlag: false,
  timeStamp: 1000,
  lastCompositionEnd: null,
  finePointer: true,
};

describe("composer.keys", () => {
  test.each<[string, Partial<KeyFacts>, ReturnType<typeof decide>]>([
    ["plain Enter, fine pointer", {}, "submit"],
    ["isComposing only", { isComposing: true }, "ime"],
    ["keyCode 229 only", { keyCode: 229 }, "ime"],
    ["composing flag only", { composingFlag: true }, "ime"],
    ["window only (10 ms after compositionend)", { lastCompositionEnd: 990 }, "ime"],
    ["49 ms after compositionend", { lastCompositionEnd: 951 }, "ime"],
    ["50 ms after compositionend", { lastCompositionEnd: 950 }, "submit"],
    ["inverted timestamp (keydown 10 ms before compositionend)", { lastCompositionEnd: 1010 }, "ime"],
    ["the window is absolute: 50 ms before compositionend", { lastCompositionEnd: 1050 }, "submit"],
    ["no compositionend with a small timeStamp", { timeStamp: 5, lastCompositionEnd: null }, "submit"],
    ["each guard blocks Ctrl+Enter too", { ctrlOrMeta: true, isComposing: true }, "ime"],
    ["229 blocks Cmd+Enter", { ctrlOrMeta: true, keyCode: 229 }, "ime"],
    ["Shift+Enter", { shift: true }, "newline"],
    ["Shift+Enter repeat stays native", { shift: true, repeat: true }, "newline"],
    ["Ctrl/Cmd+Enter on a coarse pointer", { ctrlOrMeta: true, finePointer: false }, "submit"],
    ["plain Enter on a coarse pointer", { finePointer: false }, "newline"],
    ["repeat after the window", { repeat: true, lastCompositionEnd: 900 }, "ignore"],
    ["repeat of Ctrl+Enter", { repeat: true, ctrlOrMeta: true }, "ignore"],
    ["another key", { key: "a" }, "newline"],
  ])("%s", (_, facts, want) => {
    expect(decide({ ...BASE, ...facts })).toBe(want);
  });
});

// ---- the component -----------------------------------------------------------------------

const T1 = threadId(2);

function setup(text = "こんにちは") {
  const sim = seeded();
  sim.server.status(T1, "process", "running");
  sim.dispatch({ type: "select", thread: T1 });
  sim.quiesce();
  const cmds: CmdState = { ...initialCmdState(0), drafts: { [T1]: { text, revision: 1 } } };
  const send = vi.fn();
  const ops = { edit: vi.fn(), send } as unknown as Ops;
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: fine)" }));
  const view = render(<Composer state={sim.state} cmds={cmds} thread={T1} ops={ops} />);
  const box = screen.getByLabelText("Message");
  return { sim, cmds, ops, send, view, box };
}

/** Fires a keydown; returns whether it was not prevented. */
function key(el: Element, init: KeyboardEventInit & { keyCode?: number; timeStamp?: number }) {
  const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) Object.defineProperty(e, "keyCode", { value: init.keyCode });
  if (init.timeStamp !== undefined) Object.defineProperty(e, "timeStamp", { value: init.timeStamp });
  return el.dispatchEvent(e);
}

function compositionEnd(el: Element, timeStamp: number) {
  const e = new CompositionEvent("compositionend", { bubbles: true, data: "日本" });
  Object.defineProperty(e, "timeStamp", { value: timeStamp });
  el.dispatchEvent(e);
}

describe("composer", () => {
  afterEach(() => vi.unstubAllGlobals());

  test("a composing Enter is neither sent nor prevented; a later Enter is sent and prevented", () => {
    const { box, send } = setup();
    fireEvent.compositionStart(box);
    expect(key(box, {})).toBe(true);
    compositionEnd(box, 1000);
    expect(key(box, { timeStamp: 1020 })).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(key(box, { timeStamp: 1100 })).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("isComposing alone, through the component, holds the Enter without preventing it", () => {
    const { box, send } = setup();
    expect(key(box, { isComposing: true })).toBe(true);
    expect(key(box, { isComposing: true, ctrlKey: true })).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  test("Ctrl+Enter while the send slot is held is prevented and passed to the reducer", () => {
    const sim = seeded();
    sim.server.status(T1, "process", "running");
    sim.dispatch({ type: "select", thread: T1 });
    sim.quiesce();
    const held = {
      attempt: 1,
      slot: `send:${T1}`,
      name: "send",
      commandId: "c",
      body: "{}",
      generation: "g",
      session: "s",
      thread: T1,
      label: null,
      text: "x",
      revision: 1,
      phase: "inflight",
      reply: null,
      retryAt: null,
      stale: false,
    } as const;
    const cmds: CmdState = {
      ...initialCmdState(0),
      drafts: { [T1]: { text: "next", revision: 2 } },
      slots: { [held.slot]: held },
    };
    const send = vi.fn();
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: fine)" }));
    render(<Composer state={sim.state} cmds={cmds} thread={T1} ops={{ edit: vi.fn(), send } as unknown as Ops} />);
    const box = screen.getByLabelText("Message");
    expect(key(box, { ctrlKey: true })).toBe(false);
    expect(key(box, {})).toBe(false);
    // Each reaches the reducer, which refuses the held slot with a notice (visibility.test).
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("blur resets the flag and the timestamp", () => {
    const { box, send } = setup();
    fireEvent.compositionStart(box);
    fireEvent.blur(box);
    expect(key(box, { timeStamp: 5000 })).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    compositionEnd(box, 6000);
    fireEvent.blur(box);
    key(box, { timeStamp: 6010 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("a thread switch (a new composer) resets them", () => {
    const { box, send, view, sim, cmds, ops } = setup();
    fireEvent.compositionStart(box);
    view.rerender(<Composer key="other" state={sim.state} cmds={cmds} thread={T1} ops={ops} />);
    key(screen.getByLabelText("Message"), { timeStamp: 10 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("a repeating submit shortcut is prevented and sends nothing", () => {
    const { box, send } = setup();
    expect(key(box, { repeat: true })).toBe(false);
    expect(key(box, { repeat: true, ctrlKey: true })).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  test("on a coarse pointer plain Enter is left to the browser", () => {
    const { box, send } = setup();
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(key(box, {})).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(key(box, { metaKey: true })).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("an invalid draft is marked aria-invalid with a described error", () => {
    const sim = seeded();
    const cmds: CmdState = { ...initialCmdState(0), drafts: { [T1]: { text: "", revision: 1 } }, invalid: { [T1]: "empty" } };
    render(<Composer state={sim.state} cmds={cmds} thread={T1} ops={{} as Ops} />);
    const box = screen.getByLabelText("Message");
    expect(box.getAttribute("aria-invalid")).toBe("true");
    const ids = (box.getAttribute("aria-describedby") ?? "").split(" ");
    expect(ids.map((i) => document.getElementById(i)?.textContent).join(" ")).toMatch(/Write a message first/);
  });
});

// ---- the draft ---------------------------------------------------------------------------

/** The browser's edit, not yet seen by React (the native setter skips React's value tracker). */
function browserEdit(box: HTMLElement, text: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
}

type Act = { type: CmdAction["type"] } & Record<string, unknown>;
const reduce = (s: CmdState, a: Act) => reduceCommands(s, { now: 0, ...a } as CmdAction)[0];
const edited = (s: CmdState, text: string) => reduce(s, { type: "edit", thread: T1, text });

/** `text` sent from T1's composer, its reply held. */
function sending(text: string): CmdState {
  let s = reduce(initialCmdState(0), { type: "context", ctx: { session: "s", gone: {} } });
  s = edited(s, text);
  return reduce(s, {
    type: "gesture",
    slot: slots.send(T1),
    name: "send",
    thread: T1,
    label: null,
    args: {},
    allowed: true,
    commandId: "c1",
    generation: "g",
  });
}

/** The send's `queued` reply. */
function queued(s: CmdState): CmdState {
  const attempt = s.slots[slots.send(T1)]!.attempt;
  return reduce(s, {
    type: "reply",
    attempt,
    reply: { kind: "ok", status: 200, result: { input_id: "i1", state: "queued", reject_reason: null } },
  });
}

function mount(cmds: CmdState) {
  const sim = seeded();
  sim.server.status(T1, "process", "running");
  sim.dispatch({ type: "select", thread: T1 });
  sim.quiesce();
  const ops = { edit: vi.fn(), send: vi.fn() } as unknown as Ops;
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: fine)" }));
  const view = render(<Composer state={sim.state} cmds={cmds} thread={T1} ops={ops} />);
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  const rerender = (next: CmdState) => view.rerender(<Composer state={sim.state} cmds={next} thread={T1} ops={ops} />);
  return { sim, ops, view, box, rerender };
}

describe("composer.draft", () => {
  afterEach(() => vi.unstubAllGlobals());

  test("a render for another change keeps an edit whose input event has not run", () => {
    const s = edited(initialCmdState(0), "first prompt");
    const { box, ops, rerender } = mount(s);
    browserEdit(box, "a new draft 新しい");
    rerender({ ...s, notice: { seq: 1, text: "n" } });
    fireEvent.input(box);
    expect(ops.edit).toHaveBeenCalledWith(T1, "a new draft 新しい");
  });

  test("a queued reply clears the textarea that holds the submitted text", () => {
    const s = sending("first prompt");
    const { box, rerender } = mount(s);
    rerender(queued(s));
    expect(box.value).toBe("");
  });

  test("a pending edit survives a queued reply", () => {
    const s = sending("first prompt");
    const { box, ops, rerender } = mount(s);
    browserEdit(box, "次の下書き");
    rerender(queued(s));
    expect(box.value).toBe("次の下書き");
    fireEvent.input(box);
    expect(ops.edit).toHaveBeenCalledWith(T1, "次の下書き");
  });

  test("a newer recorded revision survives a queued reply, even with the submitted text", () => {
    let s = sending("first prompt");
    s = edited(edited(s, "first prompt!"), "first prompt");
    const { box, rerender } = mount(s);
    const after = queued(s);
    rerender(after);
    expect(after.drafts[T1]!.text).toBe("first prompt");
    expect(box.value).toBe("first prompt");
  });

  test("a pending edit survives an aria-invalid change", () => {
    const s = initialCmdState(0);
    const { box, ops, rerender } = mount(s);
    browserEdit(box, "新しい");
    rerender({ ...s, invalid: { [T1]: "empty" } });
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(box.value).toBe("新しい");
    fireEvent.input(box);
    expect(ops.edit).toHaveBeenCalledWith(T1, "新しい");
  });

  test("a submit records a pending edit before it sends", () => {
    const { box, ops } = mount(initialCmdState(0));
    browserEdit(box, "新しい");
    fireEvent.submit(box.closest("form")!);
    expect(ops.edit).toHaveBeenCalledWith(T1, "新しい");
    expect((ops.edit as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]).toBeLessThan(
      (ops.send as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
    );
  });

  test("a composition in progress survives a queued reply, and the clear is not applied to its text", () => {
    const s = sending("first prompt");
    const { box, ops, rerender } = mount(s);
    fireEvent.compositionStart(box);
    const after = queued(s);
    rerender(after);
    // Deferred while composing.
    expect(box.value).toBe("first prompt");
    browserEdit(box, "first prompt次の");
    fireEvent.input(box);
    expect(ops.edit).toHaveBeenCalledWith(T1, "first prompt次の");
    rerender(edited(after, "first prompt次の"));
    fireEvent.compositionEnd(box);
    expect(box.value).toBe("first prompt次の");
  });

  test("a clear deferred by a composition with no edit applies at compositionend", () => {
    const s = sending("first prompt");
    const { box, rerender } = mount(s);
    fireEvent.compositionStart(box);
    rerender(queued(s));
    expect(box.value).toBe("first prompt");
    fireEvent.compositionEnd(box);
    expect(box.value).toBe("");
  });

  test("a thread switch starts from that thread's stored draft", () => {
    const s = edited(initialCmdState(0), "first prompt");
    const { box, view, sim, ops } = mount(s);
    browserEdit(box, "unsaved");
    view.rerender(<Composer key="other" state={sim.state} cmds={edited(s, "stored")} thread={T1} ops={ops} />);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("stored");
  });
});
