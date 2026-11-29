// @vitest-environment jsdom
// The view's "Answer in terminal" focus handoff (docs/design/t2-terminal.md §6.0 "Card mode"):
// the Operate switch takes focus only for an answer that is still in use, never for one dropped
// with a disconnected view or a close, on a later attempt.

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import type { ViewState } from "./attach";
import type { AnswerRequest, CardPort } from "./keys";

/** The fake controllers made, the latest last; the test moves their state. */
const made: { set(patch: Partial<ViewState>): void }[] = [];

vi.mock("./ghostty", () => ({ loadGhostty: vi.fn(), createEmulator: vi.fn() }));
vi.mock("./attach", async (actual) => {
  const real = await actual<typeof import("./attach")>();
  class AttachController {
    private view: ViewState = real.INITIAL_VIEW;
    private readonly listeners = new Set<() => void>();
    constructor() {
      made.push(this);
    }
    subscribe = (l: () => void) => {
      this.listeners.add(l);
      return () => this.listeners.delete(l);
    };
    getState = () => this.view;
    set(patch: Partial<ViewState>): void {
      this.view = { ...this.view, ...patch };
      for (const l of this.listeners) l();
    }
    start(): void {}
    hide(): void {}
    dispose(): void {}
    answerCard(): void {}
    redraw(): void {}
    setOperate(): void {}
  }
  return { ...real, AttachController };
});

const { default: TerminalView } = await import("./TerminalView");

afterEach(() => {
  cleanup();
  made.length = 0;
});

test("an Answer dropped with a disconnected view, or by a close while connecting, never moves focus later", () => {
  const intent = { shown: () => true, generation: () => "g", subscribe: () => () => {} };
  const credential = { generation: () => "g", token: () => "t", subscribe: () => () => {}, unauthorized: () => {} };
  const props = { thread: "t1", codex: false, credential, intent, cards: {} as CardPort };
  /** A fresh request each time, as the disclosure makes one per Answer. */
  const answer = (): AnswerRequest => ({ approvalId: "a1", from: document.body });
  const view = render(<TerminalView {...props} answer={null} />);
  const ctl = made.at(-1)!;
  const operate = () => screen.getByRole("checkbox", { name: "Operate" });
  act(() => ctl.set({ phase: "ended" }));
  view.rerender(<TerminalView {...props} answer={answer()} />);
  // A later Redraw goes live.
  act(() => ctl.set({ phase: "connecting" }));
  act(() => ctl.set({ phase: "live" }));
  expect(document.activeElement).not.toBe(operate());
  // An Answer while connecting, then a close (the attempt ends), then live again.
  act(() => ctl.set({ phase: "connecting" }));
  view.rerender(<TerminalView {...props} answer={answer()} />);
  act(() => ctl.set({ phase: "ended" }));
  act(() => ctl.set({ phase: "connecting" }));
  act(() => ctl.set({ phase: "live" }));
  expect(document.activeElement).not.toBe(operate());
  // An Answer in use still hands focus over once live.
  view.rerender(<TerminalView {...props} answer={answer()} />);
  expect(document.activeElement).toBe(operate());
});
