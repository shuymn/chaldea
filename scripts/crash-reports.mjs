// One line per browser crash or jetsam report written during a CI job (the web job's
// `if: failure()` step): `node scripts/crash-reports.mjs <since-file> <dir>...` prints, for
// each report in the dirs whose name names Playwright, WebKit, or JetsamEvent and whose mtime
// is not older than <since-file>'s, the file name, the exception type, the termination reason or
// signal, and the faulting thread's top 3 frames (symbol and image name). For a JetsamEvent:
// the largest process and the processes it killed, with their reasons. Report bodies, paths,
// and URLs are never printed: every printed field is a name or a short code, with anything
// URL-shaped or path-shaped reduced.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = /(Playwright|WebKit|JetsamEvent)/i;
const EXT = /\.(ips|crash)$/;

/** A printed field: no URL, no path beyond its last segment, one line, bounded. */
export function field(v) {
  if (v === undefined || v === null) return "-";
  return String(v)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, "<url>")
    .replace(/(?:~|\/[^\s/]+)(?:\/[^\s/]*)+/g, (p) => basename(p))
    .replace(/\s+/g, " ")
    .slice(0, 200);
}

/** The summary line of one `.ips` report's text, or null when it is not JSON as expected. */
export function ipsLine(name, text) {
  const nl = text.indexOf("\n");
  let head;
  let body;
  try {
    head = JSON.parse(text.slice(0, nl));
    body = JSON.parse(text.slice(nl + 1));
  } catch {
    return `${name}: unreadable`;
  }
  if (String(head.bug_type) === "298" || /JetsamEvent/i.test(name)) {
    const largest = body.largestProcess ?? "-";
    const killed = (Array.isArray(body.processes) ? body.processes : [])
      .filter((p) => p && typeof p === "object" && p.reason)
      .map((p) => `${field(p.name)} (${field(p.reason)})`);
    return `${name}: jetsam; largest process ${field(largest)}; killed ${killed.join(", ") || "none"}`;
  }
  const ex = body.exception ?? {};
  const term = body.termination ?? {};
  const termination = [term.namespace, term.indicator ?? term.reason, term.code !== undefined ? `code ${term.code}` : undefined]
    .filter((x) => x !== undefined)
    .join(" ");
  const images = Array.isArray(body.usedImages) ? body.usedImages : [];
  const threads = Array.isArray(body.threads) ? body.threads : [];
  const faulting = threads.find((t) => t && t.triggered) ?? threads[body.faultingThread];
  const frames = (faulting?.frames ?? []).slice(0, 3).map((f) => `${field(f.symbol ?? "?")} [${field(images[f.imageIndex]?.name ?? "?")}]`);
  return (
    `${name}: process ${field(body.procName ?? head.app_name)}; exception ${field(ex.type)}${ex.signal ? ` (${field(ex.signal)})` : ""}; ` +
    `termination ${field(termination || "-")}; frames ${frames.join(" < ") || "none"}` +
    (head.is_simulated || body.isSimulated ? "; simulated (a fault report; the process went on)" : "")
  );
}

/** The summary line of one legacy `.crash` text report. */
export function crashLine(name, text) {
  const get = (label) => text.match(new RegExp(`^${label}:\\s*(.*)$`, "m"))?.[1];
  const crashed = get("Crashed Thread")?.match(/^\d+/)?.[0];
  let frames = [];
  if (crashed !== undefined) {
    const at = text.search(new RegExp(`^Thread ${crashed} Crashed:`, "m"));
    if (at >= 0) {
      frames = text
        .slice(at)
        .split("\n")
        .slice(1, 4)
        .map((l) => l.match(/^\d+\s+(\S+)\s+0x[0-9a-f]+\s+(.*?)(?:\s+\+\s+\d+)?$/i))
        .filter(Boolean)
        .map((m) => `${field(m[2])} [${field(m[1])}]`);
    }
  }
  return (
    `${name}: process ${field(get("Process")?.split(" [")[0])}; exception ${field(get("Exception Type"))}; ` +
    `termination ${field(get("Termination Reason"))}; frames ${frames.join(" < ") || "none"}`
  );
}

/** The lines for `dir`'s matching reports modified at or after `sinceMs`, oldest first. */
export function summarize(dir, sinceMs) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => NAME.test(n) && EXT.test(n))
    .map((n) => ({ n, at: statSync(join(dir, n)).mtimeMs }))
    .filter((r) => r.at >= sinceMs)
    .sort((a, b) => a.at - b.at)
    .map(({ n }) => {
      try {
        const text = readFileSync(join(dir, n), "utf8");
        return n.endsWith(".ips") ? ipsLine(n, text) : crashLine(n, text);
      } catch {
        return `${n}: unreadable`;
      }
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [since, ...dirs] = process.argv.slice(2);
  if (!since || dirs.length === 0) {
    console.error("usage: node scripts/crash-reports.mjs <since-file> <dir>...");
    process.exit(2);
  }
  const at = statSync(since).mtimeMs;
  const lines = dirs.flatMap((d) => summarize(d, at));
  console.log(lines.length === 0 ? "crash reports: none for Playwright, WebKit, or JetsamEvent during this job" : lines.join("\n"));
}
