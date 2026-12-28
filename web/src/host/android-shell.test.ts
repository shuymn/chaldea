import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";

import { afterEach, expect, test, vi } from "vitest";

import { exposeBack, hostBridge } from "./bridge";

const script = readFileSync(
  resolve(import.meta.dirname, "../../../android/app/src/main/res/raw/host.js"),
  "utf8",
)
  .replace("__KEY__", JSON.stringify("launch-key"))
  .replace("__HOST_NAME__", JSON.stringify('work"station'));

type Native = { settle: (id: number, succeeded: boolean, value: string) => void };
type Request = { key: string; type: string; id?: number };

function inject(top = true) {
  const requests: Request[] = [];
  const window: Record<string, unknown> = {
    chaldeaPort: { postMessage: (message: string) => requests.push(JSON.parse(message)) },
  };
  window.top = top ? window : {};
  runInNewContext(script, { window });
  vi.stubGlobal("window", window);
  const native = () => window as { host: { receive: Native } };
  return {
    requests,
    settle: (...outcome: Parameters<Native["settle"]>) => native().host.receive.settle(...outcome),
  };
}

afterEach(() => vi.unstubAllGlobals());

test("the Android shell fulfils the host contract", async () => {
  const { requests, settle } = inject();
  const { host } = window;
  expect(host).toMatchObject({ androidShell: true, pairedHost: 'work"station' });

  const stop = exposeBack(() => true);
  expect(host?.receive?.back?.()).toBe(true);
  const [read, copied] = [hostBridge().readClipboardText(), hostBridge().copyText("text")];
  settle(1, true, "pasted\n");
  settle(2, true, "");
  await expect(read).resolves.toBe("pasted\n");
  await expect(copied).resolves.toBeUndefined();
  const refused = hostBridge().readClipboardText();
  settle(3, false, "");
  await expect(refused).rejects.toThrow("The clipboard is not available");
  stop();
  expect(host?.receive?.back).toBeUndefined();

  host?.setCanGoBack?.(true);
  host?.daemonConnected?.();
  host?.daemonDisconnected?.();
  host?.disconnect?.();
  expect(requests).toEqual([
    { key: "launch-key", type: "readClipboardText", id: 1 },
    { key: "launch-key", type: "copyText", id: 2, text: "text" },
    { key: "launch-key", type: "readClipboardText", id: 3 },
    { key: "launch-key", type: "setCanGoBack", canGoBack: true },
    { key: "launch-key", type: "daemonConnected" },
    { key: "launch-key", type: "daemonDisconnected" },
    { key: "launch-key", type: "disconnect" },
  ]);
});

test("frames inside the page get no host", () => {
  inject(false);
  expect(window.host).toBeUndefined();
});
