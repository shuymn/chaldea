// The crash-report summary (`node --test scripts/crash-reports.test.mjs`): one line of
// validated tokens per matching report written since the marker; no file name, free text,
// path, URL, secret, or workflow command reaches the output.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const SCRIPT = fileURLToPath(new URL("./crash-reports.mjs", import.meta.url));

/** Text no output may hold: secrets, a pairing fragment, URLs, paths, workflow commands. */
const HOSTILE = "chd_A1 chdp_B2 chdt_C3 #pair=D4 http://127.0.0.1:1/x /Users/someone/y\n::error::E5 ##[group]F6";
const FORBIDDEN = /chd_|chdp_|chdt_|#pair|:\/\/|\/Users|::error::|##\[|A1|B2|C3|D4|E5|F6/;

const ips = (head, body) => `${JSON.stringify(head)}\n${JSON.stringify(body, null, 2)}`;

const crash = ips(
  { app_name: "Playwright", bug_type: "309" },
  {
    procName: "Playwright",
    procPath: `/Users/runner/${HOSTILE}`,
    exception: { type: "EXC_BAD_ACCESS", signal: "SIGSEGV", subtype: HOSTILE },
    termination: { namespace: "SIGNAL", indicator: HOSTILE, code: 11 },
    threads: [{ triggered: true, frames: [{ imageIndex: 0, symbol: HOSTILE }] }],
    usedImages: [{ name: HOSTILE }],
  },
);

const hostile = ips(
  { app_name: HOSTILE, bug_type: "309", is_simulated: 1 },
  { procName: HOSTILE, exception: { type: HOSTILE, signal: HOSTILE }, termination: { namespace: HOSTILE, code: HOSTILE } },
);

const jetsam = ips(
  { bug_type: "298" },
  {
    largestProcess: "Playwright",
    processes: [
      { name: "com.apple.WebKit.WebContent", reason: "vm-pageshortage" },
      { name: HOSTILE, reason: HOSTILE },
      { name: "node" },
    ],
  },
);

const legacy = `Process:               Playwright [4242]
Path:                  /Users/runner/Playwright
Exception Type:        EXC_CRASH (SIGABRT)
Termination Reason:    Namespace SIGNAL, Code 6 Abort trap: 6
Crashed Thread:        2

Thread 2 Crashed:
0   WebCore   0x0000000180c3 ${HOSTILE}
`;

function fixture() {
  const d = mkdtempSync(join(tmpdir(), "crash-reports-"));
  const since = join(d, "since");
  writeFileSync(since, "");
  const t = (s) => new Date(Date.now() + s * 1000);
  utimesSync(since, t(-60), t(-60));
  const put = (name, text, s) => {
    writeFileSync(join(d, name), text);
    utimesSync(join(d, name), t(s), t(s));
  };
  put("Playwright-1.ips", crash, -50);
  put("JetsamEvent-2.ips", jetsam, -40);
  put("com.apple.WebKit.WebContent_3.crash", legacy, -30);
  put(`WebKit-${HOSTILE.replace(/\//g, "_")}.ips`, hostile, -20);
  put("WebKit-broken.ips", "{not json", -10);
  put("bash-1.ips", crash, -5);
  put("Playwright-old.ips", crash, -3600);
  mkdirSync(join(d, "WebKit-dir.ips"));
  symlinkSync(join(d, "Playwright-1.ips"), join(d, "Playwright-link.ips"));
  return { d, since };
}

const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

test("one line of validated tokens per matching report since the marker", () => {
  const { d, since } = fixture();
  try {
    const r = run([since, d, join(d, "missing")]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split("\n"), [
      "crash report 1: crash process=Playwright exception=EXC_BAD_ACCESS signal=SIGSEGV termination=SIGNAL/11",
      "crash report 2: jetsam largest=Playwright killed=com.apple.WebKit.WebContent/vm-pageshortage,other/?",
      "crash report 3: crash process=Playwright exception=EXC_CRASH signal=SIGABRT termination=SIGNAL/6",
      "crash report 4: crash process=other exception=? signal=? termination=?/? simulated",
      "crash report 5: unreadable",
    ]);
    assert.doesNotMatch(r.stdout, FORBIDDEN);
    assert.equal(r.stderr, "");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("no matching report, and a missing marker, each print one fixed line", () => {
  const d = mkdtempSync(join(tmpdir(), "crash-reports-"));
  try {
    writeFileSync(join(d, "since"), "");
    const none = run([join(d, "since"), d]);
    assert.equal(none.stdout, "crash reports: none for Playwright, WebKit, or JetsamEvent during this job\n");
    const marker = run([join(d, `no-marker-${HOSTILE.replace(/\//g, "_")}`), d]);
    assert.equal(marker.status, 0);
    assert.equal(marker.stdout, "crash reports: no job start marker; nothing summarized\n");
    assert.equal(marker.stderr, "");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
