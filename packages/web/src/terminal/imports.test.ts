// `imports.terminal_isolated` (docs/design/t2-terminal.md T2-13, §5 "Screen as state"): the
// terminal modules reach no sync or command state, so attach output cannot change it; and
// the rest of the page reaches the terminal only through `lazy()` (or a type), so first paint
// loads no terminal JS (T2-5).

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "generated" ? [] : sources(p);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** Each import of `file`: its specifier and whether it is type-only. */
function imports(file: string): { spec: string; typeOnly: boolean }[] {
  const text = readFileSync(file, "utf8");
  const out: { spec: string; typeOnly: boolean }[] = [];
  for (const m of text.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)) {
    out.push({ spec: m[2]!, typeOnly: m[1] !== undefined });
  }
  for (const m of text.matchAll(/import\("([^"]+)"\)/g)) out.push({ spec: m[1]!, typeOnly: false });
  return out;
}

const TERMINAL = join(SRC, "terminal");

describe("imports.terminal_isolated", () => {
  test("the terminal modules import no sync, command, or credential state", () => {
    const allowed = (spec: string) =>
      spec === "react" ||
      spec === "ghostty-web" ||
      spec === "ghostty-web/ghostty-vt.wasm?url" ||
      spec === "@chaldea/contracts" ||
      spec.startsWith("@chaldea/contracts/generated/") ||
      spec === "../http" ||
      // W2's pure Enter decision, for the IME guard.
      spec === "../ui/keys" ||
      spec.startsWith("./");
    const files = sources(TERMINAL);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      for (const { spec } of imports(f)) {
        expect(allowed(spec), `${relative(SRC, f)} imports ${spec}`).toBe(true);
      }
    }
  });

  test("outside the terminal, only lazy() or a type import reaches it", () => {
    const lazies: string[] = [];
    for (const f of sources(SRC).filter((f) => !f.startsWith(TERMINAL))) {
      const text = readFileSync(f, "utf8");
      for (const { spec, typeOnly } of imports(f)) {
        if (!spec.includes("terminal/")) continue;
        const lazy = text.includes(`lazy(() => import("${spec}"))`);
        expect(typeOnly || lazy, `${relative(SRC, f)} imports ${spec} statically`).toBe(true);
        if (lazy) lazies.push(spec);
      }
    }
    expect(lazies).toEqual(["../terminal/TerminalView"]);
  });
});
