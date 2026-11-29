// @vitest-environment jsdom
// The key bar's activation guard as wired into its controls (docs/design/t2-terminal.md §2.5
// "Activation guard"; T2-11): a press observed starting under one generation never acts
// under another, Retry and the picker included; a click with no observed start acts.

import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import { type AttachController, type BarView, CHOOSE_ENDED, CHOOSE_RESYNCED, type ViewState } from "./attach";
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

/** Fires `e` on `el` with the time stamp `at`. */
function at(el: Element | Window, e: Event, ms: number) {
  Object.defineProperty(e, "timeStamp", { value: ms });
  fireEvent(el, e);
}

/** A click as Chromium and WebKit deliver it after a touch: with the pointer's id and type. */
function tapClick(el: Element, id: number) {
  const e = createEvent.click(el);
  Object.defineProperty(e, "pointerId", { value: id });
  Object.defineProperty(e, "pointerType", { value: "touch" });
  fireEvent(el, e);
}

describe("keybar.guard_wiring", () => {
  test("Space held on 1 across a re-arm, Shift tapped and released meanwhile, more than a second: nothing", () => {
    const { ctl, move } = mount({ ...BAR, mode: "choose", bound: null, retry: false });
    const one = screen.getByRole("button", { name: "1" });
    at(one, createEvent.keyDown(one, { key: " " }), 0);
    at(window, createEvent.keyUp(window, { key: "Shift" }), 10);
    // "Answer in terminal" for B without moving focus.
    move({ mode: "card", bound: CARD(2), generation: 2 });
    at(window, createEvent.keyUp(window, { key: " " }), 2000);
    at(one, createEvent.click(one), 2000);
    expect(ctl.barKey).not.toHaveBeenCalled();
  });

  test("a pointer that started on 1 never clicks 2: nothing, under a newer generation or the same one", () => {
    const { ctl, move } = mount();
    const one = screen.getByRole("button", { name: "1" });
    const two = screen.getByRole("button", { name: "2" });
    fireEvent.pointerDown(one, { pointerId: 7 });
    move({ mode: "plain", bound: null, cards: [], generation: 2 });
    tapClick(two, 7);
    fireEvent.pointerDown(one, { pointerId: 8 });
    tapClick(two, 8);
    expect(ctl.barKey).not.toHaveBeenCalled();
    // A fresh tap on 2 acts.
    fireEvent.pointerDown(two, { pointerId: 9 });
    tapClick(two, 9);
    expect(ctl.barKey).toHaveBeenCalledTimes(1);
  });

  test("a pointer's click consumes it: a late second click from that pointer, with no new press, does nothing", () => {
    const { ctl } = mount();
    const two = screen.getByRole("button", { name: "2" });
    fireEvent.pointerDown(two, { pointerId: 9 });
    tapClick(two, 9);
    tapClick(two, 9);
    expect(ctl.barKey).toHaveBeenCalledTimes(1);
  });

  test("a click on 2 does not clear 1's older press: 1's stale click sends nothing", () => {
    const { ctl, move } = mount();
    const one = screen.getByRole("button", { name: "1" });
    const two = screen.getByRole("button", { name: "2" });
    fireEvent.pointerDown(one, { pointerId: 1 });
    move({ bound: CARD(2), generation: 2 });
    fireEvent.pointerUp(window, { pointerId: 1 });
    fireEvent.click(two);
    fireEvent.click(one);
    expect(ctl.barKey.mock.calls.map(([t]) => t)).not.toContainEqual({ char: "1" });
  });

  test("a cancelled press drops its trailing click; a key never pressed acts on a click", () => {
    const { ctl, move } = mount();
    const one = screen.getByRole("button", { name: "1" });
    fireEvent.pointerDown(one, { pointerId: 1 });
    fireEvent.pointerCancel(window, { pointerId: 1 });
    fireEvent.click(one);
    expect(ctl.barKey).not.toHaveBeenCalled();
    fireEvent.pointerDown(one, { pointerId: 1 });
    move({ generation: 2 });
    window.dispatchEvent(new FocusEvent("blur"));
    fireEvent.click(one);
    expect(ctl.barKey).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "3" }));
    expect(ctl.barKey).toHaveBeenCalledTimes(1);
  });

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

  test("a press survives focus moving between elements (only the window's blur cancels it)", () => {
    const { ctl } = mount();
    const one = screen.getByRole("button", { name: "1" });
    fireEvent.pointerDown(one, { pointerId: 1 });
    fireEvent.blur(screen.getByRole("button", { name: "Use raw terminal keys" }));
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

// §2.5 "Arrivals": a resync with no card to choose pauses the keys and says why.
describe("keybar.pause", () => {
  test("a resync with no card open is labelled a pause and says why; with a card, or another cause, it is a choice", () => {
    const { move } = mount({ ...BAR, mode: "choose", bound: null, cards: [], retry: false, cause: CHOOSE_RESYNCED });
    const label = () => document.querySelector("[data-bar-label]")?.textContent;
    expect(label()).toBe("Terminal keys paused");
    expect(screen.getByRole("status").textContent).toBe(CHOOSE_RESYNCED);
    expect(CHOOSE_RESYNCED).toContain("may have hidden an approval");
    move({ cards: [CARD(1)], cause: "Approval open — choose a card", generation: 2 });
    expect(label()).toBe("Choose a card");
    move({ cards: [], cause: CHOOSE_ENDED, generation: 3 });
    expect(label()).toBe("Choose a card");
  });
});
