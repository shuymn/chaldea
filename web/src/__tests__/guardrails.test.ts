import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import { cssViolations, scriptViolations, type Source } from "./guardrails";

const webRoot = resolve(import.meta.dirname, "../..");
const repositoryRoot = resolve(webRoot, "..");
const personalPath = ["", "Users", ""].join("/");

function sources(pattern: string): Source[] {
  return globSync(pattern, { cwd: webRoot })
    .filter((path) => !path.includes("__tests__") && !/\.test\.tsx?$/.test(path))
    .map((path) => ({ path, text: readFileSync(resolve(webRoot, path), "utf8") }));
}

function violationsByFile(files: Source[], check: (source: Source) => string[]) {
  return files
    .map((file) => ({ path: file.path, violations: check(file) }))
    .filter(({ violations }) => violations.length > 0);
}

describe("repository", () => {
  test("stylesheets follow the design tokens", () => {
    const files = sources("src/**/*.css");
    expect(files).not.toHaveLength(0);
    expect(violationsByFile(files, cssViolations)).toEqual([]);
  });

  test("scripts avoid browser storage, forbidden packages, off-scale icons, and autofill", () => {
    const files = sources("src/**/*.{ts,tsx}");
    expect(files).not.toHaveLength(0);
    expect(violationsByFile(files, scriptViolations)).toEqual([]);
  });

  test.each([
    {
      responsibility: "harness-specific tool fields",
      reference: /\b(?:rawInput|rawOutput|_meta)\b/,
      owners: ["src/state/protocol.ts", "src/state/steps.ts"],
    },
    {
      responsibility: "agent configuration columns",
      reference: /\bagentColumns\b/,
      owners: ["src/components/AgentConfig.tsx", "src/state/agent-config.ts"],
    },
    {
      responsibility: "turn cancellation",
      reference: /\bsession\.cancel\b/,
      owners: ["src/components/Conversation.tsx"],
    },
    {
      responsibility: "IME composition checks",
      reference: /\b(?:isComposing|compositionstart|compositionend)\b|\bkeyCode\b[^;\n]*\b229\b/,
      owners: ["src/input/ime.ts"],
    },
    {
      responsibility: "IME composition event wiring",
      reference: /\bonComposition(?:Start|Update|End)\b/,
      owners: ["src/input/useImeGuard.ts"],
    },
    {
      responsibility: "browser history",
      reference: /\bhistory\.(?:push|replace)State\b/,
      owners: ["src/client/route.ts"],
    },
    {
      responsibility: "the session slots",
      reference: /\bworkspace:slots\b/,
      owners: ["src/host/workspace.ts"],
    },
    {
      responsibility: "pointer captures",
      reference: /\bsetPointerCapture\b/,
      owners: ["src/components/QueueStack.tsx", "src/components/Splitter.tsx", "src/host/drag.ts"],
    },
    {
      responsibility: "custom highlight registry",
      reference: /\bCSS\.highlights\b/,
      owners: ["src/cite/highlight.ts"],
    },
    {
      responsibility: "WebSocket connections",
      reference: /\bnew WebSocket\b/,
      owners: ["src/client/daemon.ts", "src/terminal/session.ts"],
    },
    {
      responsibility: "HTTP fetches",
      reference: /\bfetch\(/,
      owners: ["src/client/daemon.ts", "src/terminal/load.ts"],
    },
    {
      responsibility: "scroll viewports",
      reference: /\b(?:scroll-viewport|ScrollArea)\b/,
      owners: ["src/components/ScrollPane.tsx"],
    },
    {
      responsibility: "quote reference tokens, written for agents by the daemon,",
      reference: /\[Quote\b/,
      owners: [],
    },
  ])("$responsibility stay with their owners", ({ reference, owners }) => {
    const referring = sources("src/**/*.{ts,tsx}").filter(({ text }) => reference.test(text));
    expect(referring.map(({ path }) => path).toSorted()).toEqual(owners);
  });

  test("tracked files contain no personal paths", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);
    expect(tracked).not.toHaveLength(0);
    const leaking = tracked.filter((path) => {
      const absolute = resolve(repositoryRoot, path);
      return existsSync(absolute) && readFileSync(absolute).includes(personalPath);
    });
    expect(leaking).toEqual([]);
  });
});

const violationsIn = (path: string, text: string) => cssViolations({ path, text });

describe("rules", () => {
  test.each([
    ".card { color: #fff; }",
    ".card { border-radius: 6px }",
    ".card { border-top-left-radius: 9999px; }",
    ".card { --card-radius: 999px; }",
    ".card { font-kerning: none; }",
    '@font-face { font-family: "Example"; descent-override: 10%; }',
    "div { margin: 0; }",
    "body p { margin: 0; }",
    ".card, button:hover { margin: 0; }",
    ":is(input, textarea) { margin: 0; }",
    "@media (width > 40rem) { span { margin: 0; } }",
    "@layer elanor { p { margin: 0; } }",
    ".card { overflow: auto; }",
    ".card { overflow-x: scroll }",
    ".card { overflow-y: auto; }",
    ".card { overflow-block: auto; }",
    ".card { overflow: hidden auto; }",
    ".card { color: var(--text-warning); }",
    ".row-status, .card { color: var(--text-warning); }",
    ".card:not(.row-status) { color: var(--text-warning); }",
    ".row-status-icon { color: var(--text-warning); }",
  ])("rejects stylesheet %s", (text) => {
    expect(cssViolations({ path: "src/card.css", text })).toHaveLength(1);
  });

  test.each([
    "@layer reset { button, p { margin: 0; } }",
    "html, body, :root { margin: 0; }",
    "::selection, ::highlight(search) { color: var(--text-primary); }",
    ".card { padding: 6px; border-radius: var(--radius-small); }",
    ".card { p { margin: 0; } }",
    ".card:nth-child(odd) { margin: 0; }",
    "@keyframes fade { from { opacity: 0; } to { opacity: 1; } }",
    "/* div { color: #fff; } */",
    ".menu { overflow: hidden; }",
    '.row-status { &[data-status="input"] { color: var(--text-warning); } }',
    ".approval-header, .question-header { color: var(--text-warning); }",
  ])("accepts stylesheet %s", (text) => {
    expect(cssViolations({ path: "src/card.css", text })).toEqual([]);
  });

  test("scrolling belongs to the viewport of a scroll pane", () => {
    const pane = '.scroll-viewport { &[data-axes="y"] { overflow: hidden auto; } }';
    expect(violationsIn("src/styles/controls.css", pane)).toEqual([]);
    expect(violationsIn("src/styles/controls.css", ".scroll-viewport { overflow: auto; }")).toEqual(
      [],
    );
    expect(violationsIn("src/styles/sidebar.css", pane)).toHaveLength(1);
    for (const text of [
      ".menu { overflow: auto; }",
      ".scroll-viewport .menu { overflow: auto; }",
      ".scroll-viewport, .menu { overflow: auto; }",
      ".scroll-viewport { & .menu { overflow: auto; } }",
      ".scroll-viewport-inner { overflow: auto; }",
    ]) {
      expect(violationsIn("src/styles/controls.css", text)).toHaveLength(1);
    }
  });

  test("allows no raw scrolling in the token definitions either", () => {
    const text = ":root { overflow: auto; }";
    expect(cssViolations({ path: "src/styles/tokens.css", text })).toHaveLength(1);
  });

  test("keeps raw colors in the token definitions", () => {
    const text = ":root { --bg-canvas: #1b1b1b; }";
    expect(cssViolations({ path: "src/styles/tokens.css", text })).toEqual([]);
    expect(cssViolations({ path: "src/styles/index.css", text })).toHaveLength(1);
  });

  test.each([
    "window.localStorage.clear();",
    "sessionStorage.clear();",
    "globalThis.indexedDB.databases();",
    'import { Terminal } from "xterm";',
    'import { Terminal } from "@xterm/xterm";',
    'await import("@wterm/dom");',
    'import { Check } from "lucide-react"; <Check size={18} />;',
    'import { Check as Done } from "lucide-react"; <Done onClick={() => run()} size="20" />;',
    'import * as Icons from "lucide-react"; <Icons.Check size={24} />;',
    'import { Check } from "lucide-react"; <Check size={wide ? 18 : 16} />;',
    '<input className="name" autoComplete="off" />;',
    "<textarea data-1p-ignore rows={1} />;",
    '<Combobox.Input onKeyDown={() => submit("autoComplete")} data-1p-ignore />;',
  ])("rejects script %s", (text) => {
    expect(scriptViolations({ path: "src/example.tsx", text })).toHaveLength(1);
  });

  test.each([
    'import { Check, X } from "lucide-react"; <><Check size={12} /><X size={16} /></>;',
    'import { Check } from "lucide-react"; <><Check /><Avatar size={40} /></>;',
    '<input onChange={() => {}} autoComplete="off" data-1p-ignore />;',
  ])("accepts script %s", (text) => {
    expect(scriptViolations({ path: "src/example.tsx", text })).toEqual([]);
  });
});
