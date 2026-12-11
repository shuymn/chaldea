// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { CommandRunner } from "../commands/runner";
import type { Runner } from "../sync/runner";
import { seeded } from "../sync/ops";
import { type Sim, TEST_CONFIG } from "../sync/sim";
import { threadCopy, threadStream } from "../sync/state";
import { App } from "./App";
import { harness, running, T } from "./commandFixture";
import { parseDecision } from "./decision";
import { R3 } from "./decisionFixture";

vi.mock("../terminal/TerminalView", () => ({ default: () => <p>view</p> }));

afterEach(cleanup);

type Parsed = { id: string; question: string; labels: string[]; tappable: boolean } | null;

const shape = (summary: string): Parsed => {
  const d = parseDecision(summary);
  return d === null ? null : { id: d.id, question: d.question, labels: d.options.map((o) => o.label), tappable: d.tappable };
};

describe("decision.parse", () => {
  test.each<[string, string, Parsed]>([
    ["the R3 frame", R3, { id: "D-9c2e", question: "画面の下書きを承認しますか？", labels: ["approve", "revise"], tappable: true }],
    ["bare labels", "D-0a1b: Ship it? Options: yes, no.", { id: "D-0a1b", question: "Ship it?", labels: ["yes", "no"], tappable: true }],
    ["the role scripts' tests", "D-3f2a: name? Options: alpha, beta.", { id: "D-3f2a", question: "name?", labels: ["alpha", "beta"], tappable: true }],
    ["Japanese labels, full-width parenthesis and 。", "D-ABCD: どちらにしますか？ Options: 承認（推奨）, 却下 (理由を書く)。", { id: "D-ABCD", question: "どちらにしますか？", labels: ["承認", "却下"], tappable: true }],
    ["no final period", "D-1234: Which? Options: a, b", { id: "D-1234", question: "Which?", labels: ["a", "b"], tappable: true }],
    ["a multi-line question", "D-1234: 一行目\n二行目？ Options: a, b.", { id: "D-1234", question: "一行目\n二行目？", labels: ["a", "b"], tappable: true }],
    ["times keep their colon", "D-cafe: When? Options: 09:00, 09:30.", { id: "D-cafe", question: "When?", labels: ["09:00", "09:30"], tappable: true }],
    ["an empty entry", "D-1234: Which? Options: a, , b.", { id: "D-1234", question: "Which?", labels: ["a", "", "b"], tappable: false }],
    ["bare and described options mixed", "D-1234: Where? Options: preview: deploy to us-east-1, us-west-2, production: deploy worldwide.", { id: "D-1234", question: "Where?", labels: ["preview", "us-west-2", "production"], tappable: false }],
    ["a trailing separator", "D-1234: Which? Options: yes, no, ", { id: "D-1234", question: "Which?", labels: ["yes", "no,"], tappable: false }],
    ["two equal labels", "D-1234: Which? Options: a: one, a: two.", { id: "D-1234", question: "Which?", labels: ["a", "a"], tappable: false }],
    ["a label with a space", "D-1234: Which? Options: ship it, wait.", { id: "D-1234", question: "Which?", labels: ["ship it", "wait"], tappable: false }],
    ["a label with a slash", "D-1234: Which? Options: yes/no, later.", { id: "D-1234", question: "Which?", labels: ["yes/no", "later"], tappable: false }],
    ["an empty label", "D-1234: Which? Options: : nothing, b: else.", { id: "D-1234", question: "Which?", labels: ["", "b"], tappable: false }],
    ["a full-width space in a label", "D-1234: どれ？ Options: 案　一, 案二.", { id: "D-1234", question: "どれ？", labels: ["案　一", "案二"], tappable: false }],
    ["the skill's template", "<id>: <question> Options: <option>, <option>.", null],
    ["no id", "画面の下書きを承認しますか？ Options: approve, revise.", null],
    ["a short id", "D-9c2: Ship it? Options: yes, no.", null],
    ["a non-hex id", "D-xyzw: Ship it? Options: yes, no.", null],
    ["no Options", "D-9c2e: 画面の下書きを承認しますか？", null],
    ["options over two lines", "D-9c2e: Ship it? Options: yes,\nno.", null],
    ["a completed report", "画面を作りました。", null],
  ])("%s", (_, summary, want) => {
    expect(shape(summary)).toEqual(want);
  });

  test("the R3 fixture is the frame's text", () => {
    const pen = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../../docs/design/chaldea.pen"), "utf8");
    const frame = (JSON.parse(pen) as { children: { name: string }[] }).children.find((c) => c.name.startsWith("R3"));
    const texts: string[] = [];
    const walk = (n: unknown) => {
      if (n === null || typeof n !== "object") return;
      const o = n as Record<string, unknown>;
      if (o.type === "text" && typeof o.content === "string") texts.push(...o.content.split("\n"));
      for (const v of Object.values(o)) walk(v);
    };
    walk(frame);
    const d = parseDecision(R3)!;
    expect(texts).toEqual(
      expect.arrayContaining([d.id, d.question, ...d.options.map((o) => o.text), ...d.options.map((o) => o.label), `${d.id}: approve`]),
    );
  });
});

function mount(sim: Sim) {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of listeners) l();
  };
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  const runner = {
    subscribe,
    getState: () => sim.state,
    dispatch: (a: Parameters<Sim["dispatch"]>[0]) => {
      sim.dispatch(a);
      notify();
    },
    token: async () => "tok",
    retryStorage: async () => {},
  } as unknown as Runner;
  const h = harness(sim);
  const inner = h.runner as unknown as Record<string, (...a: unknown[]) => unknown>;
  const commands = {
    ...h.runner,
    subscribe,
    dispatch: (...a: unknown[]) => {
      inner.dispatch!(...a);
      notify();
    },
    gesture: (...a: unknown[]) => {
      inner.gesture!(...a);
      notify();
    },
  } as unknown as CommandRunner;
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

function blocked(summary = R3): Sim {
  const sim = running();
  sim.server.userMessage(T, "画面全体を下書きしてください。");
  sim.server.taskSet(T, "blocked", summary);
  sim.server.status(T, "turn", "idle");
  sim.quiesce();
  return sim;
}

const box = () => screen.getByLabelText("Message") as HTMLTextAreaElement;
const log = () => document.querySelector<HTMLElement>("[data-window-hi]")!;
const card = () => document.querySelector<HTMLElement>("[data-decision]");
const option = (label: string) => within(card()!).getByRole("button", { name: label }) as HTMLButtonElement;

describe("decision.card", () => {
  test("a tap fills the draft with `<id>: <label>`, sends nothing, and the normal Send sends it once", () => {
    const sim = blocked();
    const { h } = mount(sim);
    expect(card()?.dataset.decision).toBe("D-9c2e");
    expect(within(card()!).getByText("画面の下書きを承認しますか？")).toBeTruthy();
    expect(within(card()!).getByText("approve: この下書きに合わせて画面を作る")).toBeTruthy();
    expect(within(card()!).getByText("revise: 直す点を返信に書く")).toBeTruthy();
    expect(within(card()!).getAllByRole("button").map((b) => b.textContent)).toEqual(["approve", "revise"]);
    act(() => fireEvent.click(option("approve")));
    expect(box().value).toBe("D-9c2e: approve");
    expect(option("approve").getAttribute("aria-pressed")).toBe("true");
    act(() => fireEvent.click(option("revise")));
    expect(box().value).toBe("D-9c2e: revise");
    expect(h.posts).toEqual([]);
    act(() => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(h.posts).toHaveLength(1);
    expect(h.args(0)).toEqual({ thread_id: T, text: "D-9c2e: revise", origin: "pwa" });
  });

  test("a hand-edited draft is kept and disables the options with a note, until it is cleared", () => {
    const sim = blocked();
    const { h } = mount(sim);
    act(() => fireEvent.click(option("approve")));
    act(() => fireEvent.change(box(), { target: { value: "D-9c2e: approve、色だけ変えて" } }));
    expect(option("approve").disabled).toBe(true);
    expect(option("revise").disabled).toBe(true);
    expect(card()!.querySelector("[data-decision-note]")?.textContent).toBe("The message has your own text; clear it to fill an option.");
    act(() => fireEvent.click(option("revise")));
    expect(box().value).toBe("D-9c2e: approve、色だけ変えて");
    act(() => fireEvent.change(box(), { target: { value: "" } }));
    expect(option("revise").disabled).toBe(false);
    act(() => fireEvent.click(option("revise")));
    expect(box().value).toBe("D-9c2e: revise");
    expect(h.posts).toEqual([]);
  });

  test("a draft typed before the card shows is kept", () => {
    const sim = running();
    sim.server.userMessage(T, "画面全体を下書きしてください。");
    sim.quiesce();
    const { settle } = mount(sim);
    act(() => fireEvent.change(box(), { target: { value: "先に書いた返事" } }));
    expect(card()).toBeNull();
    sim.server.taskSet(T, "blocked", R3);
    sim.server.status(T, "turn", "idle");
    settle();
    act(() => fireEvent.click(option("approve")));
    expect(box().value).toBe("先に書いた返事");
    expect(option("approve").disabled).toBe(true);
  });

  test("no fill is written while the message is composing; the options work again after compositionend", () => {
    const sim = blocked();
    const { h } = mount(sim);
    act(() => fireEvent.compositionStart(box()));
    expect(option("approve").disabled).toBe(true);
    expect(card()!.querySelector("[data-decision-note]")?.textContent).toBe("Finish composing in the message to fill an option.");
    act(() => fireEvent.click(option("approve")));
    expect(box().value).toBe("");
    expect(h.state().drafts[T]?.text ?? "").toBe("");
    act(() => fireEvent.compositionEnd(box()));
    expect(option("approve").disabled).toBe(false);
    act(() => fireEvent.click(option("approve")));
    expect(box().value).toBe("D-9c2e: approve");
    expect(h.posts).toEqual([]);
  });

  test("options with colons fill their whole text", () => {
    const sim = blocked("D-cafe: What time should I schedule the deploy? Options: 09:00, 09:30.");
    mount(sim);
    expect(within(card()!).getAllByRole("button").map((b) => b.textContent)).toEqual(["09:00", "09:30"]);
    act(() => fireEvent.click(option("09:30")));
    expect(box().value).toBe("D-cafe: 09:30");
    expect(option("09:00").getAttribute("aria-pressed")).toBe("false");
  });

  test("a closed thread shows its blocked report as a plain line", () => {
    const sim = blocked();
    sim.server.close(T);
    sim.quiesce();
    mount(sim);
    expect(card()).toBeNull();
    expect(within(log()).getByText(R3)).toBeTruthy();
  });

  test("a later report that is not blocked is no card while its page arrives before the task state", () => {
    const sim = seeded({ ...TEST_CONFIG, forwardLimit: 1 });
    sim.server.status(T, "process", "running");
    sim.dispatch({ type: "select", thread: T });
    sim.quiesce();
    sim.server.userMessage(T, "go");
    sim.server.taskSet(T, "blocked", R3);
    sim.server.status(T, "turn", "idle");
    sim.quiesce();
    const later = "D-1122: Ship this build? Options: ship, wait.";
    sim.server.taskSet(T, "completed", later);
    const fwd = sim.readOf(threadStream(T));
    sim.serve(fwd);
    sim.deliverId(fwd);
    const copy = threadCopy(sim.state, T)!;
    expect(copy.task).toBe("blocked");
    expect(copy.brief.summary).toBe(later);
    expect(sim.state.window?.events.at(-1)?.kind).toBe("task_set");
    mount(sim);
    expect(card()).toBeNull();
    expect(within(log()).getByText(later)).toBeTruthy();
  });

  test("a report that is no longer pending stays a plain line", () => {
    const sim = blocked();
    sim.server.userMessage(T, "D-9c2e: approve");
    sim.quiesce();
    mount(sim);
    expect(card()).toBeNull();
    expect(within(log()).getByText(R3)).toBeTruthy();
  });

  test("a pending report whose labels cannot be buttons is shown as text", () => {
    const summary = "D-1234: Which? Options: ship it, wait.";
    const sim = blocked(summary);
    mount(sim);
    expect(card()).toBeNull();
    expect(within(log()).getByText(summary)).toBeTruthy();
  });

  test("a pending report outside the loaded events has no card until Load older brings it", () => {
    const sim = blocked();
    for (let k = 0; k < 6; k++) sim.server.message(T, 3, `m${k}`);
    sim.quiesce();
    expect(sim.state.window?.events.some((e) => e.kind === "task_set")).toBe(false);
    expect(threadCopy(sim.state, T)?.brief.taskSeq).toBeGreaterThan(0);
    const { settle } = mount(sim);
    expect(card()).toBeNull();
    act(() => fireEvent.click(screen.getByRole("button", { name: "Load older" })));
    settle();
    expect(card()?.dataset.decision).toBe("D-9c2e");
  });
});
