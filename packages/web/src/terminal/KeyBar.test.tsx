// @vitest-environment jsdom
// The key bar's activation guard as wired into its controls (docs/design/t2-terminal.md §2.5
// "Activation guard"; T2-11): a press observed starting under one generation never acts
// under another, Retry and the picker included; a click with no observed start acts.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { AttachController, BarView, ViewState } from "./attach";
import { KeyBar } from "./KeyBar";
import type { Card } from "./keys";

afterEach(cleanup);

const CARD = (n: number): Card => ({ approvalId: `a${n}`, launch: "L", toolName: "Bash", preview: `echo ${n}` });

const BAR: BarView = {
  mode: "card",
  enabled: true,
  current: true,
  cards: [CARD(1), CARD(2)],
  bound: CARD(1),
  staged: [],
  decide: true,
  retry: true,
  forget: false,
  result: "Not done: the daemon is busy.",
  cause: null,
  generation: 1,
};

/** A bar over a fake controller whose state the test moves. */
function mount(bar: BarView = BAR) {
  let state = { bar } as ViewState;
  const ctl = {
    getState: () => state,
    barKey: vi.fn(),
    pickCard: vi.fn(),
    retryCard: vi.fn(),
    forgetCard: vi.fn(),
    clearStaged: vi.fn(),
    useRawKeys: vi.fn(),
  };
  const view = render(<KeyBar bar={bar} ctl={ctl as unknown as AttachController} id="k" />);
  const move = (next: Partial<BarView>) => {
    state = { bar: { ...state.bar, ...next } } as ViewState;
    view.rerender(<KeyBar bar={state.bar} ctl={ctl as unknown as AttachController} id="k" />);
  };
  return { ctl, move };
}

/** A pointer press on `el`: down, then (after `between`) up on the window, then the click. */
function press(el: Element, between: () => void = () => {}) {
  fireEvent.pointerDown(el, { pointerId: 1 });
  between();
  fireEvent.pointerUp(window, { pointerId: 1 });
  fireEvent.click(el);
}

describe("keybar.guard_wiring", () => {
  test("Retry pressed across a slot change does nothing; a fresh press retries", () => {
    const { ctl, move } = mount();
    const retry = screen.getByRole("button", { name: "Retry" });
    press(retry, () => move({ generation: 2, result: "Not done: the daemon is busy (again)." }));
    expect(ctl.retryCard).not.toHaveBeenCalled();
    press(retry);
    expect(ctl.retryCard).toHaveBeenCalledTimes(1);
  });

  test("a key pressed across a binding change does nothing; a click with no observed press acts", () => {
    const { ctl, move } = mount();
    const one = screen.getByRole("button", { name: "1" });
    press(one, () => move({ bound: CARD(2), generation: 2 }));
    expect(ctl.barKey).not.toHaveBeenCalled();
    fireEvent.click(one);
    expect(ctl.barKey).toHaveBeenCalledTimes(1);
  });

  test("a press survives focus moving between elements; the window's blur clears it", () => {
    const { ctl, move } = mount();
    const one = screen.getByRole("button", { name: "1" });
    const raw = screen.getByRole("button", { name: "Use raw terminal keys" });
    fireEvent.pointerDown(one, { pointerId: 1 });
    move({ generation: 2 });
    fireEvent.blur(raw);
    fireEvent.pointerUp(window, { pointerId: 1 });
    fireEvent.click(one);
    expect(ctl.barKey).not.toHaveBeenCalled();
    fireEvent.pointerDown(one, { pointerId: 1 });
    move({ generation: 3 });
    window.dispatchEvent(new FocusEvent("blur"));
    fireEvent.click(one);
    expect(ctl.barKey).toHaveBeenCalledTimes(1);
  });

  test("the picker's change after a press under an older generation is dropped", () => {
    const { ctl, move } = mount();
    const select = screen.getByRole("combobox", { name: "Card" });
    fireEvent.pointerDown(select, { pointerId: 1 });
    move({ cards: [CARD(1), CARD(2), CARD(3)], generation: 2 });
    fireEvent.change(select, { target: { value: "a2" } });
    expect(ctl.pickCard).not.toHaveBeenCalled();
    fireEvent.pointerUp(window, { pointerId: 1 });
    fireEvent.pointerDown(select, { pointerId: 1 });
    fireEvent.change(select, { target: { value: "a2" } });
    expect(ctl.pickCard).toHaveBeenCalledWith("a2");
  });

  test("keys stay mounted across a binding change: focus stays on the key", () => {
    const { move } = mount();
    const down = screen.getByRole("button", { name: "Down" });
    down.focus();
    move({ mode: "choose", bound: null, generation: 2, cause: "Card ended — choose a card" });
    expect(document.activeElement).toBe(down);
    expect(screen.getByRole("status").textContent).toBe("Card ended — choose a card");
  });
});
