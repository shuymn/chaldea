import type { CodeLines } from "@earendil-works/elanor-code-themes/shiki";
import { highlighterEngine } from "@earendil-works/elanor-markdown/engines";

import type { HighlightRequest, HighlightResponse } from "./protocol";

function workerHighlighter(worker: Worker) {
  const waiting = new Map<number, (lines: CodeLines | null) => void>();
  let nextId = 0;
  const abandon = () => {
    for (const resolve of waiting.values()) {
      resolve(null);
    }
    waiting.clear();
  };
  worker.addEventListener("message", ({ data }: MessageEvent<HighlightResponse>) => {
    waiting.get(data.id)?.(data.lines);
    waiting.delete(data.id);
  });
  worker.addEventListener("error", abandon);
  return (code: string, language: string): Promise<CodeLines | null> =>
    new Promise((resolve) => {
      const request: HighlightRequest = { id: nextId++, code, language };
      waiting.set(request.id, resolve);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- workers take no target origin.
      worker.postMessage(request);
    });
}

let shared: ReturnType<typeof workerHighlighter> | undefined;

export const highlightCode: ReturnType<typeof workerHighlighter> = (code, language) => {
  shared ??= workerHighlighter(
    new Worker(new URL("./highlight.worker.ts", import.meta.url), { type: "module" }),
  );
  return shared(code, language);
};

export const createHighlighterEngine = () => highlighterEngine(highlightCode);
