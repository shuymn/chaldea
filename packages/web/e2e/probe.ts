// What a page's sync traffic showed, seen from the test process: the inputs of the page's
// `current()` (src/sync/state.ts) that the release build keeps out of the DOM, for the
// harness's timeout messages. Passive listeners only, and a listener never throws or rejects:
// a probe failure leaves the test's outcome alone.
//
// The report goes to a public CI log, so every field is built from an allowlist: paths and
// stream ids map to fixed shapes, numbers and booleans are checked at runtime, browser errors
// become fixed categories, and the whole report passes through `redact` as a second layer.
// Tickets are compared in memory to match sockets to the tickets they used, never reported.

import type { Page, Request, Response, WebSocket } from "@playwright/test";

import { redact } from "./proc";

/** How long after a ticket the page's native socket attempt must appear before the probe warns. */
export const SOCKET_GRACE_MS = 5_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A path as a fixed shape: the app's own routes, else `<other>`. */
export function pathShape(path: string): string {
  if (["/", "/api/events", "/api/ws", "/api/ws-ticket", "/api/pair"].includes(path)) return path;
  if (/^\/api\/attach\/[^/]+$/.test(path)) return "/api/attach/<thread>";
  if (/^\/assets\/[^/]+$/.test(path)) return "/assets/<file>";
  return "<other>";
}

export function urlShape(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === "about:" && u.pathname === "blank") return "about:blank";
    return `${u.protocol}${pathShape(u.pathname)}`;
  } catch {
    return "<unparsable>";
  }
}

/** A stream id as `host`, `thread:<uuid>`, or `<other>`. */
export function streamShape(id: unknown): string {
  if (id === "host") return id;
  if (typeof id === "string" && id.startsWith("thread:") && UUID.test(id.slice("thread:".length))) return id;
  return "<other>";
}

const num = (x: unknown): string => (Number.isSafeInteger(x) && (x as number) >= 0 ? String(x) : "invalid");
const bool = (x: unknown): string => (typeof x === "boolean" ? String(x) : "invalid");

/** A browser's network error text as a fixed category. */
export function failureCategory(text: string | undefined): string {
  if (text === undefined) return "unknown";
  if (/abort|cancel/i.test(text)) return "aborted";
  if (/timed?\s*out/i.test(text)) return "timeout";
  if (/refused|could not connect/i.test(text)) return "refused";
  if (/reset|closed|lost|network|connection/i.test(text)) return "network";
  return "other";
}

/** A read's body reduced to its mode and validated heads (`cursor` is its last event's seq). */
export function summary(body: unknown): string {
  if (typeof body !== "object" || body === null) return "unknown shape";
  const b = body as Record<string, unknown>;
  if (b.mode === "replay") {
    const events: unknown[] | null = Array.isArray(b.events) ? b.events : null;
    const last = events?.at(-1);
    const seq = typeof last === "object" && last !== null ? (last as { seq?: unknown }).seq : undefined;
    const cursor = events?.length === 0 ? "none" : num(seq);
    const n = events === null ? "invalid" : String(events.length);
    return `replay (events ${n}, cursor ${cursor}, head_seq ${num(b.head_seq)}, has_more ${bool(b.has_more)})`;
  }
  if (b.mode === "snapshot") return `snapshot (as_of_seq ${num(b.as_of_seq)})`;
  return "unknown shape";
}

/** One stream's reads, as the page made them. */
interface Reads {
  started: number;
  inFlight: number;
  failed: number;
  /** The latest finished read: its status, or the failure's category. */
  last: string | null;
  /** The latest 200's summary. */
  body: string | null;
}

type Kind = "events" | "attach";

interface Doc {
  readonly at: string;
  readonly path: string;
  response: string | null;
  end: string | null;
}

/** One 200 ticket of a kind, matched to the native socket attempt that used it. */
interface Ticket {
  readonly n: number;
  readonly at: string;
  /** The ticket value, held only to match a socket URL; never reported. */
  value: string | null;
  socket: boolean;
}

/** The page's sockets of one kind (`events` is `/api/ws`, `attach` is `/api/attach/`). */
interface Sockets {
  /** Ticket responses by status (`failed` for a request that got none). */
  responses: Map<string, number>;
  tickets: Ticket[];
  /** Native socket attempts, by Playwright's `websocket` event (it may precede the upgrade). */
  attempts: number;
  /** Attempts whose ticket matched none issued (yet). */
  unmatched: number;
  closed: number;
  errors: number;
  /** Frames the native socket received (on a routed socket, not necessarily the app). */
  frames: number;
  hello: boolean;
  /** The highest announced head per stream (events only). */
  announced: Map<string, number>;
}

const newSockets = (): Sockets => ({
  responses: new Map(),
  tickets: [],
  attempts: 0,
  unmatched: 0,
  closed: 0,
  errors: 0,
  frames: 0,
  hello: false,
  announced: new Map(),
});

/** Runs `f`, dropping any throw or rejection: a probe never changes a test's outcome. */
function quietly(f: () => unknown): void {
  try {
    const r = f();
    if (r instanceof Promise) r.catch(() => {});
  } catch {
    // Diagnostics only.
  }
}

function bump(m: Map<string, number>, k: string): void {
  m.set(k, (m.get(k) ?? 0) + 1);
}

export class Probe {
  private readonly t0 = Date.now();
  private readonly reads = new Map<string, Reads>();
  private readonly sockets: Record<Kind, Sockets> = { events: newSockets(), attach: newSockets() };
  /** Ticket values of socket attempts not matched yet (an attempt may precede its ticket's body). */
  private readonly early: Record<Kind, Set<string>> = { events: new Set(), attach: new Set() };
  private readonly documents: Doc[] = [];
  private readonly pending = new WeakMap<Request, Doc>();
  private readonly navigations: string[] = [];
  private closed = false;

  constructor(
    page: Page,
    private readonly log: (line: string) => void = (l) => console.log(l),
  ) {
    page.on("request", (r) => quietly(() => this.onRequest(page, r)));
    page.on("requestfailed", (r) => quietly(() => this.onFailed(r)));
    page.on("requestfinished", (r) => quietly(() => this.onFinished(r)));
    page.on("response", (res) =>
      quietly(() => {
        const d = this.pending.get(res.request());
        if (d) d.response = `${num(res.status())} at ${this.at()}`;
      }),
    );
    page.on("websocket", (ws) => quietly(() => this.onSocket(ws)));
    page.on("framenavigated", (f) =>
      quietly(() => {
        if (f === page.mainFrame()) this.navigations.push(`${this.at()} ${urlShape(f.url())}`);
      }),
    );
    page.on("close", () => {
      this.closed = true;
    });
  }

  /** Never throws. WebKit can emit duplicate request events for one navigation, which still loads one document. */
  report(): string {
    try {
      const lines = [`probe (${this.at()} since the probe started):`];
      const docs = this.documents.map((d) => `${d.at} ${d.path} → response ${d.response ?? "none"}; ${d.end ?? "no finish"}`);
      lines.push(`  document request events (WebKit can emit duplicates per navigation): ${docs.join(", ") || "none"}`);
      lines.push(`  main-frame navigations: ${this.navigations.join(", ") || "none"}`);
      for (const [kind, s] of Object.entries(this.sockets)) {
        const responses = [...s.responses].map(([k, v]) => `${k}×${v}`).join(" ") || "none";
        const used = s.tickets.filter((t) => t.socket).length;
        let line =
          `  ${kind} sockets: ticket responses ${responses}, 200 tickets used ${used}/${s.tickets.length}, ` +
          `native attempts ${s.attempts} (unmatched ${s.unmatched}), closed ${s.closed}, socket errors ${s.errors}, frames received ${s.frames}`;
        if (kind === "events") {
          const heads = [...s.announced].map(([k, v]) => `${k}=${v}`).join(" ");
          line += `, hello ${s.hello}, announced ${heads || "none"}`;
        }
        lines.push(line);
      }
      if (this.reads.size === 0) lines.push("  reads: none");
      for (const [key, r] of this.reads) {
        lines.push(
          `  reads of ${key}: started ${r.started}, in flight ${r.inFlight}, failed ${r.failed}, last ${r.last ?? "none"}, last 200 ${r.body ?? "none"}`,
        );
      }
      return redact(lines.join("\n"));
    } catch {
      return "probe: no report (the probe failed)";
    }
  }

  private at(): string {
    return `${((Date.now() - this.t0) / 1000).toFixed(1)}s`;
  }

  private stream(r: Request): Reads {
    const key = streamShape(new URL(r.url()).searchParams.get("stream_id"));
    let st = this.reads.get(key);
    if (!st) {
      st = { started: 0, inFlight: 0, failed: 0, last: null, body: null };
      this.reads.set(key, st);
    }
    return st;
  }

  private onRequest(page: Page, r: Request): void {
    const path = new URL(r.url()).pathname;
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) {
      const d: Doc = { at: this.at(), path: pathShape(path), response: null, end: null };
      this.documents.push(d);
      this.pending.set(r, d);
    }
    if (path !== "/api/events") return;
    const st = this.stream(r);
    st.started += 1;
    st.inFlight += 1;
  }

  private onFailed(r: Request): void {
    const d = this.pending.get(r);
    if (d) d.end = `failed (${failureCategory(r.failure()?.errorText)}) at ${this.at()}`;
    const path = new URL(r.url()).pathname;
    if (path === "/api/ws-ticket") {
      const kind = kindOf(r);
      if (kind) bump(this.sockets[kind].responses, "failed");
      return;
    }
    if (path !== "/api/events") return;
    const st = this.stream(r);
    st.inFlight -= 1;
    st.failed += 1;
    st.last = `failed (${failureCategory(r.failure()?.errorText)})`;
  }

  private onFinished(r: Request): void {
    const path = new URL(r.url()).pathname;
    const res = r.existingResponse();
    const status = res?.status();
    const d = this.pending.get(r);
    if (d) {
      const t = this.at();
      d.end = `finished at ${t}`;
      if (d.response === null && status !== undefined) d.response = `${num(status)} at ${t}`;
    }
    if (path === "/api/ws-ticket") {
      const kind = kindOf(r);
      if (!kind) return;
      bump(this.sockets[kind].responses, status === undefined ? "none" : num(status));
      if (status === 200 && res) this.ticketed(kind, res);
      return;
    }
    if (path !== "/api/events") return;
    // The counters first: the body read below may fail or never finish.
    const st = this.stream(r);
    st.inFlight -= 1;
    st.last = status === undefined ? "no response" : num(status);
    if (status !== 200 || !res) return;
    quietly(() =>
      res.json().then(
        (body: unknown) => {
          st.body = summary(body);
        },
        () => {
          st.body = "unreadable";
        },
      ),
    );
  }

  /** A 200 ticket: its native socket attempt should appear within the grace. */
  private ticketed(kind: Kind, res: Response): void {
    const s = this.sockets[kind];
    const t: Ticket = { n: s.tickets.length + 1, at: this.at(), value: null, socket: false };
    s.tickets.push(t);
    quietly(() =>
      res.json().then(
        (body: unknown) => {
          const v = typeof body === "object" && body !== null ? (body as { ticket?: unknown }).ticket : undefined;
          if (typeof v !== "string") return;
          t.value = v;
          if (this.early[kind].delete(v)) {
            t.socket = true;
            s.unmatched -= 1;
          }
        },
        () => {},
      ),
    );
    setTimeout(() => {
      if (this.closed || t.socket) return;
      const counts = `${kind} so far: native attempts ${s.attempts}, socket errors ${s.errors}, frames received ${s.frames}`;
      // Without the ticket's value (its body unread), no attempt can be ruled in or out.
      const line =
        t.value === null
          ? `probe: ${kind} ticket #${t.n} (200 at ${t.at}) could not be matched to a native socket attempt (its value is unavailable) (${counts})`
          : `probe: ${kind} ticket #${t.n} (200 at ${t.at}) saw no native socket attempt within ${SOCKET_GRACE_MS} ms; ` +
            `possible explanations include the page dropping the ticket and a lost WebSocket passthrough (${counts})`;
      quietly(() => this.log(redact(line)));
    }, SOCKET_GRACE_MS).unref();
  }

  private onSocket(ws: WebSocket): void {
    const u = new URL(ws.url());
    const kind: Kind | null = u.pathname === "/api/ws" ? "events" : u.pathname.startsWith("/api/attach/") ? "attach" : null;
    if (kind === null) return;
    const s = this.sockets[kind];
    s.attempts += 1;
    const value = u.searchParams.get("ticket") ?? "";
    const t = s.tickets.find((x) => x.value === value && !x.socket);
    if (t) t.socket = true;
    else {
      s.unmatched += 1;
      this.early[kind].add(value);
    }
    ws.on("close", () => {
      s.closed += 1;
    });
    ws.on("socketerror", () => {
      s.errors += 1;
    });
    ws.on("framereceived", (f) =>
      quietly(() => {
        s.frames += 1;
        if (kind !== "events" || typeof f.payload !== "string") return;
        const msg: unknown = JSON.parse(f.payload);
        if (typeof msg !== "object" || msg === null) return;
        const m = msg as Record<string, unknown>;
        if (m.type === "hello") s.hello = true;
        const entries: unknown[] = m.type === "heads" ? (Array.isArray(m.heads) ? m.heads : []) : m.type === "stream_advanced" ? [m] : [];
        for (const e of entries) {
          if (typeof e !== "object" || e === null) continue;
          const { stream_id, head_seq } = e as { stream_id?: unknown; head_seq?: unknown };
          if (!Number.isSafeInteger(head_seq) || (head_seq as number) < 0) continue;
          const key = streamShape(stream_id);
          s.announced.set(key, Math.max(head_seq as number, s.announced.get(key) ?? 0));
        }
      }),
    );
  }
}

/** A ticket request's purpose kind, from its own JSON body. */
function kindOf(r: Request): Kind | null {
  let purpose: unknown;
  try {
    const body: unknown = JSON.parse(r.postData() ?? "");
    purpose = typeof body === "object" && body !== null ? (body as { purpose?: unknown }).purpose : undefined;
  } catch {
    return null;
  }
  if (purpose === "events") return "events";
  if (typeof purpose === "string" && purpose.startsWith("attach:")) return "attach";
  return null;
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
