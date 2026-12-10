// The end-to-end fixtures (docs/design/w1-pwa.md §3 D8): each test gets its own daemon
// (e2e/daemon.ts) under a scratch root in the OS temp directory, removed on every exit path.
// Pair codes and tokens never reach a test title, step, message, or attachment: assertions
// on them report booleans, and diagnostics pass through `redact`.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test as base, expect, type Page, type WebSocketRoute } from "@playwright/test";

import { READ_TIMEOUT_MS } from "../src/http";

import { Daemon, freePort, ROOT } from "./daemon";
import { pathShape, probe } from "./probe";
import { redact } from "./proc";
import { Reports, type Stream } from "./reports";

export { Daemon, expect };

/**
 * Opens a pairing link in `page` without handing the URL to a Playwright navigation, whose
 * call log would print the fragment: the page navigates itself from `about:blank`.
 */
export async function openLink(page: Page, url: string): Promise<void> {
  probe(page);
  await page.goto("about:blank");
  await page.evaluate((u) => {
    location.href = u;
  }, url);
  // Polled on a timer, not on animation frames; a timeout says where the page stopped.
  try {
    await page.waitForFunction(() => location.pathname === "/" && document.getElementById("root") !== null, undefined, {
      polling: 100,
      timeout: 20_000,
    });
  } catch (e) {
    if (!timedOut(e)) throw e;
    const report = probe(page).report();
    const where = await pageState(() =>
      page.evaluate(() => ({
        pathname: location.pathname,
        readyState: document.readyState,
        // `#root` is in the static index.html: this says the HTML shell parsed, not that the app ran.
        htmlShell: document.getElementById("root") !== null,
        visibility: document.visibilityState,
      })),
    );
    throw new Error(redact(`the pairing link never loaded the app within 20 s: page ${where}\n${report}`));
  }
}

/** How long a timeout report waits for the page's own state. */
const PAGE_STATE_MS = 2_000;

/** Whether `e` is a Playwright timeout (the wait's own deadline), not another failure. */
const timedOut = (e: unknown) => e instanceof Error && /Timeout \d+ms exceeded/.test(e.message);

/**
 * The page's state for a timeout report, as JSON with its `pathname` reduced to a shape, or a
 * fixed fallback when the page does not answer within PAGE_STATE_MS or the read fails.
 */
async function pageState(read: () => Promise<Record<string, unknown>>): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((ok) => {
    timer = setTimeout(() => ok(`unavailable (no answer within ${PAGE_STATE_MS} ms)`), PAGE_STATE_MS);
  });
  const answer = read().then(
    (st) => JSON.stringify({ ...st, pathname: pathShape(String(st.pathname)) }),
    () => "unavailable (the read failed)",
  );
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the page's URL still holds a pairing fragment (only the boolean leaves the page). */
export const hasFragment = (page: Page) => page.evaluate(() => location.hash !== "");

/** The status the header shows (`data-status`). */
export const statusOf = (page: Page) => page.locator("[data-status]");

/** The rows of the timeline under Events, on the terminal surface. */
export const eventRows = (page: Page) => page.locator("[data-events] ol > li");

/** Shows the terminal surface (its "Terminal" button) and opens its Events. */
export async function openEvents(page: Page): Promise<void> {
  if ((await page.locator('[data-surface="terminal"]').count()) === 0) {
    await page.getByRole("button", { name: "Terminal", exact: true }).click();
  }
  const events = page.locator("[data-events]");
  if (!(await events.evaluate((d) => (d as HTMLDetailsElement).open))) await events.locator("summary").click();
  await expect(events.getByRole("heading", { name: /./ }).first()).toBeVisible();
}

/** The `#<seq>` of every row under Events, in page order (`openEvents` first). */
export async function shownSeqs(page: Page): Promise<number[]> {
  const texts = await eventRows(page).locator("p:first-child > span:first-child").allTextContents();
  return texts.map((t) => Number(t.replace(/^#/, "")));
}

/** The last event seq the conversation's history window holds (0 before any). */
export const windowHi = (page: Page) => page.locator("[data-window-hi]");

/** Waits until the history window ends at `#<seq>`. */
export async function untilShown(page: Page, seq: number): Promise<void> {
  await expect(windowHi(page)).toHaveAttribute("data-window-hi", String(seq), { timeout: 20_000 });
}

/** Pairs `page` and selects `thread`; resolves once the page is live and the thread caught up. */
export async function openThread(page: Page, daemon: Daemon, thread: string): Promise<void> {
  await openLink(page, await daemon.pairUrl());
  await selectThread(page, thread);
  await expect(statusOf(page)).toHaveText("live");
}

/** A monotonic deadline `ms` from now, for `clickRow`, `caughtUp`, and `selectThread`. */
export const deadline = (ms: number): number => performance.now() + ms;

/** The whole milliseconds left before `by` (0 or less once it passed). */
const left = (by: number): number => Math.floor(by - performance.now());

/**
 * Selects `thread` in the list and waits until its composer is mounted and caught up, both
 * by one deadline `ms` from now.
 */
export async function selectThread(page: Page, thread: string, ms = 20_000): Promise<void> {
  const by = deadline(ms);
  await clickRow(page, thread, by);
  await caughtUp(page, thread, 0, by);
}

/**
 * Clicks `thread`'s row until it is the selected one, by `by`; each click is capped by the
 * time left. A banner that mounts above the list between the click's mousedown and mouseup
 * moves the row from under the pointer: the click reaches no row, yet Playwright's click
 * resolves (it checks the hit target on the first qualifying pointer event only). Selecting
 * the selected row again keeps the selection and its timeline (the dispatch still runs the
 * sync scheduler, src/sync/reducer.ts), so a retry is safe.
 */
export async function clickRow(page: Page, thread: string, by = deadline(20_000)): Promise<void> {
  const row = page.locator(`li[data-thread="${thread}"] button`).first();
  await showList(page);
  for (let t = left(by); t > 0; t = left(by)) {
    await row.click({ timeout: t });
    const wait = Math.min(1_000, left(by));
    if (wait <= 0) break;
    try {
      await expect(row).toHaveAttribute("aria-current", "true", { timeout: wait });
      return;
    } catch {
      // Not selected yet: click again while time is left.
    }
  }
  throw new Error("the thread's row never became selected by its deadline");
}

/**
 * Under 48rem one surface shows at a time: goes back from the terminal surface and the
 * conversation to the list when it is hidden.
 */
export async function showList(page: Page): Promise<void> {
  if (await page.locator(".pane-list").isVisible()) return;
  const toConversation = page.getByRole("button", { name: "Back to conversation" });
  if (await toConversation.isVisible()) await toConversation.click();
  await page.getByRole("button", { name: "Back to threads" }).click();
  await expect(page.locator(".pane-list")).toBeVisible();
}

/** Opens the live strip's inputs (closed while no input is active). */
export async function openInputs(page: Page): Promise<void> {
  const strip = page.locator("[data-live-strip] > details");
  if (!(await strip.evaluate((d) => (d as HTMLDetailsElement).open))) await strip.locator("summary").click();
  await expect(strip.locator("section")).toBeVisible();
}

/** Shows the list and opens its new-thread form. */
export async function openSpawn(page: Page): Promise<void> {
  await showList(page);
  const spawn = page.locator("details.spawn");
  if (!(await spawn.evaluate((d) => (d as HTMLDetailsElement).open))) await spawn.locator("summary").click();
  await expect(page.getByRole("button", { name: "Start thread" })).toBeVisible();
}

/** The composer's hint when sending is not locked (Composer.tsx). */
const READY_HINT = "Enter sends on a desktop pointer";

/**
 * `thread` is the selected row, its history window ends at `#<seq>` or later, and its mounted
 * composer shows the ready hint (the page is live with a current copy of the thread, no lock
 * hint), read in one check: the state a send, ready, or input command needs at the gesture.
 * A gesture made earlier is refused with a notice, and typing into a just-mounted composer
 * can be lost to WebKit's fill.
 */
export async function caughtUp(page: Page, thread: string, seq = 0, by = deadline(20_000)): Promise<void> {
  const ms = left(by);
  if (ms > 0) {
    try {
      await caughtUpPoll(page, thread, seq, ms);
      return;
    } catch (e) {
      if (!timedOut(e)) throw e;
    }
  }
  const report = probe(page).report();
  const state = await pageState(() => readyState(page, thread));
  throw new Error(redact(`the thread's composer never became ready through #${seq} in the ${Math.max(0, ms)} ms left: page ${state}\n${report}`));
}

/**
 * Each part of `caughtUp`'s check, read in one evaluate, plus what the page shows about its
 * sync state: the status, the composer's hint (it names the lock: live or caught up), and the
 * row's read failure or retry text.
 */
function readyState(page: Page, thread: string) {
  return page.evaluate((thread) => {
    const li = document.querySelector(`li[data-thread="${thread}"]`);
    const box = document.querySelector('form[aria-label="Composer"] textarea');
    const hintId = box?.getAttribute("aria-describedby")?.split(" ")[0] ?? "";
    return {
      rows: document.querySelectorAll("li[data-thread]").length,
      row: li !== null,
      rowCurrent: li?.querySelector("button")?.getAttribute("aria-current") ?? null,
      rowNotes: [...(li?.querySelectorAll("button > span.italic, p > span") ?? [])].map((n) => n.textContent ?? ""),
      composer: box !== null,
      hint: hintId === "" ? null : (document.getElementById(hintId)?.textContent ?? null),
      status: document.querySelector("[data-status]")?.textContent ?? null,
      windowHi: document.querySelector("[data-window-hi]")?.getAttribute("data-window-hi") ?? null,
      pathname: location.pathname,
      visibility: document.visibilityState,
    };
  }, thread);
}

function caughtUpPoll(page: Page, thread: string, seq: number, ms: number): Promise<void> {
  return expect
    .poll(
      () =>
        page.evaluate(
          ({ thread, seq, hint }) => {
            const row = document.querySelector(`li[data-thread="${thread}"] button`);
            const last = Number(document.querySelector("[data-window-hi]")?.getAttribute("data-window-hi") ?? 0);
            const box = document.querySelector('form[aria-label="Composer"] textarea');
            // The textarea's own hint: the first element its `aria-describedby` names.
            const hintId = box?.getAttribute("aria-describedby")?.split(" ")[0] ?? "";
            const shown = hintId === "" ? "" : (document.getElementById(hintId)?.textContent ?? "");
            return row?.getAttribute("aria-current") === "true" && last >= seq && shown.startsWith(hint);
          },
          { thread, seq, hint: READY_HINT },
        ),
      { timeout: ms, message: `the thread's composer never became ready through #${seq}` },
    )
    .toBe(true);
}

/**
 * `caughtUp` after a change made outside the page (a CLI command, a daemon wait), through the
 * daemon's last event of the thread: the ready hint alone can show while an announce of those
 * events is still on its way, and one that lands between Playwright's check and the click
 * disables the control under it. `settled`, when given, is the change's last write, waited
 * for first; the guarantee is through the head sampled then.
 */
export async function caughtUpWith(
  page: Page,
  daemon: Daemon,
  thread: string,
  settled?: Parameters<Daemon["waitEvents"]>[1],
  ms?: number,
): Promise<void> {
  const es = settled ? await daemon.waitEvents(thread, settled, ms) : await daemon.events(thread);
  const head = es.at(-1)?.seq;
  if (head === undefined) throw new Error("the thread has no events to catch up through");
  await caughtUp(page, thread, head);
}

/** The thread's inputs from its events, in creation order: id, launch, seq created, latest state and reason. */
export function inputsOf(es: Awaited<ReturnType<Daemon["events"]>>) {
  type Input = { id: string; launch: string | null; seq: number; state: string; reason: string | null };
  const out = new Map<string, Input>();
  for (const e of es) {
    const id = e.payload.input_id as string;
    if (e.kind === "input_created") {
      out.set(id, { id, launch: e.launch_id, seq: e.seq, state: e.payload.initial_state as string, reason: null });
    } else if (e.kind === "input_state_changed" && out.has(id)) {
      const reason = (e.payload.reason as { kind?: string } | undefined)?.kind ?? null;
      out.set(id, { ...out.get(id)!, state: e.payload.to as string, reason });
    }
  }
  return [...out.values()];
}

/**
 * The thread's `n`th input is a two-line prompt that is `sent`, and FakeCli's two per-line
 * prompt hooks of its launch (matching no input) are in: a stop now leaves neither in flight.
 * Hook delivery is best effort, so a lost hook fails these fixtures with "never matched"
 * rather than letting them pass.
 */
export const linesHooked =
  (n: number) =>
  (es: Awaited<ReturnType<Daemon["events"]>>): boolean => {
    const i = inputsOf(es)[n];
    const hooks = es.filter(
      (e) => e.kind === "user_message" && e.payload.input_id === null && e.launch_id === i?.launch && e.seq > i.seq,
    );
    return i?.state === "sent" && hooks.length >= 2;
  };

/**
 * The thread's `n`th input went `unconfirmed` by its launch's exit (not the ack window), and
 * that launch exited because it was stopped (not on its own).
 */
export const exitUnconfirmed =
  (n: number) =>
  (es: Awaited<ReturnType<Daemon["events"]>>): boolean => {
    const i = inputsOf(es)[n];
    const stopped = es.some(
      (e) => e.kind === "launch_exited" && e.payload.launch_id === i?.launch && e.payload.reason === "stopped",
    );
    return i?.state === "unconfirmed" && i.reason === "launch_exited" && stopped;
  };

/** Waits until the history window ends at `#<seq>` or later. */
export async function shownAtLeast(page: Page, seq: number): Promise<void> {
  await expect
    .poll(async () => Number((await windowHi(page).getAttribute("data-window-hi")) ?? 0), {
      timeout: 20_000,
      message: `the history window never reached #${seq}`,
    })
    .toBeGreaterThanOrEqual(seq);
}

/**
 * How long a check for an absent request waits after a gesture that must not make one. Only
 * silence is being proven, so no condition exists to wait on: a request the page would start
 * synchronously from the gesture is reported to the test well within this.
 */
export const SILENCE_MS = 500;

/**
 * How long a check waits for a command line to settle: the page's own budget for a command
 * reply (src/http.ts), plus a margin. The daemon's reply time follows the runner's load.
 */
export const REPLY_MS = READ_TIMEOUT_MS + 5_000;

/** Counts the composer form's `submit` events in the page (`window.__submits`). */
export async function countSubmits(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const w = window as unknown as { __submits?: number };
    if (w.__submits !== undefined) return;
    w.__submits = 0;
    document.addEventListener(
      "submit",
      (e) => {
        if ((e.target as Element).matches('form[aria-label="Composer"]')) w.__submits = (w.__submits ?? 0) + 1;
      },
      true,
    );
  });
  return () => page.evaluate(() => (window as unknown as { __submits?: number }).__submits ?? 0);
}

/** A thread whose launch is ready (an open gate: no prompt has been written yet). */
export async function openGate(daemon: Daemon): Promise<string> {
  const { thread } = await daemon.spawnThread();
  await daemon.waitEvents(thread, (es) => es.some((e) => e.kind === "readiness_observed"));
  return thread;
}

/**
 * The page's events socket, passed through. `drop()` closes it so the page opens a new
 * one; `opened()` counts the sockets opened so far.
 */
export async function socketTap(page: Page): Promise<{ drop: () => void; opened: () => number }> {
  let current: WebSocketRoute | null = null;
  let n = 0;
  await page.routeWebSocket(/\/api\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    current = ws;
    n += 1;
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => ws.send(m));
  });
  return {
    drop: () => {
      void current?.close();
      current = null;
    },
    opened: () => n,
  };
}

/** The echo CLI of `thread`'s latest launch (matched by the `launch_started` pid). */
export async function echoOf(daemon: Daemon, reports: Reports, thread: string): Promise<Stream> {
  const es = await daemon.waitEvents(thread, (xs) => xs.some((e) => e.kind === "launch_started"));
  const pid = es.filter((e) => e.kind === "launch_started").at(-1)!.payload.pid;
  let found: Stream | undefined;
  await expect
    .poll(() => (found = reports.echo(pid)) !== undefined, {
      message: "the launch's echo CLI never reported",
    })
    .toBe(true);
  return found!;
}

/** The bodies of every `POST /api/commands/<name>` the page sends from now on. */
export function commandPosts(page: Page, name: string): string[] {
  const bodies: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/commands/${name}`) bodies.push(r.postData() ?? "");
  });
  return bodies;
}

/** The selected thread's composer textarea and its Send button. */
export const composer = (page: Page) => page.getByLabel("Message", { exact: true });
export const sendButton = (page: Page) => page.getByRole("form", { name: "Composer" }).getByRole("button", { name: "Send", exact: true });

/** The command line of a slot (`send:<thread>`, `spawn`, …). */
export const commandLine = (page: Page, slot: string) => page.locator(`[data-slot="${slot}"]`);

/** The test build (`pnpm -C packages/web build:test`): the release app plus the emulator's read handle. */
const DIST_TEST = join(ROOT, "packages", "web", "dist-test");
const TEST_BUILD_MARKER = "TEST-BUILD-NOT-FOR-RELEASE";

const ASSET_TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  wasm: "application/wasm",
};

/** The `/assets/` entry script an `index.html` loads. */
function entryOf(dir: string): string {
  const m = /<script type="module"[^>]* src="(\/assets\/[^"]+\.js)"/.exec(readFileSync(join(dir, "index.html"), "utf8"));
  if (!m) throw new Error(`no entry script in ${dir}/index.html`);
  return m[1]!;
}

/**
 * Serves the test build in `page` in place of the embedded app (docs/design/t2-terminal.md
 * §6.0). The document stays the daemon's own response, its CSP included (a fulfilled document
 * would fail Chromium's local network checks for its sockets). Its entry script becomes a
 * module importing the test build's entry under that entry's own name, so the lazy chunk's
 * imports of it resolve to the same module instance; every other `/assets/` file the test
 * build has comes from dist-test with the daemon's asset headers.
 */
async function serveTestBuild(page: Page, origin: string): Promise<void> {
  if (!existsSync(join(DIST_TEST, "index.html"))) {
    throw new Error("packages/web/dist-test is not built: run `pnpm -C packages/web build:test`");
  }
  // The marker the daemon's asset collector refuses: in the test build's JS, never the release's.
  const marked = (dir: string) =>
    readdirSync(join(dir, "assets")).some((f) => f.endsWith(".js") && readFileSync(join(dir, "assets", f), "utf8").includes(TEST_BUILD_MARKER));
  if (!marked(DIST_TEST)) throw new Error("dist-test carries no test-build marker");
  if (marked(join(ROOT, "packages", "web", "dist"))) throw new Error("dist is a test build");
  const releaseEntry = entryOf(join(ROOT, "packages", "web", "dist"));
  const testEntry = entryOf(DIST_TEST);
  await page.route(
    (u) => u.origin === origin && u.pathname.startsWith("/assets/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const headers = {
        "x-content-type-options": "nosniff",
        "cross-origin-resource-policy": "same-origin",
        "cache-control": "max-age=31536000, immutable",
      };
      if (path === releaseEntry) {
        const body = `import ${JSON.stringify(testEntry)};\n`;
        return route.fulfill({ status: 200, body, headers: { ...headers, "content-type": ASSET_TYPES.js! } });
      }
      const file = join(DIST_TEST, ...path.split("/").filter((p) => p !== "" && p !== ".."));
      const type = ASSET_TYPES[path.split(".").at(-1) ?? ""];
      if (!existsSync(file) || type === undefined) {
        // Code the test build lacks is a broken build, never the release's code (the release
        // document's stylesheet is the release's own).
        if (/\.(js|wasm)$/.test(path)) return route.fulfill({ status: 404, body: `${path} is not in dist-test` });
        return route.continue();
      }
      await route.fulfill({ status: 200, body: readFileSync(file), headers: { ...headers, "content-type": type } });
    },
  );
}

/** The test this worker runs now, for `browserWatch`'s line. */
let running: { readonly title: string; readonly started: number } | null = null;

export const test = base.extend<
  { daemon: Daemon; claude: "echo" | "missing"; reports: Reports; testBuild: boolean; testWatch: void },
  { browserWatch: void }
>({
  // A browser process that ends while the worker still uses it (a crash, or a kill from
  // outside) fails the running test only with "Target page, context or browser has been
  // closed"; this prints one fixed line saying so. Playwright gives a test no exit code or
  // signal: the CI failure step's crash report summary has those.
  browserWatch: [
    async ({ browser }, use) => {
      let done = false;
      browser.on("disconnected", () => {
        if (done) return;
        const at = running === null ? "between tests" : `during "${running.title}", ${((performance.now() - running.started) / 1000).toFixed(1)} s into it`;
        console.log(`browser: the ${browser.browserType().name()} browser process disconnected ${at}`);
      });
      await use();
      done = true;
    },
    { scope: "worker", auto: true },
  ],
  testWatch: [
    async ({}, use, info) => {
      running = { title: info.titlePath.join(" › "), started: performance.now() };
      try {
        await use();
      } finally {
        running = null;
      }
    },
    { auto: true },
  ],
  // What runs as `claude` (e2e/daemon.ts): FakeCli `echo`, or nothing (`test.use({ claude: "missing" })`).
  claude: ["echo", { option: true }],
  // The emulator-reading rows run the test build (`test.use({ testBuild: true })`); every
  // other row runs the release artifact the daemon embeds.
  testBuild: [false, { option: true }],
  page: async ({ page, testBuild, daemon }, use) => {
    // Before any load, so the probe sees the page's first reads and sockets.
    probe(page);
    if (testBuild) await serveTestBuild(page, daemon.origin);
    await use(page);
  },
  // What each FakeCli launch reports (what its terminal received, its directives).
  reports: async ({}, use) => {
    const r = new Reports();
    await r.listen();
    try {
      await use(r);
    } finally {
      await r.close();
    }
  },
  daemon: async ({ claude, reports }, use, info) => {
    const root = mkdtempSync(join(tmpdir(), "chaldea-e2e-"));
    let d: Daemon | null = null;
    let stopFailure: unknown = null;
    try {
      d = new Daemon({ root, port: await freePort(), claude, reportPort: reports.port });
      await d.start();
      await use(d);
    } finally {
      try {
        await d?.stop();
      } catch (e) {
        stopFailure = e;
      }
      try {
        if (d && info.status !== info.expectedStatus) {
          await info.attach("daemon.log", { body: d.log, contentType: "text/plain" });
        }
      } catch {
        // The attachment is a diagnostic; the cleanup below runs regardless.
      }
      rmSync(root, { recursive: true, force: true });
    }
    if (stopFailure) throw stopFailure;
  },
  baseURL: async ({ daemon }, use) => {
    await use(daemon.origin);
  },
});
