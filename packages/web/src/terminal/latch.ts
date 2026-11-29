// The write latch (docs/design/t2-terminal.md §2.3, §6.0 "Write latch", D3): one per thread
// and launch, a new launch starting `open`. Every terminal write passes it at dispatch:
//
// - `open` admits one write; a request write (a paste awaiting `paste_result`, or a card
//   request in flight) makes it `busy`.
// - `busy` returns to `open` only on `written` or a proven zero-byte outcome. Any other
//   outcome, the attempt ending, and any write refused while `busy` make it `held`.
// - `held` keeps the outstanding request's identity. That request's reply only updates the
//   notice and may make Continue available; no reply ever reopens it, and a reply for any
//   other request changes nothing. Only the owner's Continue (zero bytes) leaves it.
//
// Nothing is queued or replayed. A Retry is a fresh request write: it is admitted only from
// `open`. Attempts end without resetting the latch, so a Redraw on the same launch starts
// `held` if it was.

/** A write that waits for its outcome: `id` is the `paste_id` or the `command_id`. */
export interface Pending {
  readonly cause: "paste" | "card";
  readonly id: string;
}

export type HeldWhy =
  /** A write arrived while a request was outstanding: it and everything after it was refused. */
  | "refused"
  /** The request's outcome is uncertain: it may have written, or may still. */
  | "uncertain"
  /** The attempt ended (Redraw, hide, socket loss) with the request outstanding. */
  | "interrupted";

export type LatchState =
  | { readonly kind: "open" }
  | { readonly kind: "busy"; readonly req: Pending }
  | {
      readonly kind: "held";
      readonly why: HeldWhy;
      /** The request outstanding when the latch held. */
      readonly req: Pending;
      /** Its reply arrived (a paste's socket ending counts: its reply can no longer come). */
      readonly replied: boolean;
      /** The reply left the outcome unknown: the earlier write may still finish. */
      readonly uncertain: boolean;
    };

/** How a request ended: `zero` only when its outcome proves no byte was written. */
export type Outcome = "written" | "zero" | "uncertain";

export type Write = { readonly kind: "raw" } | { readonly kind: "request"; readonly req: Pending };

const OPEN: LatchState = { kind: "open" };

export class Latches {
  private readonly byThread = new Map<string, { readonly launch: string; state: LatchState }>();

  /** The latch of `thread`'s `launch`; a launch not seen before starts `open`. */
  state(thread: string, launch: string): LatchState {
    const cur = this.byThread.get(thread);
    return cur?.launch === launch ? cur.state : OPEN;
  }

  /** The latch `thread` last used, with its launch (null before any). */
  current(thread: string): { readonly launch: string; readonly state: LatchState } | null {
    return this.byThread.get(thread) ?? null;
  }

  private set(thread: string, launch: string, state: LatchState): void {
    this.byThread.set(thread, { launch, state });
  }

  /** Admission at dispatch: true sends the write now; false sends nothing. */
  admit(thread: string, launch: string, w: Write): boolean {
    const s = this.state(thread, launch);
    switch (s.kind) {
      case "open":
        if (w.kind === "request") this.set(thread, launch, { kind: "busy", req: w.req });
        return true;
      case "busy":
        // A gesture's tail never goes through.
        this.set(thread, launch, { kind: "held", why: "refused", req: s.req, replied: false, uncertain: false });
        return false;
      case "held":
        return false;
    }
  }

  /**
   * The reply of request `id`; true when it was the outstanding request's awaited reply (only
   * then may the view show its outcome).
   */
  reply(thread: string, launch: string, id: string, outcome: Outcome): boolean {
    const s = this.state(thread, launch);
    if (s.kind === "busy" && s.req.id === id) {
      this.set(
        thread,
        launch,
        outcome === "uncertain" ? { kind: "held", why: "uncertain", req: s.req, replied: true, uncertain: true } : OPEN,
      );
      return true;
    }
    if (s.kind === "held" && s.req.id === id && !s.replied) {
      this.set(thread, launch, { ...s, replied: true, uncertain: outcome === "uncertain" });
      return true;
    }
    return false;
  }

  /**
   * The attempt ended (socket end, Redraw, hide, Forget) with `launch`'s request outstanding.
   *
   * The socket-loss rule (docs/design/t2-terminal.md §6.0 "Write latch"): a paste's reply is
   * socket-local and can no longer arrive, so the socket's end settles the matching paste as
   * `uncertain`, from `busy` and from an unreplied `held` alike, keeping its identity; the
   * latch is (or stays) `held`, and Continue becomes available. A card request's reply still
   * comes over HTTP: it stays unreplied.
   */
  interrupt(thread: string, launch: string): void {
    const s = this.state(thread, launch);
    if (s.kind === "busy") {
      const lost = s.req.cause === "paste";
      this.set(thread, launch, { kind: "held", why: "interrupted", req: s.req, replied: lost, uncertain: lost });
    } else if (s.kind === "held" && !s.replied && s.req.cause === "paste") {
      this.set(thread, launch, { ...s, replied: true, uncertain: true });
    }
  }

  /**
   * The owner's Continue: back to `open`, writing nothing. Only from `held` whose request has
   * its reply; the caller also requires a live screen of `launch`.
   */
  continue(thread: string, launch: string): boolean {
    if (!canContinue(this.state(thread, launch))) return false;
    this.set(thread, launch, OPEN);
    return true;
  }
}

export function canContinue(s: LatchState): boolean {
  return s.kind === "held" && s.replied;
}

/** Why the latch is held, for the view. */
export function heldText(s: LatchState): string | null {
  if (s.kind !== "held") return null;
  const tail = !s.replied
    ? " Waiting for its reply."
    : s.uncertain
      ? " The earlier write may still finish."
      : "";
  switch (s.why) {
    case "refused":
      return `Input was refused while an earlier write was in flight; nothing after it was sent.${tail}`;
    case "uncertain":
      return `The earlier write's outcome is unknown.${tail}`;
    case "interrupted":
      return `The connection ended with a write in flight.${tail}`;
  }
}
