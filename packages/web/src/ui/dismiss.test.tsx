// @vitest-environment jsdom
// Mark ready with open permission cards (docs/design/esc-orphan-card.md §2 "PWA, Mark
// ready", EC-19): the dialog lists the pinned launch's open cards and sends them; a change of
// that set or of the launch closes it, as the dialog says, and sends nothing, and a
// Retry needs the same set. `card_open` tells the owner what to do and offers no Retry, and
// the gate-timeout entry hints at one more Mark ready when the turn is `unknown`.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";

import { classify } from "../commands/client";
import { canReady, canRetry, readyCards, slots, targetGate, threadLabel } from "../commands/controls";
import { replyText } from "../commands/messages";
import { AttentionBanner } from "./AttentionBanner";
import { harness, I1, L1, L2, running, T } from "./commandFixture";
import { cardPreview, PREVIEW_CHARS, visible } from "./preview";
import { ThreadActions } from "./ThreadActions";

afterEach(cleanup);

// jsdom has no modal dialogs: open and close by the attribute, as a browser would.
if (typeof HTMLDialogElement.prototype.showModal !== "function") {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
}

const A = "0193eeee-0000-7000-8000-00000000000a";
const B = "0193eeee-0000-7000-8000-00000000000b";

/** The dialog titled `title` (by default Mark ready's), open or not. */
const dialog = (title = "Mark the CLI ready?"): HTMLDialogElement => {
  const d = [...document.querySelectorAll("dialog")].find((x) => x.querySelector("h2")?.textContent === title);
  if (!d) throw new Error(`no dialog "${title}"`);
  return d;
};

describe("ready cards (controls)", () => {
  test("the set is the pinned launch's open cards, sorted, and the gate needs it unchanged", () => {
    const sim = running();
    expect(readyCards(sim.state, T, L1)).toEqual([]);
    expect(canReady(sim.state, T, L1, [])).toBe(true);
    sim.server.approvalRequested(T, B, "Bash");
    sim.server.approvalRequested(T, A, "Edit");
    sim.quiesce();
    expect(readyCards(sim.state, T, L1)).toEqual([A, B]);
    expect(readyCards(sim.state, T, L2)).toEqual([]);
    // A plain ready may no longer go; only the exact set may.
    expect([canReady(sim.state, T, L1, []), canReady(sim.state, T, L1, [A]), canReady(sim.state, T, L1, [A, B])]).toEqual([
      false,
      false,
      true,
    ]);
    expect(canReady(sim.state, T, L2, [A, B])).toBe(false);
    sim.server.approvalResolved(T, B, "ran");
    sim.quiesce();
    expect([canReady(sim.state, T, L1, [A, B]), canReady(sim.state, T, L1, [A])]).toEqual([false, true]);
  });

  test("a Retry's gate reads the frozen set", () => {
    const sim = running();
    sim.server.approvalRequested(T, A, "Bash");
    sim.quiesce();
    const gate = (args: Record<string, unknown>) =>
      targetGate({ name: "ready", thread: T, body: JSON.stringify({ command_id: "c", args }) })(sim.state);
    expect(gate({ thread_id: T, expected_launch_id: L1, dismiss_approval_ids: [A] })).toBe(true);
    expect(gate({ thread_id: T, expected_launch_id: L1 })).toBe(false);
    expect(gate({ thread_id: T, expected_launch_id: L1, dismiss_approval_ids: [A, B] })).toBe(false);
    expect(gate({ thread_id: T, expected_launch_id: L1, dismiss_approval_ids: "x" })).toBe(false);
    sim.server.approvalResolved(T, A, "superseded");
    sim.quiesce();
    expect(gate({ thread_id: T, expected_launch_id: L1, dismiss_approval_ids: [A] })).toBe(false);
    expect(gate({ thread_id: T, expected_launch_id: L1 })).toBe(true);
  });
});

describe("the Mark ready dialog", () => {
  test("it lists the launch's open cards, says confirming closes them, and sends them", () => {
    const sim = running();
    // A tool name with a bidi override is shown escaped.
    sim.server.approvalRequested(T, A, "Bash\u202E");
    sim.quiesce();
    const h = harness(sim);
    render(<ThreadActions state={sim.state} cmds={h.state()} thread={T} ops={h.ops} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark ready" }));
    const d = dialog();
    // Focus starts at the title, above the warning and the list, not at the actions below.
    expect(document.activeElement?.textContent).toBe("Mark the CLI ready?");
    expect(d.textContent).toContain("open and empty");
    expect(d.textContent).toContain("Queued prompts may then be written to it at once.");
    expect(d.textContent).toContain("Confirming closes these permission cards in Chaldea only.");
    expect(d.textContent).toContain("a queued prompt and its Enter can answer it");
    expect(d.textContent).toContain("If this page sees the open cards or the launch change before you confirm, this closes and nothing is sent.");
    const listed = within(d).getByRole("list", { name: "Open cards", hidden: true });
    expect([...listed.querySelectorAll("[data-card]")].map((e) => e.getAttribute("data-card"))).toEqual([A]);
    expect(listed.querySelector("li > span")?.textContent).toBe("Bash\\u202E");
    fireEvent.click(within(d).getByRole("button", { name: "Mark ready", hidden: true }));
    expect(h.posts).toHaveLength(1);
    expect(h.args(0)).toEqual({ thread_id: T, expected_launch_id: L1, dismiss_approval_ids: [A] });
  });

  test("with no open card it is a plain ready, and lists nothing", () => {
    const sim = running();
    const h = harness(sim);
    render(<ThreadActions state={sim.state} cmds={h.state()} thread={T} ops={h.ops} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark ready" }));
    expect(within(dialog()).queryByRole("list", { name: "Open cards", hidden: true })).toBeNull();
    // The terminal may show a dialog with no card here too: the warning stays.
    expect(dialog().textContent).toContain("a queued prompt and its Enter can answer it");
    expect(dialog().textContent).toContain("this closes and nothing is sent");
    expect(dialog().textContent).not.toContain("Chaldea only");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Mark ready", hidden: true }));
    expect(h.args(0)).toEqual({ thread_id: T, expected_launch_id: L1 });
  });

  test("a card opened or closed, or a launch change, closes the dialog and sends nothing", () => {
    for (const change of ["opened", "closed", "launch"] as const) {
      const sim = running();
      sim.server.approvalRequested(T, A, "Bash");
      sim.quiesce();
      const h = harness(sim);
      const { rerender } = render(<ThreadActions state={sim.state} cmds={h.state()} thread={T} ops={h.ops} />);
      fireEvent.click(screen.getByRole("button", { name: "Mark ready" }));
      expect(dialog().open, change).toBe(true);
      if (change === "opened") sim.server.approvalRequested(T, B, "Bash");
      else if (change === "closed") sim.server.approvalResolved(T, A, "ran");
      else {
        sim.server.launchExited(T, "stopped", true);
        sim.server.launchReserved(T, L2);
        sim.server.status(T, "process", "running");
      }
      sim.quiesce();
      act(() => rerender(<ThreadActions state={sim.state} cmds={h.state()} thread={T} ops={h.ops} />));
      expect(dialog().open, change).toBe(false);
      expect(h.posts, change).toHaveLength(0);
      cleanup();
    }
  });

  test("a card arriving closes a plain ready's dialog, but not Stop's", () => {
    for (const kind of ["Mark ready", "Stop"] as const) {
      const sim = running();
      const h = harness(sim);
      const { rerender } = render(<ThreadActions state={sim.state} cmds={h.state()} thread={T} ops={h.ops} />);
      fireEvent.click(screen.getByRole("button", { name: kind }));
      const d = () => dialog(kind === "Stop" ? "Stop this launch?" : undefined);
      expect(d().open, kind).toBe(true);
      sim.server.approvalRequested(T, A, "Bash");
      sim.quiesce();
      act(() => rerender(<ThreadActions state={sim.state} cmds={h.state()} thread={T} ops={h.ops} />));
      expect(d().open, kind).toBe(kind === "Stop");
      expect(h.posts, kind).toHaveLength(0);
      cleanup();
    }
  });

  test("ready itself refuses a set that is no longer the open one", () => {
    const sim = running();
    sim.server.approvalRequested(T, A, "Bash");
    sim.server.approvalRequested(T, B, "Bash");
    sim.quiesce();
    const h = harness(sim);
    // As when a card arrives after the dialog rendered but before the click.
    h.ops.ready(T, L1, [A]);
    h.ops.ready(T, L1, []);
    expect(h.posts).toHaveLength(0);
    expect(h.state().notice?.text).toBe(
      `${threadLabel(sim.state, T)}: Mark ready: not sent — the launch is not available or its open permission cards changed.`,
    );
    h.ops.ready(T, L1, [A, B]);
    expect(h.args(0)).toEqual({ thread_id: T, expected_launch_id: L1, dismiss_approval_ids: [A, B] });
  });

  test("the banner's Mark ready pins the cards too, and hints when the turn is unknown", () => {
    const sim = running();
    sim.server.inputCreated(T, I1, "x");
    sim.server.approvalRequested(T, A, "Bash\u202E");
    sim.server.status(T, "attention", [{ kind: "input_gate_timeout", input_id: I1 }]);
    sim.quiesce();
    const h = harness(sim);
    const { rerender } = render(<AttentionBanner state={sim.state} cmds={h.state()} ops={h.ops} />);
    const entry = () => screen.getByRole("region", { name: "Attention" }).querySelector('[data-cause="input_gate_timeout"]')!;
    expect(entry().querySelector("[data-ready-hint]")).toBeNull();
    expect(screen.getByRole("region", { name: "Attention" }).querySelector(`[data-card="${A}"] [data-tool]`)?.textContent).toBe("Bash\\u202E");
    fireEvent.click(within(entry() as HTMLElement).getByRole("button", { name: "Mark ready" }));
    fireEvent.click(within(dialog()).getByRole("button", { name: "Mark ready", hidden: true }));
    expect(h.args(0)).toEqual({ thread_id: T, expected_launch_id: L1, dismiss_approval_ids: [A] });
    sim.server.status(T, "turn", "unknown");
    sim.quiesce();
    act(() => rerender(<AttentionBanner state={sim.state} cmds={h.state()} ops={h.ops} />));
    expect(entry().querySelector("[data-ready-hint]")?.textContent).toContain("one more Mark ready may be needed");
  });

  test("a set change closes the banner's dialog too, and sends nothing", () => {
    const sim = running();
    sim.server.inputCreated(T, I1, "x");
    sim.server.approvalRequested(T, A, "Bash");
    sim.server.status(T, "attention", [{ kind: "input_gate_timeout", input_id: I1 }]);
    sim.quiesce();
    const h = harness(sim);
    const { rerender } = render(<AttentionBanner state={sim.state} cmds={h.state()} ops={h.ops} />);
    const entry = screen.getByRole("region", { name: "Attention" }).querySelector('[data-cause="input_gate_timeout"]')!;
    fireEvent.click(within(entry as HTMLElement).getByRole("button", { name: "Mark ready" }));
    expect(dialog().open).toBe(true);
    sim.server.approvalRequested(T, B, "Bash");
    sim.quiesce();
    act(() => rerender(<AttentionBanner state={sim.state} cmds={h.state()} ops={h.ops} />));
    expect(dialog().open).toBe(false);
    expect(h.posts).toHaveLength(0);
  });
});

describe("ready Retry and card_open", () => {
  test("a not-done dismissal keeps its Retry only while the open cards are the frozen set", () => {
    const sim = running();
    sim.server.approvalRequested(T, A, "Bash");
    sim.quiesce();
    const h = harness(sim);
    h.ops.ready(T, L1, [A]);
    h.reply();
    const slot = slots.ready(T);
    expect(canRetry(h.state(), sim.state, slot)).toBe(true);
    sim.server.approvalRequested(T, B, "Bash");
    sim.quiesce();
    h.sync();
    expect(canRetry(h.state(), sim.state, slot)).toBe(false);
    h.ops.retry(slot, h.state().slots[slot]!.attempt, "ready");
    expect(h.posts).toHaveLength(1);
  });

  test("card_open settles the command: it offers no Retry", () => {
    const sim = running();
    sim.server.approvalRequested(T, A, "Bash");
    sim.quiesce();
    const h = harness(sim);
    h.ops.ready(T, L1, [A]);
    const r = classify("ready", 409, '{"code":"card_open"}');
    expect(r).toEqual({ kind: "settled", status: 409, code: "card_open" });
    h.reply(r);
    expect(h.state().slots[slots.ready(T)]?.phase).toBe("settled");
    expect(canRetry(h.state(), sim.state, slots.ready(T))).toBe(false);
  });

  test("card_open says what changed and what to do, for a set change or a read that timed out", () => {
    expect(replyText({ kind: "settled", status: 409, code: "card_open" })).toBe(
      "Refused: the open permission cards changed, or could not be read in time; nothing was closed. Check the terminal and the listed cards, then Mark ready again.",
    );
  });
});

describe("card preview", () => {
  test("control and bidi characters are shown as escapes, and the cut never splits a surrogate pair", () => {
    expect(visible("a\u0007b\u009Bc\u061C")).toBe("a\\u0007b\\u009Bc\\u061C");
    expect(cardPreview("rm \u202Etxt.exe\u2066")).toBe("rm \\u202Etxt.exe\\u2066");
    const long = "😀".repeat(PREVIEW_CHARS + 1);
    expect(cardPreview(long)).toBe(`${"😀".repeat(PREVIEW_CHARS)}…`);
    expect(cardPreview("x".repeat(PREVIEW_CHARS))).toBe("x".repeat(PREVIEW_CHARS));
  });
});
