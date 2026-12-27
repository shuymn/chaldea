import { describe, expect, test } from "vitest";

import { activitySummary, liveActivity } from "./format";
import { reduceAll, stepsOf, traceEvents, type TraceName } from "../__tests__/traces";
import type { ToolPayload } from "./protocol";
import {
  diffHunks,
  diffLines,
  displayPath,
  mergeTool,
  permissionWarnings,
  presentStep,
  unwrapShellCommand,
  type ToolStep,
} from "./steps";

const cwd = "/workspace/acme-web";
const at = "2026-01-01T00:00:00Z";
const view = (step: ToolStep, active = false) => presentStep(step, { cwd, active });
const tool = (payload: Omit<ToolPayload, "toolCallId">) =>
  mergeTool(undefined, { toolCallId: "a", ...payload }, at);

const delta = (data: unknown) => ({
  toolCallId: "a",
  _meta: { terminal_output_delta: data },
});
const output = (payload: Omit<ToolPayload, "toolCallId">) => view(tool(payload)).detail.output;
const text = (value: string) => [
  { type: "content" as const, content: { type: "text", text: value } },
];
const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}`);
const joined = (lines: string[]) => `${lines.join("\n")}\n`;

function traceViews(name: TraceName) {
  return stepsOf(reduceAll(traceEvents(name)))
    .filter((step) => step.type === "tool")
    .map((step) => view(step));
}

describe("recorded traces", () => {
  test("claude steps read as commands, paths, and diffs", () => {
    const [bash, read, edit] = traceViews("claude-explore-and-edit");
    expect(bash).toMatchObject({
      verb: "Ran",
      target: 'cd web && grep -rn "useSession" src/ && find src -name "*.tsx" | head -5',
      durationMs: 200,
      detail: {
        fullCommand: "",
        output:
          "src/hooks/useSession.ts:14:export function useSession()\nsrc/views/Home.tsx\nsrc/views/Detail.tsx",
      },
    });
    expect(read).toMatchObject({ verb: "Read", target: "src/hooks/useSession.ts:1-40" });
    expect(read?.detail.output).not.toContain("```");
    expect(edit).toMatchObject({
      verb: "Edited",
      target: "src/hooks/useSession.ts",
      diffStat: { added: 3, removed: 2 },
      detail: { output: "" },
    });
    expect(edit?.detail.diff).toEqual([
      { type: "removed", text: "export function useSession() {" },
      { type: "removed", text: "  return null;" },
      { type: "added", text: "export function useSession(id: string) {" },
      { type: "added", text: "  const state = loadSession(id);" },
      { type: "added", text: "  return state ?? null;" },
      { type: "context", text: "}" },
    ]);
  });

  test("codex heredocs collapse to one line and keep their output", () => {
    const [heredoc, failed] = traceViews("codex-interleaved-heredoc");
    expect(heredoc).toMatchObject({ target: "python3 - …", exitCode: 0, failed: false });
    expect(heredoc?.detail.output).toBe("line 1\nline 2");
    expect(heredoc?.detail.fullCommand.length).toBeGreaterThan(3584);
    expect(heredoc?.detail.fullCommand).toMatch(/^python3 - <<'PY'\n[\s\S]*\nPY$/);
    expect(failed).toMatchObject({
      target: "pnpm test --filter auth",
      exitCode: 1,
      failed: true,
      detail: { fullCommand: "", output: "FAIL src/auth.test.ts\nExpected 200, received 401" },
    });
  });

  test("antigravity steps keep the command line in monospace and preserve nested output", () => {
    expect(traceViews("antigravity-tools-and-approval")).toMatchObject([
      {
        verb: "Ran",
        target: "go test ./internal/... …",
        exitCode: 0,
        detail: {
          fullCommand: "go test ./internal/...\ngo vet ./...",
          output: "ok  \texample.com/acme/internal/acp\t0.42s",
        },
      },
    ]);
  });
});

describe("merging", () => {
  test("status updates keep what earlier frames established", () => {
    const content = [{ type: "content" as const, content: { type: "text", text: "found" } }];
    const first = tool({ title: "Terminal", kind: "execute", rawInput: {}, content });
    const second = mergeTool(
      first,
      { toolCallId: "a", title: null, rawInput: { command: "ls" }, content: [] },
      at,
    );
    const done = mergeTool(
      second,
      { toolCallId: "a", status: "completed" },
      "2026-01-01T00:00:02Z",
    );
    expect(done).toMatchObject({ kind: "execute", rawInput: { command: "ls" }, content });
    expect(view(done)).toMatchObject({ target: "ls", durationMs: 2000 });
  });

  test("a full terminal snapshot replaces accumulated output", () => {
    const streamed = [delta("one\n"), delta({ data: "two\n" })].reduce(
      (step, payload) => mergeTool(step, payload, at),
      tool({}),
    );
    expect(streamed.terminalOutput).toBe("one\ntwo\n");
    const snapshot = { toolCallId: "a", _meta: { terminal_output: { data: "all" } } };
    expect(mergeTool(streamed, snapshot, at).terminalOutput).toBe("all");
  });
});

describe("commands", () => {
  test.each([
    ["/bin/zsh -lc 'pnpm test'", "pnpm test"],
    ['/usr/bin/env bash -c "echo \\"hi\\" \\\\"', 'echo "hi" \\'],
    [String.raw`bash -lc 'echo '\''hi'\'''`, "echo 'hi'"],
    [`sh -c 'echo '"'"'hi'"'"''`, "echo 'hi'"],
    ["zsh -lc ls", "ls"],
    ["bash -c 'echo $0' name", "'echo $0' name"],
    ["bash script.sh", "bash script.sh"],
  ])("unwraps %s", (command, inner) => {
    expect(unwrapShellCommand(command)).toBe(inner);
  });

  test("long commands stay on one line as monospace commands and fall back to summary only when empty", () => {
    const command = `echo ${"x".repeat(200)}`;
    const long = view(tool({ kind: "execute", rawInput: { command, description: "Print x" } }));
    expect(long.target).toMatch(/^echo x+ …$/);
    expect(long.target.length).toBeLessThanOrEqual(120);
    expect(long.detail.fullCommand).toBe(command);
    const summaryOnly = tool({
      kind: "execute",
      title: "Terminal",
      rawInput: { description: "Print x" },
    });
    expect(view(summaryOnly).target).toBe("Print x");
  });

  test("a placeholder title never becomes the command", () => {
    expect(view(tool({ kind: "execute", title: "Terminal" }), true)).toMatchObject({
      verb: "Running",
      target: "command",
      hasDetail: false,
    });
  });
});

describe("targets", () => {
  test("paths are relative to the working directory", () => {
    expect(displayPath(cwd, cwd)).toBe(".");
    expect(displayPath(`${cwd}/a.ts`, cwd)).toBe("a.ts");
    expect(displayPath(`${cwd}-old/a.ts`, cwd)).toBe(`${cwd}-old/a.ts`);
    expect(displayPath("/a.ts", "")).toBe("/a.ts");
  });

  test.each<[Omit<ToolPayload, "toolCallId">, string]>([
    [{ kind: "read", title: "Read main.go" }, "Read main.go"],
    [{ kind: "read", locations: [{ path: `${cwd}/a.ts`, line: 12 }] }, "Read a.ts:12"],
    [{ kind: "search", title: "Search for useSession" }, "Searched useSession"],
    [{ kind: "search", title: "grep", rawInput: { pattern: "use.*" } }, "Searched use.*"],
    [
      { kind: "fetch", title: "Fetch", rawInput: { url: "https://example.com/a" } },
      "Fetched https://example.com/a",
    ],
    [{ kind: "delete", title: "Delete a.ts" }, "Deleted a.ts"],
    [{ kind: "move", locations: [{ path: `${cwd}/b.ts` }] }, "Moved b.ts"],
    [{ kind: "edit", name: "write_file", title: "Write a.ts" }, "Wrote a.ts"],
    [
      {
        kind: "edit",
        content: [{ type: "diff", path: `${cwd}/n.ts`, oldText: null, newText: "x" }],
      },
      "Wrote n.ts",
    ],
    [{ kind: "other", title: "docs lookup" }, " docs lookup"],
    [{ kind: "think", title: "chaldea: subagent_spawn" }, " chaldea: subagent_spawn"],
    [{ kind: "other", title: "Shell", rawInput: { CommandLine: "make" } }, "Ran make"],
    [{ kind: "other", rawInput: { description: "Look around" } }, " Look around"],
  ])("labels %j", (payload, label) => {
    const { verb, target } = view(tool(payload));
    expect(`${verb} ${target}`).toBe(label);
  });
});

test("a tool that is not a shell command is summarized by its title", () => {
  const sleep = tool({ kind: "other", title: "Sleep 30s" });
  expect(view(sleep)).toMatchObject({ category: "other", icon: "wrench", request: "Use tool" });
  expect(activitySummary([sleep], cwd, { durationMs: 22_000 })).toBe("Sleep 30s · 22s");
  expect(liveActivity({ steps: [sleep], plan: [] }, cwd)).toBe("Sleep 30s");
});

describe("output", () => {
  test("drops boilerplate, echoes, fences, and escape sequences", () => {
    expect(output({ rawOutput: "(Bash completed with no output)" })).toBe("");
    const nothing = "Command exited with code 0.\n\nNo output from the command.";
    expect(output({ rawOutput: { output: nothing } })).toBe("");
    expect(output({ rawInput: { description: "List" }, content: text("List") })).toBe("");
    expect(output({ content: text("```console\n```js\nx\n```\n```") })).toBe("```js\nx\n```");
    expect(output({ content: text("````md\n```\n````") })).toBe("```");
    const red = `${String.fromCharCode(27)}[31mred${String.fromCharCode(27)}[0m`;
    expect(output({ rawOutput: red })).toBe("red");
  });

  test("falls back to the recorded tool response", () => {
    const toolResponse = { stdout: "out", stderr: "err" };
    expect(output({ _meta: { claudeCode: { toolResponse } } })).toBe("out\nerr");
  });

  test("a failed edit explains itself", () => {
    const content = [{ type: "diff" as const, path: "a.ts", oldText: "a", newText: "b" }];
    const failed = tool({ kind: "edit", status: "failed", rawOutput: "No match", content });
    expect(view(failed).detail.output).toBe("No match");
  });
});

describe("diffs", () => {
  test("collapses unmodified lines between distant hunks", () => {
    const before = numbered(30);
    const after = before.with(4, "changed").with(25, "changed too");
    const hunks = diffHunks(diffLines(joined(before), joined(after)));
    expect(hunks.filter(({ type }) => type === "gap")).toEqual([
      { type: "gap", text: "⋯ 14 unmodified lines" },
    ]);
    expect(hunks).toHaveLength(17);
    expect(diffHunks(diffLines("a\n", "a\n"))).toEqual([]);
  });

  test("reconstructs both sides of random edits", () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 16807) % 2147483647;
      return seed % limit;
    };
    for (let round = 0; round < 200; round++) {
      const side = () => Array.from({ length: 1 + random(12) }, () => `v${random(4)}`);
      const [before, after] = [side(), side()];
      const rows = diffLines(joined(before), joined(after));
      const without = (type: string) =>
        rows.filter((row) => row.type !== type).map((row) => row.text);
      expect(without("added")).toEqual(before);
      expect(without("removed")).toEqual(after);
    }
  });

  test("huge rewrites stay bounded", () => {
    const before = numbered(60_000);
    const after = before.map((line) => `${line}!`);
    const rows = diffLines(joined(before), joined(after));
    expect(rows).toHaveLength(120_000);
  });
});

test.each([
  [0, false],
  [2, true],
])("exit code %i of a completed command decides its outcome", (exit_code, failed) => {
  const command = tool({ kind: "execute", status: "completed", rawOutput: { exit_code } });
  expect(view(command)).toMatchObject({ exitCode: exit_code, failed });
});

test("a warning on several options is shown once", () => {
  const warned = { "agy.security.warning": "Runs outside the workspace" };
  expect(
    permissionWarnings([
      { optionId: "once", name: "Allow", _meta: warned },
      { optionId: "always", name: "Always", _meta: warned },
      { optionId: "deny", name: "Deny", _meta: { "agy.security.warning": 1 } },
      { optionId: "other", name: "Other" },
    ]),
  ).toEqual(["Runs outside the workspace"]);
});
