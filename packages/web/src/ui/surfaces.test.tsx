// @vitest-environment jsdom
// The page's surfaces through `App` over a live sim: paging, the live strip, and "Answer" from
// a list row and from the strip. Layout and scroll are checked in a real browser.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { CommandRunner } from "../commands/runner";
import type { Runner } from "../sync/runner";
import type { Sim } from "../sync/sim";
import { threadId } from "../sync/model/server";
import { seeded } from "../sync/ops";
import { DEFAULT_CONFIG, threadStream } from "../sync/state";
import type { DisclosureIntent } from "../terminal/attach";
import type { AnswerRequest } from "../terminal/keys";
import { App } from "./App";
import { harness, I1, running, T } from "./commandFixture";

const seen: { shown: boolean; answer: AnswerRequest | null }[] = [];

vi.mock("../terminal/TerminalView", () => ({
  default: (p: { intent: DisclosureIntent; answer: AnswerRequest | null }) => {
    seen.push({ shown: p.intent.shown(), answer: p.answer });
    return <p>view</p>;
  },
}));

afterEach(() => {
  cleanup();
  seen.length = 0;
});

const A1 = "0193eeee-0000-7000-8000-000000000001";

function mount(sim: Sim) {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of listeners) l();
  };
  const runner = {
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getState: () => sim.state,
    dispatch: (a: Parameters<Sim["dispatch"]>[0]) => {
      sim.dispatch(a);
      notify();
    },
    token: async () => "tok",
    retryStorage: async () => {},
  } as unknown as Runner;
  const h = harness(sim);
  const commands = { ...h.runner, subscribe: () => () => {} } as unknown as CommandRunner;
  render(<App runner={runner} commands={commands} />);
  return {
    h,
    settle: () =>
      act(() => {
        sim.quiesce();
        notify();
      }),
  };
}

const stripAnswer = () =>
  within(document.querySelector("[data-live-strip]") as HTMLElement).getByRole("button", { name: "Answer" });
const rowAnswer = (thread: string) =>
  within(document.querySelector(`li[data-thread="${thread}"]`) as HTMLElement).getByRole("button", { name: "Answer" });

const backward = (sim: Sim) => [...sim.flights.values()].filter((f) => f.req.stream === threadStream(T) && f.req.dir === "backward").length;

describe("conversation", () => {
  test("Load older asks for one page, and is disabled while it loads", () => {
    const sim = running();
    for (let k = 0; k < 12; k++) sim.server.message(T, 3, `m${k}`);
    sim.quiesce();
    const { settle } = mount(sim);
    const older = screen.getByRole("button", { name: "Load older" });
    expect(backward(sim)).toBe(0);
    act(() => {
      fireEvent.click(older);
      fireEvent.click(older);
    });
    expect(backward(sim)).toBe(1);
    expect(screen.getByRole("button", { name: "Loading older…" })).toHaveProperty("disabled", true);
    settle();
    expect(backward(sim)).toBe(0);
    expect(screen.getByRole("button", { name: "Load older" })).toHaveProperty("disabled", false);
  });

  test("an expanded tool fold stays expanded when Load older adds its earlier entries", () => {
    const sim = seeded(DEFAULT_CONFIG);
    for (let k = 0; k < 101; k++) sim.server.toolActivity(T, "Bash");
    sim.dispatch({ type: "select", thread: T });
    sim.quiesce();
    const head = sim.server.head(threadStream(T));
    expect(sim.state.window).toMatchObject({ lo: head - 99, hi: head });
    const { settle } = mount(sim);
    const fold = () => document.querySelector<HTMLDetailsElement>('[data-item="tools"] details')!;
    expect(fold().querySelectorAll("[data-entry]")).toHaveLength(100);
    act(() => {
      fold().open = true;
      fold().dispatchEvent(new Event("toggle"));
    });
    act(() => fireEvent.click(screen.getByRole("button", { name: "Load older" })));
    settle();
    expect(fold().querySelectorAll("[data-entry]")).toHaveLength(101);
    expect(fold().open).toBe(true);
    act(() => {
      fold().open = false;
      fold().dispatchEvent(new Event("toggle"));
    });
    expect(fold().open).toBe(false);
  });

  test("an active input is operable from the live strip when its creation is outside the window", () => {
    const sim = running();
    sim.server.inputCreated(T, I1, "queued prompt");
    for (let k = 0; k < 12; k++) sim.server.message(T, 3, `m${k}`);
    sim.quiesce();
    const w = sim.state.window;
    expect(w?.events.some((e) => e.kind === "input_created")).toBe(false);
    mount(sim);
    const strip = document.querySelector("[data-live-strip]") as HTMLElement;
    expect(strip.querySelector("details")?.open).toBe(true);
    const row = strip.querySelector(`[data-input="${I1}"]`) as HTMLElement;
    expect(within(row).getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", false);
    expect(document.querySelector('form[aria-label="Composer"]')).not.toBeNull();
  });

  test("the conversation is not a live region and shows no timeline rows", () => {
    const sim = running();
    sim.server.message(T, 5, "hello");
    sim.quiesce();
    mount(sim);
    const log = document.querySelector("[data-window-hi]") as HTMLElement;
    expect(log.getAttribute("aria-live")).toBeNull();
    expect(log.closest("[aria-live]")).toBeNull();
    expect(log.dataset.windowHi).toBe(String(sim.state.window?.events.at(-1)?.seq));
    expect(within(log).getByText("hello")).toBeTruthy();
    expect(document.querySelector("[data-events]")).toBeNull();
  });
});

describe("terminal surface", () => {
  test("the strip's Answer shows the terminal surface and hands its card to the view", async () => {
    const sim = running();
    sim.server.approvalRequested(T, A1, "Bash");
    sim.quiesce();
    mount(sim);
    expect(document.querySelector('[data-surface="terminal"]')).toBeNull();
    await act(async () => {
      fireEvent.click(stripAnswer());
      await Promise.resolve();
    });
    await screen.findByText("view");
    const surface = document.querySelector('[data-surface="terminal"]') as HTMLElement;
    expect(within(surface).getByRole("region", { name: "Thread actions" })).toBeTruthy();
    expect(within(surface).getByRole("button", { name: "Close terminal" }).getAttribute("aria-expanded")).toBe("true");
    expect(seen.at(-1)).toMatchObject({ shown: true, answer: { approvalId: A1 } });
    expect(document.querySelector(".layout")?.getAttribute("data-shown")).toBe("terminal");
  });

  test("a waiting row's Answer selects its thread, shows the terminal surface, and hands its card to the view", async () => {
    const sim = running();
    const other = threadId(1);
    sim.dispatch({ type: "select", thread: other });
    sim.quiesce();
    sim.server.approvalRequested(T, A1, "Bash");
    sim.dispatch({ type: "visible", threads: [T] });
    sim.quiesce();
    mount(sim);
    expect(document.querySelector(`li[data-thread="${T}"]`)?.getAttribute("data-group")).toBe("waiting");
    await act(async () => {
      fireEvent.click(rowAnswer(T));
      await Promise.resolve();
    });
    await screen.findByText("view");
    expect(sim.state.selected).toBe(T);
    const surface = document.querySelector('[data-surface="terminal"]') as HTMLElement;
    expect(within(surface).getByRole("button", { name: "Close terminal" }).getAttribute("aria-expanded")).toBe("true");
    expect(seen.at(-1)).toMatchObject({ shown: true, answer: { approvalId: A1 } });
  });

  test("a decision row's Answer opens the conversation, leaving the terminal surface", () => {
    const sim = running();
    sim.server.userMessage(T, "go");
    sim.server.taskSet(T, "blocked", "D-9c2e: Ship it? Options: yes, no.");
    sim.server.status(T, "turn", "idle");
    sim.quiesce();
    const { h } = mount(sim);
    act(() => h.runner.dispatch({ type: "edit", thread: T, text: "a draft" }));
    act(() => fireEvent.click(screen.getByRole("button", { name: "Terminal" })));
    expect(document.querySelector('[data-surface="terminal"]')).not.toBeNull();
    const row = document.querySelector(`li[data-thread="${T}"]`) as HTMLElement;
    expect(row.querySelector("[data-line]")?.textContent).toBe("D-9c2e: Ship it?");
    act(() => fireEvent.click(rowAnswer(T)));
    expect(document.querySelector('[data-surface="terminal"]')).toBeNull();
    expect(document.querySelector(".layout")?.getAttribute("data-shown")).toBe("conversation");
    expect(document.querySelector(".layout")?.getAttribute("data-pane")).toBe("thread");
    expect(seen).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(h.state().drafts[T]?.text).toBe("a draft");
  });

  test("an open permission is answerable from the strip when its request is outside the window", async () => {
    const sim = running();
    sim.server.approvalRequested(T, A1, "Bash");
    for (let k = 0; k < 12; k++) sim.server.message(T, 3, `m${k}`);
    sim.quiesce();
    expect(sim.state.window?.events.some((e) => e.kind === "approval_requested")).toBe(false);
    mount(sim);
    const strip = document.querySelector("[data-live-strip]") as HTMLElement;
    const first = strip.querySelector("li");
    expect(first?.getAttribute("data-card")).toBe(A1);
    expect(first?.querySelector("[data-tool]")?.textContent).toBe("Bash");
    expect(first?.querySelector("[data-tool-input]")?.textContent).toBe('{"command":"run Bash"}');
    await act(async () => {
      fireEvent.click(stripAnswer());
      await Promise.resolve();
    });
    await screen.findByText("view");
    expect(seen.at(-1)).toMatchObject({ shown: true, answer: { approvalId: A1 } });
  });

  test("leaving the surface unmounts it and drops the answer; focus returns to Terminal", async () => {
    const sim = running();
    sim.server.approvalRequested(T, A1, "Bash");
    sim.quiesce();
    mount(sim);
    await act(async () => {
      fireEvent.click(stripAnswer());
      await Promise.resolve();
    });
    await screen.findByText("view");
    const back = screen.getByRole("button", { name: "Back to conversation" });
    back.focus();
    act(() => fireEvent.click(back));
    expect(document.querySelector('[data-surface="terminal"]')).toBeNull();
    const terminal = screen.getByRole("button", { name: "Terminal" });
    expect(document.activeElement).toBe(terminal);
    seen.length = 0;
    act(() => fireEvent.click(terminal));
    expect(screen.getByRole("button", { name: "Open terminal" }).getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
      await Promise.resolve();
    });
    await screen.findByText("view");
    expect(seen.at(-1)).toMatchObject({ shown: true, answer: null });
  });

  test("an Answer given in the same update as leaving the surface is not replayed on the next entry", async () => {
    const sim = running();
    sim.server.approvalRequested(T, A1, "Bash");
    sim.quiesce();
    mount(sim);
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await act(async () => {
      fireEvent.click(stripAnswer());
      fireEvent.click(screen.getByRole("button", { name: "Back to conversation" }));
      await Promise.resolve();
    });
    expect(document.querySelector('[data-surface="terminal"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    const surface = document.querySelector('[data-surface="terminal"]') as HTMLElement;
    expect(within(surface).getByRole("button", { name: "Open terminal" }).getAttribute("aria-expanded")).toBe("false");
    expect(seen.some((s) => s.answer !== null)).toBe(false);
  });

  test("a selection change with the terminal surface open leaves one conversation, the new thread's", () => {
    const sim = running();
    const { settle } = mount(sim);
    act(() => fireEvent.click(screen.getByRole("button", { name: "Terminal" })));
    expect(document.querySelectorAll('[data-surface="terminal"]')).toHaveLength(1);
    const other = threadId(1);
    act(() => fireEvent.click(document.querySelector(`li[data-thread="${other}"] button`)!));
    settle();
    expect(document.querySelectorAll('[data-surface="conversation"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-surface="terminal"]')).toHaveLength(0);
    expect(document.querySelector("[data-window-hi]")?.getAttribute("data-window-hi")).toBe(String(sim.state.window?.events.at(-1)?.seq));
    act(() => fireEvent.click(document.querySelector(`li[data-thread="${T}"] button`)!));
    settle();
    expect(document.querySelector(".layout")?.getAttribute("data-shown")).toBe("conversation");
    expect(document.querySelectorAll('[data-surface="terminal"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-surface="conversation"]')).toHaveLength(1);
  });

  test("the terminal surface names the thread with its axes and holds Events", () => {
    const sim = running();
    mount(sim);
    act(() => fireEvent.click(screen.getByRole("button", { name: "Terminal" })));
    const surface = document.querySelector('[data-surface="terminal"]') as HTMLElement;
    expect(within(surface).getByRole("heading", { level: 2, name: /^Terminal · / })).toBeTruthy();
    expect(surface.querySelector("[data-axes]")?.textContent).toBe("running · running · task none");
    const events = surface.querySelector("[data-events]") as HTMLDetailsElement;
    expect(events.open).toBe(false);
    expect(events.querySelector("ol")?.tagName).toBe("OL");
  });
});
