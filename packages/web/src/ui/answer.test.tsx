// @vitest-environment jsdom
// The live strip's cards and "Answer" (docs/design/t2-terminal.md §2.6, §6.0 "Loading",
// "Card mode"; T2-13 `card_banner`'s unit half): each open card shows its tool and a
// `tool_input` preview from the thread's own copy; "Answer" opens the view through the
// disclosure's own gesture, with the credential generation its click saw, and hands the card
// to the view.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import { initialCmdState } from "../commands/reducer";
import { threadId } from "../sync/model/server";
import { seeded } from "../sync/ops";
import { threadCopy } from "../sync/state";
import type { CredentialView, DisclosureIntent } from "../terminal/attach";
import type { AnswerRequest, CardPort } from "../terminal/keys";
import { threadEntries } from "./attention";
import { LiveStrip } from "./LiveStrip";
import type { Ops } from "./ops";
import { type AnswerTarget, TerminalDisclosure } from "./TerminalDisclosure";

/** What the lazy view was given, per render. */
const seen: { shown: boolean; generation: string | null | undefined; answer: AnswerRequest | null }[] = [];

vi.mock("../terminal/TerminalView", () => ({
  default: (p: { intent: DisclosureIntent; answer: AnswerRequest | null }) => {
    seen.push({ shown: p.intent.shown(), generation: p.intent.generation(), answer: p.answer });
    return <p>view</p>;
  },
}));

afterEach(() => {
  cleanup();
  seen.length = 0;
});

const T2 = threadId(2);
const L1 = "0193cccc-0000-7000-8000-000000000001";
const A1 = "0193eeee-0000-7000-8000-000000000001";

describe("card_banner (unit)", () => {
  test("an open card is the strip's first entry with its tool, Answer, and input preview; resolving removes it", () => {
    const sim = seeded();
    sim.server.status(T2, "process", "running");
    sim.server.launchReserved(T2, L1);
    sim.dispatch({ type: "select", thread: T2 });
    sim.server.status(T2, "attention", [{ kind: "startup_stall" }]);
    sim.server.approvalRequested(T2, A1, "Bash");
    sim.quiesce();
    expect(threadEntries(threadCopy(sim.state, T2)).map((e) => e.kind)).toEqual(["card", "startup_stall"]);
    const answers: string[] = [];
    const strip = (onAnswer: (a: string) => void) => (
      <LiveStrip state={sim.state} cmds={initialCmdState()} thread={T2} ops={{} as Ops} onAnswer={onAnswer} onTerminal={() => {}} />
    );
    const view = render(strip((a) => answers.push(a)));
    const region = screen.getByRole("region", { name: "Attention" });
    const entry = region.querySelector(`[data-card="${A1}"]`);
    expect(region.querySelector("li")).toBe(entry);
    expect(entry?.querySelector("[data-tool]")?.textContent).toBe("Bash");
    expect(entry?.querySelector("[data-tool-input]")?.textContent).toBe('{"command":"run Bash"}');
    const button = entry?.querySelector("button");
    expect(button?.compareDocumentPosition(entry!.querySelector("[data-tool-input]")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(screen.getByRole("button", { name: "Answer" }));
    expect(answers).toEqual([A1]);
    sim.server.approvalResolved(T2, A1, "ran");
    sim.server.status(T2, "attention", []);
    sim.quiesce();
    view.rerender(strip(() => {}));
    expect(screen.queryByRole("region", { name: "Attention" })).toBeNull();
  });
});

describe("Answer in terminal (disclosure)", () => {
  const credential = (gen: string): CredentialView => ({
    generation: () => gen,
    token: () => "tok",
    subscribe: () => () => {},
    unauthorized: () => {},
  });
  const cards = {} as CardPort;

  test("opens the view through the button's intent, with the generation the click saw, and hands the card over once", async () => {
    const answered: number[] = [];
    const props = { thread: T2, codex: false, credential: credential("g1"), cards, onAnswered: (n: number) => answered.push(n) };
    const view = render(<TerminalDisclosure {...props} answer={null} />);
    expect(screen.getByRole("button", { name: "Open terminal" }).getAttribute("aria-expanded")).toBe("false");
    const answer: AnswerTarget = { thread: T2, approvalId: A1, generation: "g1", seq: 1, from: null };
    await act(async () => {
      view.rerender(<TerminalDisclosure {...props} answer={answer} />);
      await Promise.resolve();
    });
    await screen.findByText("view");
    expect(screen.getByRole("button", { name: "Close terminal" }).getAttribute("aria-expanded")).toBe("true");
    expect(seen.at(-1)).toEqual({ shown: true, generation: "g1", answer: { approvalId: A1, from: null } });
    expect(answered).toEqual([1]);
    // Already open: a second answer binds the card without closing or reopening the view.
    await act(async () => {
      view.rerender(<TerminalDisclosure {...props} answer={{ ...answer, approvalId: "a2", seq: 2, from: null }} />);
      await Promise.resolve();
    });
    expect(seen.at(-1)).toEqual({ shown: true, generation: "g1", answer: { approvalId: "a2", from: null } });
  });

  test("closing the disclosure drops its answer: a later ordinary open hands the view no card", async () => {
    const props = { thread: T2, codex: false, credential: credential("g1"), cards, onAnswered: () => {} };
    const view = render(<TerminalDisclosure {...props} answer={null} />);
    await act(async () => {
      view.rerender(<TerminalDisclosure {...props} answer={{ thread: T2, approvalId: A1, generation: "g1", seq: 1, from: null }} />);
      await Promise.resolve();
    });
    await screen.findByText("view");
    expect(seen.at(-1)?.answer).toMatchObject({ approvalId: A1 });
    fireEvent.click(screen.getByRole("button", { name: "Close terminal" }));
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(seen.at(-1)).toMatchObject({ shown: true, answer: null });
  });

  test("a click from before a re-pairing is consumed and opens nothing", async () => {
    const answered: number[] = [];
    const props = { thread: T2, codex: false, credential: credential("g-now"), cards, onAnswered: (n: number) => answered.push(n) };
    const view = render(<TerminalDisclosure {...props} answer={null} />);
    await act(async () => {
      view.rerender(<TerminalDisclosure {...props} answer={{ thread: T2, approvalId: A1, generation: "g-click", seq: 1, from: null }} />);
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Open terminal" }).getAttribute("aria-expanded")).toBe("false");
    expect(seen).toEqual([]);
    expect(answered).toEqual([1]);
  });

  test("an answer for another thread does nothing here", () => {
    const props = { thread: T2, codex: false, credential: credential("g"), cards, onAnswered: () => {} };
    render(<TerminalDisclosure {...props} answer={{ thread: "other", approvalId: A1, generation: "g", seq: 1, from: null }} />);
    expect(screen.getByRole("button", { name: "Open terminal" }).getAttribute("aria-expanded")).toBe("false");
    expect(seen).toEqual([]);
  });
});

describe("strip notes", () => {
  const I1 = "0193dddd-0000-7000-8000-000000000001";
  const I2 = "0193dddd-0000-7000-8000-000000000002";
  const A2 = "0193eeee-0000-7000-8000-000000000002";

  function timedOut() {
    const sim = seeded();
    sim.server.status(T2, "process", "running");
    sim.server.launchReserved(T2, L1);
    sim.dispatch({ type: "select", thread: T2 });
    sim.server.inputCreated(T2, I1, "first prompt");
    sim.server.inputCreated(T2, I2, "second prompt");
    sim.server.status(T2, "attention", [
      { kind: "input_gate_timeout", input_id: I1 },
      { kind: "input_gate_timeout", input_id: I2 },
    ]);
    return sim;
  }
  const strip = (sim: ReturnType<typeof seeded>) => (
    <LiveStrip state={sim.state} cmds={initialCmdState()} thread={T2} ops={{} as Ops} onAnswer={() => {}} onTerminal={() => {}} />
  );

  test("two timeouts of one kind are two notes, each naming its prompt, with no duplicate key", () => {
    const sim = timedOut();
    sim.quiesce();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(strip(sim));
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    const notes = [...document.querySelectorAll('[data-cause="input_gate_timeout"]')];
    expect(notes.map((n) => [n.getAttribute("data-input"), n.querySelector("[data-input-preview]")?.textContent])).toEqual([
      [I1, "first prompt"],
      [I2, "second prompt"],
    ]);
  });

  test("one card and two timeouts, then both clear while a second card opens: two cards and no note", () => {
    const sim = timedOut();
    sim.server.approvalRequested(T2, A1, "Bash");
    sim.quiesce();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const view = render(strip(sim));
      expect(document.querySelectorAll('[data-cause="input_gate_timeout"]')).toHaveLength(2);
      sim.server.status(T2, "attention", []);
      sim.server.approvalRequested(T2, A2, "Bash");
      sim.quiesce();
      view.rerender(strip(sim));
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    const region = screen.getByRole("region", { name: "Attention" });
    expect([...region.querySelectorAll("li")].map((li) => li.getAttribute("data-card"))).toEqual([A1, A2]);
  });
});

describe("strip scroll", () => {
  test("the first open permission brings the strip to its top without moving focus; a second leaves it", () => {
    const sim = seeded();
    sim.server.status(T2, "process", "running");
    sim.server.launchReserved(T2, L1);
    sim.dispatch({ type: "select", thread: T2 });
    sim.server.inputCreated(T2, "0193dddd-0000-7000-8000-000000000001", "a queued prompt");
    sim.quiesce();
    const strip = () => (
      <LiveStrip state={sim.state} cmds={initialCmdState()} thread={T2} ops={{} as Ops} onAnswer={() => {}} onTerminal={() => {}} />
    );
    const view = render(strip());
    const el = document.querySelector<HTMLElement>("[data-live-strip]")!;
    const cancel = screen.getByRole("button", { name: "Cancel" });
    cancel.focus();
    el.scrollTop = 80;
    sim.server.approvalRequested(T2, A1, "Bash");
    sim.quiesce();
    view.rerender(strip());
    expect(el.scrollTop).toBe(0);
    expect(document.activeElement).toBe(cancel);
    el.scrollTop = 80;
    sim.server.approvalRequested(T2, "0193eeee-0000-7000-8000-000000000002", "Bash");
    sim.quiesce();
    view.rerender(strip());
    expect(el.scrollTop).toBe(80);
  });
});
