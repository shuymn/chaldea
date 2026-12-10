// @vitest-environment jsdom
// Component checks of the list, the timeline, and the status (cheap ones; the 390 × 844
// layout is checked in a real browser).

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { CredentialStore } from "../auth/credential";
import { threadId } from "../sync/model/server";
import { seeded } from "../sync/ops";
import { MODEL_CONFIG, Sim } from "../sync/sim";
import { CommandRunner } from "../commands/runner";
import { Runner } from "../sync/runner";
import { DEFAULT_CONFIG, threadCopy, threadStream } from "../sync/state";
import { App } from "./App";
import { StatusBar } from "./StatusBar";
import { SETTLE_MS, ThreadList } from "./ThreadList";
import { Timeline } from "./Timeline";

afterEach(cleanup);

const noop = () => {};
const handlers = { onSelect: noop, onAnswer: noop, onDecision: noop, onRetry: noop };

const skipTarget = () => document.querySelector(screen.getByText(/^Skip to/).getAttribute("href") ?? "");

function live() {
  const sim = seeded();
  sim.server.unknown(threadId(2));
  sim.server.message(threadId(2), 12, "日本語🎌\n");
  sim.dispatch({ type: "select", thread: threadId(2) });
  sim.quiesce();
  return sim;
}

describe("ui", () => {
  test("unreadable browser storage shows a recoverable state, not connecting", async () => {
    let fail = true;
    const store = {
      listen: () => () => {},
      read: async () => {
        if (fail) throw new Error("storage unavailable");
        return null;
      },
    } as unknown as CredentialStore;
    const runner = new Runner({
      fetch: () => new Promise<Response>(() => {}),
      openSocket: () => {
        throw new Error("unused");
      },
      store,
      now: () => 0,
      socketUrl: (p) => p,
    });
    const commands = new CommandRunner(runner, { fetch: () => new Promise<Response>(() => {}), now: () => 0, uuid: () => "u" });
    render(<App runner={runner} commands={commands} />);
    await act(() => runner.start());
    expect(screen.getByText(/Browser storage is unavailable/)).toBeTruthy();
    expect(skipTarget()).not.toBeNull();
    fail = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await runner.retryStorage();
    });
    expect(screen.queryByText(/Browser storage is unavailable/)).toBeNull();
    expect(screen.getByText(/This link is spent or expired/)).toBeTruthy();
    expect(skipTarget()).not.toBeNull();
    commands.stop();
    runner.stop();
  });

  test("the list is one nav with a heading per group, each row once, named, with its line and labels", () => {
    const sim = live();
    sim.server.close(threadId(3));
    sim.quiesce();
    render(<ThreadList state={sim.state} {...handlers} onVisible={noop} />);
    const nav = screen.getByRole("navigation", { name: "Threads" });
    expect(within(nav).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Working · 1", "Quiet · 2"]);
    const items = within(nav).getAllByRole("listitem");
    expect(items.map((li) => li.dataset.thread).sort()).toEqual([threadId(1), threadId(2), threadId(3)].sort());
    const followed = items.find((li) => li.dataset.thread === threadId(2))!;
    expect(followed.dataset.group).toBe("working");
    expect(followed.querySelector("button span")?.textContent).toContain("claude · p2");
    expect(followed.querySelector("[data-line]")?.textContent).toBe(Array.from({ length: 12 }, (_, k) => Array.from("日本語🎌\n")[k % 5]).join(""));
    expect(followed.textContent).not.toContain("unavailable");
    const other = items.find((li) => li.dataset.thread === threadId(1))!;
    expect(other.dataset.group).toBe("quiet");
    expect(other.textContent).toContain("unavailable");
    expect(other.querySelector("[data-line]")?.textContent).toBe("exited · unknown · task active");
    const closed = items.find((li) => li.dataset.thread === threadId(3))!;
    expect(closed.dataset.group).toBe("quiet");
    expect(closed.querySelector("[data-chip]")?.textContent).toBe("closed");
    expect(items.at(-1)).toBe(closed);
    expect(within(nav).getByRole("button", { current: true })).toBe(followed.querySelector("button"));
  });

  test("a waiting row names its permission and offers Answer for that card", () => {
    const sim = live();
    const L = "0193cccc-0000-7000-8000-000000000001";
    const A = "0193eeee-0000-7000-8000-000000000001";
    sim.server.launchReserved(threadId(2), L);
    sim.server.approvalRequested(threadId(2), A, "Bash");
    sim.quiesce();
    const answers: [string, string][] = [];
    render(<ThreadList state={sim.state} {...handlers} onAnswer={(t, a) => answers.push([t, a])} onVisible={noop} />);
    const nav = screen.getByRole("navigation", { name: "Threads" });
    expect(within(nav).getAllByRole("heading", { level: 2 })[0]?.textContent).toBe("Waiting for you · 1");
    const row = nav.querySelector(`li[data-thread="${threadId(2)}"]`) as HTMLElement;
    expect(row.dataset.group).toBe("waiting");
    expect(row.querySelector("[data-chip]")?.textContent).toBe("permission");
    expect(row.querySelector("[data-line]")?.textContent).toBe('Bash: {"command":"run Bash"}');
    expect(within(nav).getAllByRole("button", { name: "Answer" })).toHaveLength(1);
    fireEvent.click(within(row).getByRole("button", { name: "Answer" }));
    expect(answers).toEqual([[threadId(2), A]]);
  });

  test("a focused row keeps focus when its turn starts awaiting approval", () => {
    const sim = live();
    const id = threadId(2);
    const view = () => <ThreadList state={sim.state} {...handlers} onVisible={noop} />;
    const { rerender } = render(view());
    const button = () => document.querySelector<HTMLButtonElement>(`li[data-thread="${id}"] button`)!;
    button().focus();
    sim.server.status(id, "turn", "awaiting_approval");
    sim.quiesce();
    rerender(view());
    expect(button().closest("li")?.dataset.group).toBe("waiting");
    expect(document.activeElement).toBe(button());
  });

  test("a focused Answer keeps focus when its row changes group, and falls back to the row button without one", () => {
    const sim = live();
    const id = threadId(2);
    const L = "0193cccc-0000-7000-8000-000000000001";
    const A = "0193eeee-0000-7000-8000-000000000001";
    sim.server.launchReserved(id, L);
    sim.server.approvalRequested(id, A, "Bash");
    sim.quiesce();
    const view = () => <ThreadList state={sim.state} {...handlers} onVisible={noop} />;
    const { rerender } = render(view());
    const row = () => document.querySelector<HTMLElement>(`li[data-thread="${id}"]`)!;
    within(row()).getByRole("button", { name: "Answer" }).focus();
    sim.server.status(id, "process", "exited");
    sim.server.close(id);
    sim.quiesce();
    rerender(view());
    expect(row().dataset.group).toBe("quiet");
    expect(document.activeElement).toBe(row().querySelector("button"));
  });

  test("a row that changes group with its id unchanged stays observed and listed once", () => {
    const observed = new Set<Element>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe(el: Element) {
          observed.add(el);
        }
        unobserve(el: Element) {
          observed.delete(el);
        }
        disconnect() {
          observed.clear();
        }
      },
    );
    try {
      const sim = live();
      const T = threadId(2);
      const { rerender } = render(<ThreadList state={sim.state} {...handlers} onVisible={noop} />);
      const before = document.querySelector(`li[data-thread="${T}"]`)!;
      expect(before.getAttribute("data-group")).toBe("working");
      expect(observed.has(before)).toBe(true);
      sim.server.status(T, "turn", "awaiting_approval");
      sim.quiesce();
      rerender(<ThreadList state={sim.state} {...handlers} onVisible={noop} />);
      const rows = document.querySelectorAll(`li[data-thread="${T}"]`);
      expect(rows).toHaveLength(1);
      const after = rows[0]!;
      expect(after.getAttribute("data-group")).toBe("waiting");
      expect(after.querySelector("[data-line]")?.textContent).toBe("Awaiting an approval in the CLI");
      expect(observed.has(after)).toBe(true);
      expect([...observed].filter((el) => !el.isConnected)).toEqual([]);
      expect(observed.size).toBe(document.querySelectorAll("li[data-thread]").length);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("a blocked report followed by more than a snapshot's recent events, with no prompt, still waits", () => {
    const sim = new Sim(DEFAULT_CONFIG, { ...MODEL_CONFIG, recent: 50 });
    const id = threadId(2);
    sim.server.register(1, false);
    sim.server.register(2, false);
    sim.server.taskSet(id, "blocked", "D-0a1b: Ship it? Options: yes, no.");
    for (let k = 0; k < 60; k++) sim.server.message(id, 2, `w${k}`);
    sim.boot();
    sim.dispatch({ type: "select", thread: id });
    sim.quiesce();
    expect(threadCopy(sim.state, id)?.brief).toMatchObject({ taskSeq: 0, promptSeq: 0 });
    render(<ThreadList state={sim.state} {...handlers} onVisible={noop} />);
    const row = document.querySelector<HTMLElement>(`li[data-thread="${id}"]`)!;
    expect(row.closest("[data-group-list]")?.querySelector("h2")?.textContent).toBe("Waiting for you · 1");
    expect(row.querySelector("[data-chip]")?.textContent).toBe("decision");
    expect(row.querySelector("[data-line]")?.textContent).toBe("Decision pending");
    expect(within(row).getByRole("button", { name: "Answer" })).toBeTruthy();
  });

  test("a background stream error is visible on its row, with a retry", () => {
    const sim = live();
    const id = threadId(1);
    const key = threadStream(id);
    sim.dispatch({ type: "visible", threads: [id] });
    sim.quiesce();
    sim.server.message(id, 3);
    sim.connect();
    const request = sim.flight(key, "forward") ?? -1;
    sim.fail(request, { kind: "schema" });
    sim.deliverId(request);
    expect(sim.state.selected).toBe(threadId(2));
    expect(sim.state.streams[key]?.error?.kind).toBe("schema");
    let retried = 0;
    render(<ThreadList state={sim.state} {...handlers} onVisible={noop} onRetry={() => retried++} />);
    const row = screen.getAllByRole("listitem").find((li) => li.dataset.thread === id);
    if (!row) throw new Error("no row");
    expect(within(row).queryByText(/the daemon.s answer did not match/)).not.toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Retry" }));
    expect(retried).toBe(1);
  });

  test("a background stream whose reads fail in transport is marked retrying on its row", () => {
    const sim = live();
    const id = threadId(1);
    sim.dispatch({ type: "visible", threads: [id] });
    sim.quiesce();
    sim.server.message(id, 3);
    sim.connect();
    const request = sim.flight(threadStream(id), "forward") ?? -1;
    sim.fail(request, { kind: "transport" });
    sim.deliverId(request);
    render(<ThreadList state={sim.state} {...handlers} onVisible={noop} />);
    const row = screen.getAllByRole("listitem").find((li) => li.dataset.thread === id);
    expect(row?.textContent).toContain("retrying");
  });

  test("visible rows are reported only once scrolling settles", () => {
    vi.useFakeTimers();
    type Observe = (entries: { target: Element; isIntersecting: boolean }[]) => void;
    const io: { observe: Observe | null } = { observe: null };
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: Observe) {
          io.observe = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      const sim = live();
      const reports: string[][] = [];
      render(<ThreadList state={sim.state} {...handlers} onVisible={(t) => reports.push(t)} />);
      const rows = screen.getAllByRole("listitem");
      io.observe?.(rows.map((target) => ({ target, isIntersecting: true })));
      // The page keeps scrolling without crossing another row boundary.
      for (let k = 0; k < 6; k++) {
        vi.advanceTimersByTime(100);
        fireEvent.scroll(window);
      }
      expect(reports).toEqual([]);
      vi.advanceTimersByTime(SETTLE_MS);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.sort()).toEqual(rows.map((r) => r.dataset.thread).sort());
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  test("hiding the list (one surface under 48rem) keeps the rows last reported on screen", () => {
    vi.useFakeTimers();
    type Observe = (entries: { target: Element; isIntersecting: boolean }[]) => void;
    const io: { observe: Observe | null } = { observe: null };
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: Observe) {
          io.observe = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    let shown = true;
    // jsdom has no layout: the list's own visibility is stubbed.
    Object.defineProperty(HTMLElement.prototype, "checkVisibility", { configurable: true, value: () => shown });
    try {
      const sim = live();
      const reports: string[][] = [];
      const { rerender } = render(<ThreadList state={sim.state} {...handlers} onVisible={(t) => reports.push(t)} />);
      const rows = screen.getAllByRole("listitem");
      const ids = rows.map((r) => r.dataset.thread).sort();
      io.observe?.(rows.map((target) => ({ target, isIntersecting: true })));
      shown = false;
      io.observe?.(rows.map((target) => ({ target, isIntersecting: false })));
      vi.advanceTimersByTime(SETTLE_MS);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.sort()).toEqual(ids);
      sim.server.register(99, false);
      sim.quiesce();
      rerender(<ThreadList state={sim.state} {...handlers} onVisible={(t) => reports.push(t)} />);
      expect(screen.getAllByRole("listitem")).toHaveLength(rows.length + 1);
      fireEvent.scroll(window);
      vi.advanceTimersByTime(SETTLE_MS);
      expect(reports.at(-1)?.sort()).toEqual(ids);
    } finally {
      delete (HTMLElement.prototype as { checkVisibility?: unknown }).checkVisibility;
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  test("the timeline is an ordered list of plain text, unknown events labelled, with window controls", () => {
    const sim = live();
    render(<Timeline state={sim.state} onOlder={noop} onNewer={noop} onLatest={noop} onRetry={noop} />);
    const list = screen.getByRole("list");
    expect(list.tagName).toBe("OL");
    expect(list.getAttribute("aria-live")).toBeNull();
    const items = within(list).getAllByRole("listitem");
    expect(items.map((li) => li.querySelector("span")?.textContent)).toEqual(
      sim.state.window?.events.map((e) => `#${e.seq}`),
    );
    expect(screen.getByText("unknown event")).toBeTruthy();
    const body = screen.getByText((t) => t.startsWith("日本語🎌"));
    expect(body.getAttribute("dir")).toBe("auto");
    expect(body.className).toContain("whitespace-pre-wrap");
    for (const name of ["Older", "Newer", "Jump to latest"]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
  });

  test("status: one status region, and an alert while offline", () => {
    const sim = live();
    const { rerender } = render(<StatusBar state={sim.state} />);
    expect(screen.getByText("live")).toBeTruthy();
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    sim.restart();
    sim.up = false;
    sim.advance(1000);
    sim.serveTicket();
    rerender(<StatusBar state={sim.state} />);
    expect(screen.getByText("offline")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Offline");
    expect(screen.getByText(/^last synced /)).toBeTruthy();
  });
});
