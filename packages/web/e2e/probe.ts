// What a page's sync traffic showed, seen from the test process: the inputs of the page's
// `current()` (src/sync/state.ts) that the release build keeps out of the DOM, for the
// harness's timeout messages. Passive listeners only. Nothing secret is kept: no URL beyond
// a path without its query, no ticket, token, header, or frame text; a read's body is reduced
// to its mode, heads, and `has_more`.

import type { Page, WebSocket } from "@playwright/test";

/** One stream's reads, as the page made them. */
interface Reads {
  started: number;
  inFlight: number;
  failed: number;
  /** The latest finished read: its status, or the browser's error text. */
  last: string | null;
  /** The latest 200's summary. */
  body: string | null;
}

/** The page's sockets of one kind (`events` is `/api/ws`, `attach` is `/api/attach/`). */
interface Sockets {
  ticketsIssued: number;
  opened: number;
  closed: number;
  frames: number;
  hello: boolean;
  /** The highest announced head per stream (events only). */
  announced: Map<string, number>;
}

/** How long after a ticket the page's socket must appear before the probe logs a loss. */
export const SOCKET_GRACE_MS = 5_000;

export class Probe {
  private readonly t0 = Date.now();
  private readonly reads = new Map<string, Reads>();
  private readonly sockets: Record<"events" | "attach", Sockets> = { events: newSockets(), attach: newSockets() };
  private readonly documents: string[] = [];
  private closed = false;

  constructor(
    page: Page,
    private readonly log: (line: string) => void = (l) => console.log(l),
  ) {
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (r.isNavigationRequest() && r.frame() === page.mainFrame()) this.documents.push(`${this.at()} ${u.pathname}`);
      if (u.pathname !== "/api/events") return;
      const st = this.stream(u.searchParams.get("stream_id") ?? "?");
      st.started += 1;
      st.inFlight += 1;
    });
    page.on("requestfailed", (r) => {
      const u = new URL(r.url());
      if (u.pathname !== "/api/events") return;
      const st = this.stream(u.searchParams.get("stream_id") ?? "?");
      st.inFlight -= 1;
      st.failed += 1;
      st.last = `failed (${r.failure()?.errorText ?? "unknown"})`;
    });
    page.on("requestfinished", (r) => {
      const u = new URL(r.url());
      if (u.pathname === "/api/ws-ticket") {
        void r.response().then((res) => res?.status() === 200 && this.ticketed(r.postData() ?? ""));
        return;
      }
      if (u.pathname !== "/api/events") return;
      const st = this.stream(u.searchParams.get("stream_id") ?? "?");
      void (async () => {
        const res = await r.response().catch(() => null);
        if (res?.status() === 200) st.body = await res.json().then(summary, () => "unreadable");
        st.inFlight -= 1;
        st.last = String(res?.status() ?? "no response");
      })();
    });
    page.on("websocket", (ws) => this.socket(ws));
    page.on("close", () => {
      this.closed = true;
    });
  }

  /** Every stream's reads, the sockets, and the main frame's navigations, one item per line. */
  report(): string {
    const lines = [`probe (${this.at()} since the probe started):`];
    lines.push(`  documents: ${this.documents.join(", ") || "none"}`);
    for (const [kind, s] of Object.entries(this.sockets)) {
      const heads = [...s.announced].map(([k, v]) => `${k}=${v}`).join(" ");
      lines.push(
        `  ${kind} sockets: tickets ${s.ticketsIssued}, opened ${s.opened}, closed ${s.closed}, frames ${s.frames}` +
          (kind === "events" ? `, hello ${s.hello}, announced ${heads || "none"}` : ""),
      );
    }
    if (this.reads.size === 0) lines.push("  reads: none");
    for (const [key, r] of this.reads) {
      lines.push(
        `  reads of ${key}: started ${r.started}, in flight ${r.inFlight}, failed ${r.failed}, last ${r.last ?? "none"}, last ok ${r.body ?? "none"}`,
      );
    }
    return lines.join("\n");
  }

  private at(): string {
    return `${((Date.now() - this.t0) / 1000).toFixed(1)}s`;
  }

  private stream(key: string): Reads {
    let r = this.reads.get(key);
    if (!r) {
      r = { started: 0, inFlight: 0, failed: 0, last: null, body: null };
      this.reads.set(key, r);
    }
    return r;
  }

  /** A ticket was issued: the page's socket of its kind should appear within the grace. */
  private ticketed(body: string): void {
    let purpose = "";
    try {
      purpose = String((JSON.parse(body) as { purpose?: unknown }).purpose ?? "");
    } catch {
      return;
    }
    const kind = purpose === "events" ? "events" : purpose.startsWith("attach:") ? "attach" : null;
    if (kind === null) return;
    const s = this.sockets[kind];
    s.ticketsIssued += 1;
    const n = s.ticketsIssued;
    const at = this.at();
    setTimeout(() => {
      // A page may also drop a ticket on purpose (closed or superseded before connecting).
      if (!this.closed && s.opened < n) {
        this.log(
          `probe: ${kind} ticket #${n} issued at ${at}, but no ${kind} socket opened within ${SOCKET_GRACE_MS} ms (a lost WebSocket passthrough, unless the page dropped the ticket)`,
        );
      }
    }, SOCKET_GRACE_MS).unref();
  }

  private socket(ws: WebSocket): void {
    const path = new URL(ws.url()).pathname;
    const kind = path === "/api/ws" ? "events" : path.startsWith("/api/attach/") ? "attach" : null;
    if (kind === null) return;
    const s = this.sockets[kind];
    s.opened += 1;
    ws.on("close", () => {
      s.closed += 1;
    });
    ws.on("framereceived", (f) => {
      s.frames += 1;
      if (kind !== "events" || typeof f.payload !== "string") return;
      try {
        const msg = JSON.parse(f.payload) as {
          type?: string;
          stream_id?: string;
          head_seq?: number;
          heads?: { stream_id: string; head_seq: number }[];
        };
        if (msg.type === "hello") s.hello = true;
        const entries = msg.type === "heads" ? (msg.heads ?? []) : msg.type === "stream_advanced" ? [msg as { stream_id: string; head_seq: number }] : [];
        for (const e of entries) s.announced.set(e.stream_id, Math.max(e.head_seq, s.announced.get(e.stream_id) ?? 0));
      } catch {
        // Not JSON: counted only.
      }
    });
  }
}

function newSockets(): Sockets {
  return { ticketsIssued: 0, opened: 0, closed: 0, frames: 0, hello: false, announced: new Map() };
}

/** A read's body reduced to its mode and heads (`cursor` is its last event's seq). */
export function summary(body: unknown): string {
  const b = body as {
    mode?: string;
    events?: { seq?: number }[];
    head_seq?: number;
    has_more?: boolean;
    as_of_seq?: number;
  };
  if (b?.mode === "replay") {
    const cursor = b.events?.at(-1)?.seq ?? "none";
    return `replay (events ${b.events?.length ?? 0}, cursor ${cursor}, head_seq ${b.head_seq}, has_more ${b.has_more})`;
  }
  if (b?.mode === "snapshot") return `snapshot (as_of_seq ${b.as_of_seq})`;
  return "unknown shape";
}

const probes = new WeakMap<Page, Probe>();

/** The page's probe, created on first use: create it before the page loads to see its sockets. */
export function probe(page: Page): Probe {
  let p = probes.get(page);
  if (!p) {
    p = new Probe(page);
    probes.set(page, p);
  }
  return p;
}
