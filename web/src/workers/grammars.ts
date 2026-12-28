import { shikiHighlighter, type CodeHighlighter } from "@earendil-works/elanor-code-themes/shiki";
import { createHighlighterCore, type LanguageInput } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";

const grammars = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  zig: () => import("shiki/langs/zig.mjs"),
  moonbit: () => import("shiki/langs/moonbit.mjs"),
  roc: () => import("./roc"),
  bash: () => import("shiki/langs/bash.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
} satisfies Record<string, LanguageInput>;

export type Grammar = keyof typeof grammars;

export const aliases: Readonly<Record<string, Grammar>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  golang: "go",
  rs: "rust",
  py: "python",
  kt: "kotlin",
  kts: "kotlin",
  zon: "zig",
  mbt: "moonbit",
  mbti: "moonbit",
  mbtx: "moonbit",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  zsh: "bash",
  yml: "yaml",
  md: "markdown",
  htm: "html",
  patch: "diff",
  ndjson: "json",
  svg: "html",
  xml: "html",
  vue: "html",
  scss: "css",
};

export const languages = Object.keys(grammars) as readonly Grammar[];

const tokenize = shikiHighlighter(
  async () => ({
    createHighlighter: async (options) => {
      const core = await createHighlighterCore({
        ...options,
        engine: createOnigurumaEngine(() => import("shiki/wasm")),
      });
      return {
        loadLanguage: (language: Grammar) => core.loadLanguage(grammars[language]),
        codeToTokens: core.codeToTokens,
      };
    },
  }),
  languages,
);

export const highlight: CodeHighlighter = async (code, language) => {
  const name = language.toLowerCase();
  const lines = await tokenize(code, aliases[name] ?? name).catch(() => null);
  return (
    lines?.map((line) =>
      line.map(({ content, color }) => (color === undefined ? { content } : { content, color })),
    ) ?? null
  );
};
