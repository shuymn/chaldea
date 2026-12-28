import { highlight, languages } from "./grammars";
import type { HighlightRequest, HighlightResponse } from "./protocol";

const warmupDelay = 150;
const yieldInterval = 16;

let activeRequests = 0;

const isBusy = () => activeRequests > 0;

const pause = (duration: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, duration);
  });

async function respond({ id, code, language }: HighlightRequest): Promise<void> {
  activeRequests++;
  const lines = await highlight(code, language);
  activeRequests--;
  const response: HighlightResponse = { id, lines };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- workers take no target origin.
  self.postMessage(response);
}

self.addEventListener("message", ({ data }: MessageEvent<HighlightRequest>) => void respond(data));

async function warm(): Promise<void> {
  await pause(warmupDelay);
  for (const language of languages) {
    while (isBusy()) {
      await pause(yieldInterval);
    }
    await highlight("", language);
    await pause(0);
  }
}

void warm();
