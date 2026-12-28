import { describe, expect, test } from "vitest";

import { fileCategory } from "../state/files";
import { aliases, highlight, languages } from "./grammars";

const role = (name: string) => `var(--semantic-color-text-code-${name})`;

const tokenColor = (
  lines: Awaited<ReturnType<typeof highlight>>,
  target: string,
): string | undefined => lines?.flat().find(({ content }) => content === target)?.color;

const languageNames = new Set<string>([
  "typescript",
  "javascript",
  "golang",
  "rust",
  "python",
  "kotlin",
  "moonbit",
  "shell",
  "shellscript",
]);

describe("grammar registry", () => {
  test("aliases point only to distinct canonical grammars", () => {
    const canonical = new Set<string>(languages);
    for (const [alias, target] of Object.entries(aliases)) {
      expect(canonical.has(alias)).toBe(false);
      expect(canonical.has(target)).toBe(true);
    }
  });

  test("every highlighted file extension is recognized as a known file category", () => {
    const extensions = [...languages, ...Object.keys(aliases)].filter(
      (name) => !languageNames.has(name),
    );
    const unclassified = extensions.filter((ext) => fileCategory(`sample.${ext}`) === "file");
    expect(unclassified).toEqual([]);
  });

  test("every registered grammar loads and unknown languages return null", async () => {
    for (const language of languages) {
      expect(await highlight("x", language)).not.toBeNull();
    }
    expect(await highlight("x", "unknown-lang")).toBeNull();
  });
});

describe("zig highlighting", () => {
  test("highlights zig source and zon manifests", async () => {
    const zig = await highlight(
      'const std = @import("std");\npub fn add(a: u32) u32 {\n    return a + 42;\n}',
      "zig",
    );
    expect(tokenColor(zig, "const")).toBe(role("keyword"));
    expect(tokenColor(zig, "@import")).toBe(role("function"));
    expect(tokenColor(zig, '"std"')).toBe(role("string"));
    expect(tokenColor(zig, "add")).toBe(role("function"));
    expect(tokenColor(zig, "u32")).toBe(role("keyword"));
    expect(tokenColor(zig, "42")).toBe(role("number"));

    const zonSample = '.{\n    .minimum_zig_version = "0.14.0",\n    . fingerprint = 0x1234,\n}';
    expect(await highlight(zonSample, "zon")).toEqual(await highlight(zonSample, "zig"));
  });
});

describe("moonbit highlighting", () => {
  test("highlights moonbit across moonbit, mbt, mbti, and mbtx", async () => {
    const code = [
      "/// doc comment",
      "pub fn eval(input : String) -> Result[Int, String] {",
      '  match input { "ok" => Ok(42); _ => Err("bad") }',
      "}",
    ].join("\n");
    const lines = await highlight(code, "moonbit");
    expect(tokenColor(lines, "pub")).toBe(role("keyword"));
    expect(tokenColor(lines, "fn")).toBe(role("keyword"));
    expect(tokenColor(lines, "eval")).toBe(role("function"));
    expect(tokenColor(lines, "String")).toBe(role("type"));
    expect(tokenColor(lines, "match")).toBe(role("keyword"));
    expect(tokenColor(lines, "Ok")).toBe(role("type"));
    expect(tokenColor(lines, "42")).toBe(role("number"));

    for (const alias of ["mbt", "mbti", "mbtx", "MBT"]) {
      expect(await highlight(code, alias)).toEqual(lines);
    }
  });
});

describe("roc 0.1.0 highlighting", () => {
  test("highlights roc 0.1.0 declarations, types, control flow, and operators", async () => {
    const code = [
      "#!/usr/bin/env roc",
      'import "../../README.md" as readme : Str',
      "## Doc comment",
      "ServerConfig := { host : Str, port : U16 ?? 8080, timeout_ms ?: U64 }",
      "Secret :: { key : Str }",
      "sum_list : List(U64) -> Try(U64, [Empty]) where [a.to_str : a -> Str]",
      "sum_list = |items| {",
      "  var $var = 42.U64",
      "  for item in items {",
      "    if item == 0x5 and Bool.True {",
      "      $var = $var + item",
      "      break",
      "    } else {",
      "      return Err(Empty)",
      "    }",
      "  }",
      "  match config.?timeout_ms {",
      "    Ok(ms) => Ok($var + ms + tup.1)",
      '    Err(_) => crash "unreachable"',
      "  }",
      "}",
      "effect_demo! : Str => {}",
      "effect_demo! = |msg| echo!(msg |> Str.trim())",
      "todo = |_x| ...",
    ].join("\n");

    const lines = await highlight(code, "ROC");
    expect(lines).not.toBeNull();
    expect(lines?.[0]?.[0]?.color).toBe(role("comment"));
    expect(lines?.[2]?.[0]?.color).toBe(role("comment"));

    for (const keyword of [
      "import",
      "as",
      "var",
      "for",
      "in",
      "if",
      "and",
      "break",
      "else",
      "return",
      "match",
      "crash",
      "where",
    ]) {
      expect(tokenColor(lines, keyword)).toBe(role("keyword"));
    }

    for (const fn of ["sum_list", "effect_demo!", "echo!", "trim"]) {
      expect(tokenColor(lines, fn)).toBe(role("function"));
    }

    for (const typeOrTag of [
      "ServerConfig",
      "Secret",
      "Str",
      "U16",
      "U64",
      "List",
      "Try",
      "Ok",
      "Err",
      "Empty",
    ]) {
      expect(tokenColor(lines, typeOrTag)).toBe(role("type"));
    }

    expect(tokenColor(lines, "$var")).toBe(role("variable"));
    expect(tokenColor(lines, "timeout_ms")).toBe(role("variable"));
    expect(tokenColor(lines, "42")).toBe(role("number"));
    expect(tokenColor(lines, "0x5")).toBe(role("number"));
    expect(tokenColor(lines, "1")).toBe(role("number"));

    for (const operator of [":=", "::", "->", "=>", "??", "|>", "..."]) {
      expect(tokenColor(lines, operator)).toBe(role("punctuation"));
    }
  });

  test("highlights roc 0.1.0 string escapes, nested interpolation, multiline strings, and chars", async () => {
    const code = [
      'msg = "hi \\u(00A0) \\${literal} ${{ a: 1 }.a} tail"',
      "multi = \\\\line ${x + 1}",
      'triple = """quote "kept" ${y}',
      "ch = '\\u(00A0)'",
      "record = { cb: |a| match a { A => 1, B => 2 } }",
    ].join("\n");

    const lines = await highlight(code, "roc");
    expect(tokenColor(lines, "\\u(00A0)")).toBe(role("number"));
    expect(tokenColor(lines, "\\$")).toBe(role("number"));
    expect(tokenColor(lines, "{literal} ")).toBe(role("string"));
    expect(tokenColor(lines, "a")).toBe(role("variable"));
    expect(tokenColor(lines, "1")).toBe(role("number"));
    expect(tokenColor(lines, ' tail"')).toBe(role("string"));
    expect(tokenColor(lines, "x")).toBe(role("variable"));
    expect(tokenColor(lines, '"""quote "kept" ')).toBe(role("string"));
    expect(tokenColor(lines, "y")).toBe(role("variable"));
    expect(tokenColor(lines, "cb")).toBe(role("variable"));
    expect(tokenColor(lines, "match")).toBe(role("keyword"));
  });
});
