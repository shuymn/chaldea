// The crash-report summary (`node --test scripts/crash-reports.test.mjs`): one line per
// matching report written since the marker, with no body, path, or URL in the output.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const SCRIPT = fileURLToPath(new URL("./crash-reports.mjs", import.meta.url));
const SECRET = "chdt_SECRET";

const ips = (head, body) => `${JSON.stringify(head)}\n${JSON.stringify(body, null, 2)}`;

const crash = ips(
  { app_name: "Playwright", bug_type: "309" },
  {
    procName: "Playwright",
    procPath: "/Users/runner/Library/Caches/ms-playwright/webkit-2388/Playwright.app/Contents/MacOS/Playwright",
    exception: { type: "EXC_BAD_ACCESS", signal: "SIGSEGV", subtype: `KERN_INVALID_ADDRESS at http://127.0.0.1:1/#pair=${SECRET}` },
    termination: { namespace: "SIGNAL", indicator: "Segmentation fault: 11", code: 11 },
    usedImages: [{ name: "JavaScriptCore", path: "/Users/someone/private/JavaScriptCore" }, { name: "WebKit" }],
    threads: [
      { frames: [{ imageIndex: 1, symbol: "idle" }] },
      {
        triggered: true,
        frames: [
          { imageIndex: 0, symbol: "JSC::Wasm::Callee::run" },
          { imageIndex: 0, symbol: `JSC::load(http://example.test/${SECRET})` },
          { imageIndex: 1, symbol: "WebKit::WebPage::dispatch" },
          { imageIndex: 1, symbol: "a fourth frame" },
        ],
      },
    ],
  },
);

const jetsam = ips(
  { bug_type: "298" },
  {
    largestProcess: "Playwright",
    processes: [
      { name: "com.apple.WebKit.WebContent", reason: "vm-pageshortage", rpages: 1 },
      { name: "node", rpages: 2 },
    ],
  },
);

const legacy = `Process:               Playwright [4242]
Path:                  /Users/runner/Library/Caches/ms-playwright/Playwright.app/Contents/MacOS/Playwright
Exception Type:        EXC_CRASH (SIGABRT)
Termination Reason:    Namespace SIGNAL, Code 6 Abort trap: 6
Crashed Thread:        2  Dispatch queue: com.apple.main-thread

Thread 2 Crashed:
0   libsystem_kernel.dylib        	0x0000000180a1 __pthread_kill + 8
1   libsystem_c.dylib             	0x0000000180b2 abort + 124
2   WebCore                       	0x0000000180c3 WebCore::crash + 12
3   WebCore                       	0x0000000180d4 WebCore::later + 1
`;

function fixture() {
  const d = mkdtempSync(join(tmpdir(), "crash-reports-"));
  const since = join(d, "since");
  writeFileSync(since, "");
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(since, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  writeFileSync(join(d, "Playwright-2026-11-29-154633.ips"), crash);
  writeFileSync(join(d, "JetsamEvent-2026-11-29-154634.ips"), jetsam);
  writeFileSync(join(d, "com.apple.WebKit.WebContent_2026-11-29-154635.crash"), legacy);
  writeFileSync(join(d, "bash-2026-11-29-154636.ips"), crash);
  writeFileSync(join(d, "Playwright-2026-11-29-090000.ips"), crash);
  utimesSync(join(d, "Playwright-2026-11-29-090000.ips"), old, old);
  writeFileSync(join(d, "WebKit-broken.ips"), "{not json");
  return { d, since };
}

test("one line per matching report since the marker, without bodies, paths, or URLs", () => {
  const { d, since } = fixture();
  try {
    const r = spawnSync(process.execPath, [SCRIPT, since, d, join(d, "missing")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.deepEqual(lines.map((l) => l.split(":")[0]).sort(), [
      "JetsamEvent-2026-11-29-154634.ips",
      "Playwright-2026-11-29-154633.ips",
      "WebKit-broken.ips",
      "com.apple.WebKit.WebContent_2026-11-29-154635.crash",
    ]);
    const byName = Object.fromEntries(lines.map((l) => [l.split(":")[0], l]));
    assert.equal(
      byName["Playwright-2026-11-29-154633.ips"],
      "Playwright-2026-11-29-154633.ips: process Playwright; exception EXC_BAD_ACCESS (SIGSEGV); termination SIGNAL Segmentation fault: 11 code 11; " +
        "frames JSC::Wasm::Callee::run [JavaScriptCore] < JSC::load(<url> [JavaScriptCore] < WebKit::WebPage::dispatch [WebKit]",
    );
    assert.equal(
      byName["JetsamEvent-2026-11-29-154634.ips"],
      "JetsamEvent-2026-11-29-154634.ips: jetsam; largest process Playwright; killed com.apple.WebKit.WebContent (vm-pageshortage)",
    );
    assert.equal(
      byName["com.apple.WebKit.WebContent_2026-11-29-154635.crash"],
      "com.apple.WebKit.WebContent_2026-11-29-154635.crash: process Playwright; exception EXC_CRASH (SIGABRT); " +
        "termination Namespace SIGNAL, Code 6 Abort trap: 6; frames __pthread_kill [libsystem_kernel.dylib] < abort [libsystem_c.dylib] < WebCore::crash [WebCore]",
    );
    assert.equal(byName["WebKit-broken.ips"], "WebKit-broken.ips: unreadable");
    assert.doesNotMatch(r.stdout, /SECRET|\/Users\/|:\/\//);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("no matching report prints one fixed line", () => {
  const d = mkdtempSync(join(tmpdir(), "crash-reports-"));
  try {
    writeFileSync(join(d, "since"), "");
    const r = spawnSync(process.execPath, [SCRIPT, join(d, "since"), d], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "crash reports: none for Playwright, WebKit, or JetsamEvent during this job\n");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
