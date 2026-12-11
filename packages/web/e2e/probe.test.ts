import { EventEmitter } from "node:events";

import type { Page } from "@playwright/test";
import { afterEach, describe, expect, test, vi } from "vitest";

import { Probe, SOCKET_GRACE_MS, urlShape } from "./probe";

const ORIGIN = "http://127.0.0.1:1";
const THREAD = "thread:0b9d3c1e-6f4a-4c2b-9a7e-1d2c3b4a5f60";
const SECRET = "chdt_SECRETSECRET";

class FakePage extends EventEmitter {
  readonly frame = {
    href: "about:blank",
    url() {
      return this.href;
    },
  };
  mainFrame() {
    return this.frame;
  }
}

function request(page: FakePage, path: string, opts: { body?: string; json?: () => Promise<unknown>; status?: number; nav?: boolean; error?: string } = {}) {
  return {
    url: () => `${ORIGIN}${path}`,
    isNavigationRequest: () => opts.nav ?? false,
    frame: () => page.frame,
    postData: () => opts.body ?? null,
    failure: () => (opts.error === undefined ? null : { errorText: opts.error }),
    existingResponse: () => ({ status: () => opts.status ?? 200, json: opts.json ?? (() => Promise.resolve({})) }),
  };
}

function socket(path: string) {
  const ws = new EventEmitter() as EventEmitter & { url: () => string };
  ws.url = () => `ws://127.0.0.1:1${path}`;
  return ws;
}

const settle = () => new Promise((ok) => setTimeout(ok, 0));

function probed() {
  const page = new FakePage();
  const lines: string[] = [];
  const p = new Probe(page as unknown as Page, (l) => lines.push(l));
  return { page, lines, p };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("probe", () => {
  test("a malformed body and a teardown-time rejection leave a passing test passing", async () => {
    const { page, p } = probed();
    const read = (json: () => Promise<unknown>) => {
      const r = request(page, `/api/events?stream_id=${THREAD}`, { json });
      page.emit("request", r);
      page.emit("requestfinished", r);
    };
    // Valid JSON of the wrong shape, then a body that cannot be read.
    read(() => Promise.resolve({ mode: "replay", events: "x", head_seq: SECRET, has_more: 1 }));
    await settle();
    expect(p.report()).toContain("last 200 replay (events invalid, cursor invalid, head_seq invalid, has_more invalid)");
    read(() => Promise.reject(new Error("Target page, context or browser has been closed")));
    // A ticket whose body read rejects at teardown, a response lookup that throws, and a frame
    // that is not JSON.
    const ticket = request(page, "/api/ws-ticket", { body: '{"purpose":"events"}', json: () => Promise.reject(new Error("closed")) });
    page.emit("requestfinished", ticket);
    page.emit("requestfinished", { ...ticket, existingResponse: () => { throw new Error("gone"); } });
    const ws = socket("/api/ws?ticket=t");
    page.emit("websocket", ws);
    ws.emit("framereceived", { payload: "{not json" });
    ws.emit("framereceived", { payload: '{"type":"heads","heads":[null,{"stream_id":"host","head_seq":"7"}]}' });
    page.emit("close");
    await settle();
    const report = p.report();
    expect(report).toContain("last 200 unreadable");
    expect(report).toContain("frames received 2, hello false, announced none");
  });

  test("the report keeps only allowlisted shapes", async () => {
    const { page, p } = probed();
    page.emit("request", request(page, `/pair/${SECRET}`, { nav: true }));
    const r = request(page, `/api/events?stream_id=${SECRET}`, { error: `net::ERR_CONNECTION_RESET ${SECRET}` });
    page.emit("request", r);
    page.emit("requestfailed", r);
    const ws = socket(`/api/ws?ticket=${SECRET}`);
    page.emit("websocket", ws);
    ws.emit("framereceived", { payload: JSON.stringify({ type: "stream_advanced", stream_id: SECRET, head_seq: 3 }) });
    await settle();
    const report = p.report();
    expect(report).not.toContain("SECRET");
    expect(report).toContain("<other>");
    expect(report).toContain("last failed (network)");
    expect(report).toContain("announced <other>=3");
  });

  test("each document request shows its response apart from how it ended, and navigations only a URL shape", () => {
    const { page, p } = probed();
    const doc = (opts: { status?: number; error?: string } = {}) => request(page, "/", { nav: true, ...opts });
    const respond = (r: ReturnType<typeof doc>, status: number) => page.emit("response", { status: () => status, request: () => r });
    const ok = doc();
    const finishedOnly = doc({ status: 200 });
    const headersOnly = doc();
    const failedAfterHeaders = doc({ error: "cancelled" });
    const lost = doc({ error: "The network connection was lost." });
    const refused = doc({ error: "Could not connect to the server." });
    const noResponse = { ...doc(), existingResponse: () => null };
    const held = doc();
    for (const r of [ok, finishedOnly, headersOnly, failedAfterHeaders, lost, refused, noResponse, held]) page.emit("request", r);
    respond(ok, 200);
    page.emit("requestfinished", ok);
    page.emit("requestfinished", finishedOnly);
    respond(headersOnly, 200);
    respond(failedAfterHeaders, 204);
    page.emit("requestfailed", failedAfterHeaders);
    page.emit("requestfailed", lost);
    page.emit("requestfailed", refused);
    page.emit("requestfinished", noResponse);
    page.frame.href = `${ORIGIN}/?code=${SECRET}#pair=${SECRET}`;
    page.emit("framenavigated", page.frame);
    page.emit("framenavigated", { url: () => `${ORIGIN}/sub` });
    const report = p.report();
    expect(report).not.toContain("SECRET");
    const docs = /document request events [^:]*: (.*)$/m.exec(report)?.[1]?.split(", ").map((d) => d.replace(/[0-9.]+s/g, "T"));
    expect(docs).toEqual([
      "T / → response 200 at T; finished at T",
      "T / → response 200 at T; finished at T",
      "T / → response 200 at T; no finish",
      "T / → response 204 at T; failed (aborted) at T",
      "T / → response none; failed (network) at T",
      "T / → response none; failed (refused) at T",
      "T / → response none; finished at T",
      "T / → response none; no finish",
    ]);
    expect(report).toMatch(/main-frame navigations: [0-9.]+s http:\/$/m);
  });

  test("a URL shape keeps the scheme and an allowlisted path only", () => {
    expect(urlShape("about:blank")).toBe("about:blank");
    expect(urlShape(`${ORIGIN}/#pair=${SECRET}`)).toBe("http:/");
    expect(urlShape(`${ORIGIN}/pair/${SECRET}?t=${SECRET}`)).toBe("http:<other>");
    expect(urlShape("chrome-error://chromewebdata/")).toBe("chrome-error:/");
    expect(urlShape("not a url")).toBe("<unparsable>");
  });

  test("a socket warning names only the ticket no native socket used", async () => {
    vi.useFakeTimers();
    const { page, lines } = probed();
    const ticket = (value: string) =>
      page.emit("requestfinished", request(page, "/api/ws-ticket", { body: '{"purpose":"events"}', json: () => Promise.resolve({ ticket: value }) }));
    // Ticket 1 is dropped; ticket 2's socket uses it, its attempt seen before its body.
    ticket("one");
    page.emit("websocket", socket("/api/ws?ticket=two"));
    ticket("two");
    await vi.advanceTimersByTimeAsync(SOCKET_GRACE_MS + 1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^probe: events ticket #1 \(200 at [0-9.]+s\) saw no native socket attempt/);
    expect(lines[0]).toContain("possible explanations include");
  });

  test("a ticket whose value is unavailable is reported as unmatched, not as unused", async () => {
    vi.useFakeTimers();
    const { page, lines } = probed();
    page.emit("requestfinished", request(page, "/api/ws-ticket", { body: '{"purpose":"events"}', json: () => Promise.reject(new Error("closed")) }));
    page.emit("websocket", socket("/api/ws?ticket=t"));
    await vi.advanceTimersByTimeAsync(SOCKET_GRACE_MS + 1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("events ticket #1");
    expect(lines[0]).toContain("could not be matched to a native socket attempt (its value is unavailable)");
    expect(lines[0]).toContain("native attempts 1");
    expect(lines[0]).not.toContain("saw no native socket attempt");
  });
});
