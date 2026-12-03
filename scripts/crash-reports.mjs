// One line per browser crash or jetsam report written during a CI job (the web job's
// `if: failure()` step): `node scripts/crash-reports.mjs <since-file> <dir>...`.
//
// A report counts when its name contains Playwright, WebKit, or JetsamEvent, it is a regular
// file (not a symlink), and its mtime is not older than <since-file>'s. The mtime is a
// heuristic for "written during this job": a report copied in or touched later counts too.
//
// The output goes to a public CI log, so it holds only validated tokens, never free text: a
// report's index (not its file name), its kind, the process name if allowlisted (else
// `other`), the exception type, signal, and termination namespace and code if each has its
// expected shape (else `?`), and `simulated` for a simulated fault report. A jetsam report
// gives its largest process and the processes it killed, through the same allowlist, with
// each reason if it has the expected shape. No frame, path, URL, or error message is printed.

import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = /(Playwright|WebKit|JetsamEvent)/i;
const EXT = /\.(ips|crash)$/;
const PROCESS = /^(Playwright|MiniBrowser|Safari|WebKit|com\.apple\.WebKit\.(WebContent|Networking|GPU)(\.Development)?)$/;

const proc = (v) => (typeof v === "string" && PROCESS.test(v) ? v : "other");
const token = (v, re) => (typeof v === "string" && re.test(v) ? v : "?");
const code = (v) => (Number.isSafeInteger(v) ? String(v) : typeof v === "string" && /^\d+$/.test(v) ? v : "?");

/** The tokens of one `.ips` report's text. */
export function ipsLine(text) {
  const nl = text.indexOf("\n");
  let head;
  let body;
  try {
    head = JSON.parse(text.slice(0, nl));
    body = JSON.parse(text.slice(nl + 1));
  } catch {
    return "unreadable";
  }
  if (typeof head !== "object" || head === null || typeof body !== "object" || body === null) return "unreadable";
  if (String(head.bug_type) === "298") {
    const killed = (Array.isArray(body.processes) ? body.processes : [])
      .filter((p) => p && typeof p === "object" && p.reason !== undefined)
      .map((p) => `${proc(p.name)}/${token(p.reason, /^[a-z-]+$/)}`);
    return `jetsam largest=${proc(body.largestProcess)} killed=${killed.join(",") || "none"}`;
  }
  const ex = typeof body.exception === "object" && body.exception !== null ? body.exception : {};
  const term = typeof body.termination === "object" && body.termination !== null ? body.termination : {};
  return [
    "crash",
    `process=${proc(body.procName ?? head.app_name)}`,
    `exception=${token(ex.type, /^EXC_[A-Z_]+$/)}`,
    `signal=${ex.signal === undefined ? "-" : token(ex.signal, /^SIG[A-Z0-9]+$/)}`,
    `termination=${token(term.namespace, /^[A-Z_]+$/)}/${code(term.code)}`,
    ...(head.is_simulated || body.isSimulated ? ["simulated"] : []),
  ].join(" ");
}

/** The tokens of one legacy `.crash` text report. */
export function crashLine(text) {
  const get = (label) => text.match(new RegExp(`^${label}:[ \\t]*(.*)$`, "m"))?.[1] ?? "";
  const exception = get("Exception Type").match(/^(EXC_[A-Z_]+)(?: \((SIG[A-Z0-9]+)\))?$/);
  const termination = get("Termination Reason").match(/^Namespace ([A-Z_]+), Code (\d+)\b/);
  return [
    "crash",
    `process=${proc(get("Process").split(" [")[0])}`,
    `exception=${exception?.[1] ?? "?"}`,
    `signal=${exception?.[2] ?? "-"}`,
    `termination=${termination ? `${termination[1]}/${termination[2]}` : "?/?"}`,
  ].join(" ");
}

/** The matching regular files of `dir` modified at or after `sinceMs`, oldest first. */
function reports(dir, sinceMs) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!NAME.test(n) || !EXT.test(n)) continue;
    try {
      const st = lstatSync(join(dir, n));
      if (st.isFile() && st.mtimeMs >= sinceMs) out.push({ path: join(dir, n), crash: n.endsWith(".crash"), at: st.mtimeMs });
    } catch {
      // Gone or unreadable: skipped.
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** One line per report in `dirs` since `sinceMs`, numbered from 1. */
export function summarize(dirs, sinceMs) {
  return dirs
    .flatMap((d) => reports(d, sinceMs))
    .map((r, i) => {
      let line;
      try {
        const text = readFileSync(r.path, "utf8");
        line = r.crash ? crashLine(text) : ipsLine(text);
      } catch {
        line = "unreadable";
      }
      return `crash report ${i + 1}: ${line}`;
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [since, ...dirs] = process.argv.slice(2);
  let at;
  try {
    at = statSync(since).mtimeMs;
  } catch {
    console.log("crash reports: no job start marker; nothing summarized");
    process.exit(0);
  }
  const lines = summarize(dirs, at);
  console.log(lines.length === 0 ? "crash reports: none for Playwright, WebKit, or JetsamEvent during this job" : lines.join("\n"));
}
