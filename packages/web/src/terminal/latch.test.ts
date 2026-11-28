// `latch.states` (docs/design/t2-terminal.md §2.3, §6.0 "Write latch", T2-10): every
// transition of the write latch, the card request cause included (its producer, the key
// slot, comes with the key bar).

import { describe, expect, test } from "vitest";

import { canContinue, heldText, Latches, type Pending } from "./latch";

const T = "t1";
const L = "l1";
const paste = (id: string): Pending => ({ cause: "paste", id });
const card = (id: string): Pending => ({ cause: "card", id });
const raw = { kind: "raw" } as const;
const request = (req: Pending) => ({ kind: "request", req }) as const;

describe("latch.states", () => {
  test("open admits raw writes and stays open; a request makes it busy", () => {
    const l = new Latches();
    expect(l.state(T, L)).toEqual({ kind: "open" });
    expect(l.admit(T, L, raw)).toBe(true);
    expect(l.admit(T, L, raw)).toBe(true);
    expect(l.state(T, L).kind).toBe("open");
    expect(l.admit(T, L, request(paste("p1")))).toBe(true);
    expect(l.state(T, L)).toEqual({ kind: "busy", req: paste("p1") });
  });

  test("written and proven zero-byte outcomes return busy to open", () => {
    for (const outcome of ["written", "zero"] as const) {
      for (const req of [paste("p1"), card("c1")]) {
        const l = new Latches();
        l.admit(T, L, request(req));
        l.reply(T, L, req.id, outcome);
        expect(l.state(T, L), `${req.cause} ${outcome}`).toEqual({ kind: "open" });
      }
    }
  });

  test("an uncertain outcome holds the latch with the request's identity and its reply in", () => {
    // A paste `pending` or `incomplete`; a key `pending`, a lost or unreadable reply, a 409
    // `unknown_after_crash` (W2 calls it settled, but delivery is unknown).
    for (const req of [paste("p1"), card("c1")]) {
      const l = new Latches();
      l.admit(T, L, request(req));
      l.reply(T, L, req.id, "uncertain");
      const s = l.state(T, L);
      expect(s).toEqual({ kind: "held", why: "uncertain", req, replied: true, uncertain: true });
      expect(canContinue(s)).toBe(true);
      expect(l.admit(T, L, raw)).toBe(false);
    }
  });

  test("any write refused while busy holds the latch; the tail never goes through", () => {
    const l = new Latches();
    l.admit(T, L, request(paste("p1")));
    expect(l.admit(T, L, raw)).toBe(false);
    expect(l.state(T, L)).toEqual({ kind: "held", why: "refused", req: paste("p1"), replied: false, uncertain: false });
    // Continue waits for the held request's reply.
    expect(canContinue(l.state(T, L))).toBe(false);
    expect(l.continue(T, L)).toBe(false);
    expect(l.admit(T, L, raw)).toBe(false);
    expect(l.admit(T, L, request(card("c1")))).toBe(false);
    // The reply only makes Continue available: it never reopens the latch.
    l.reply(T, L, "p1", "written");
    expect(l.state(T, L)).toEqual({ kind: "held", why: "refused", req: paste("p1"), replied: true, uncertain: false });
    expect(l.admit(T, L, raw)).toBe(false);
    expect(l.continue(T, L)).toBe(true);
    expect(l.state(T, L)).toEqual({ kind: "open" });
    expect(l.admit(T, L, raw)).toBe(true);
  });

  test("a late reply for another request changes nothing, a newer one's included", () => {
    const l = new Latches();
    l.admit(T, L, request(paste("p1")));
    l.reply(T, L, "p1", "written");
    l.admit(T, L, request(paste("p2")));
    l.reply(T, L, "p1", "written");
    expect(l.state(T, L)).toEqual({ kind: "busy", req: paste("p2") });
    l.admit(T, L, raw);
    expect(l.reply(T, L, "p0", "zero")).toBe(false);
    expect(l.state(T, L)).toMatchObject({ kind: "held", req: paste("p2"), replied: false });
    // A second reply for the held request after the first does not change its outcome.
    l.reply(T, L, "p2", "uncertain");
    l.reply(T, L, "p2", "written");
    expect(l.state(T, L)).toMatchObject({ kind: "held", replied: true, uncertain: true });
  });

  test("an attempt ending while busy holds it: a paste's reply is lost, a card request's still comes", () => {
    const l = new Latches();
    l.admit(T, L, request(paste("p1")));
    l.interrupt(T, L);
    expect(l.state(T, L)).toEqual({ kind: "held", why: "interrupted", req: paste("p1"), replied: true, uncertain: true });
    expect(canContinue(l.state(T, L))).toBe(true);

    const c = new Latches();
    c.admit(T, L, request(card("c1")));
    c.interrupt(T, L);
    expect(c.state(T, L)).toEqual({ kind: "held", why: "interrupted", req: card("c1"), replied: false, uncertain: false });
    expect(c.continue(T, L)).toBe(false);
    c.reply(T, L, "c1", "zero");
    expect(c.state(T, L)).toMatchObject({ kind: "held", replied: true, uncertain: false });
    expect(c.continue(T, L)).toBe(true);
    // Socket loss settles a held, unreplied paste the same way, keeping its identity.
    const h = new Latches();
    h.admit(T, L, request(paste("p1")));
    h.admit(T, L, raw);
    h.interrupt(T, L);
    expect(h.state(T, L)).toEqual({ kind: "held", why: "refused", req: paste("p1"), replied: true, uncertain: true });
    expect(canContinue(h.state(T, L))).toBe(true);
    // Interrupting an open or held latch changes nothing.
    c.interrupt(T, L);
    expect(c.state(T, L).kind).toBe("open");
  });

  test("the latch is per thread and launch: a new launch starts open, the old one's is kept", () => {
    const l = new Latches();
    l.admit(T, L, request(paste("p1")));
    l.admit(T, L, raw);
    expect(l.state(T, L).kind).toBe("held");
    expect(l.state("t2", L).kind).toBe("open");
    expect(l.state(T, "l2").kind).toBe("open");
    expect(l.admit("t2", L, raw)).toBe(true);
    expect(l.state(T, L).kind).toBe("held");
  });

  test("Continue is refused from open and busy", () => {
    const l = new Latches();
    expect(l.continue(T, L)).toBe(false);
    l.admit(T, L, request(card("c1")));
    expect(l.continue(T, L)).toBe(false);
    expect(l.state(T, L).kind).toBe("busy");
  });

  test("the held text names the cause and whether the earlier write may still finish", () => {
    const l = new Latches();
    expect(heldText(l.state(T, L))).toBeNull();
    l.admit(T, L, request(paste("p1")));
    l.admit(T, L, raw);
    expect(heldText(l.state(T, L))).toContain("Waiting for its reply");
    l.reply(T, L, "p1", "uncertain");
    expect(heldText(l.state(T, L))).toContain("may still finish");
  });
});
