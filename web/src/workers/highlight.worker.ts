import { shikiHighlighter } from "@earendil-works/elanor-code-themes/shiki";
import { createHighlighterCore, type LanguageInput } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";

import type { HighlightRequest, HighlightResponse } from "./protocol";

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
  bash: () => import("shiki/langs/bash.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
} satisfies Record<string, LanguageInput>;

type Grammar = keyof typeof grammars;

const aliases: Record<string, Grammar> = {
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
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  zsh: "bash",
  yml: "yaml",
  md: "markdown",
  htm: "html",
  patch: "diff",
};

const languages = Object.keys(grammars) as Grammar[];

const highlight = shikiHighlighter(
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

async function respond({ id, code, language }: HighlightRequest): Promise<void> {
  const name = language.toLowerCase();
  const lines = await highlight(code, aliases[name] ?? name).catch(() => null);
  const response: HighlightResponse = {
    id,
    lines: lines?.map((line) => line.map(({ content, color }) => ({ content, color }))) ?? null,
  };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- workers take no target origin.
  self.postMessage(response);
}

self.addEventListener("message", ({ data }: MessageEvent<HighlightRequest>) => void respond(data));

for (const language of languages) {
  highlight("", language).catch(() => undefined);
}
