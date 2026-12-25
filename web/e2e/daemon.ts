import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { test as base } from "@playwright/test";

export type Daemon = { url: string; origin: string };

const repositoryRoot = resolve(import.meta.dirname, "../..");

const widget = `<!doctype html>
<link rel="stylesheet" href="../pi.css">
<output></output>
<script>
  document.querySelector("output").textContent = "inline script ran";
</script>`;

export const test = base.extend<object, { daemon: Daemon }>({
  daemon: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument.
    async ({}, use) => {
      const workspace = mkdtempSync(join(tmpdir(), "chaldea-e2e-"));
      try {
        const binary = process.env.CHALDEA_BIN ?? buildDaemon(join(workspace, "chaldea"));
        const dataDir = join(workspace, "data");
        mkdirSync(join(dataDir, "widgets"), { recursive: true });
        writeFileSync(join(dataDir, "widgets", "example.html"), widget);

        const child = spawn(
          binary,
          [
            "--listen",
            "127.0.0.1:0",
            "--data-dir",
            dataDir,
            "--config-dir",
            join(workspace, "config"),
          ],
          { stdio: ["ignore", "pipe", "inherit"] },
        );
        const exited = once(child, "exit");
        let exitCode: unknown;
        try {
          const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
          const { value: url, done } = await lines.next();
          if (done || !/^http:\/\/127\.0\.0\.1:\d+\/_cap_[\da-f]{32}\/$/.test(url)) {
            throw new Error("daemon did not print its capability URL");
          }
          await use({ url, origin: new URL(url).origin });
        } finally {
          child.kill("SIGTERM");
          [exitCode] = await exited;
        }
        if (exitCode !== 0) {
          throw new Error(`daemon exited with ${String(exitCode)}`);
        }
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
    { scope: "worker" },
  ],
});

function buildDaemon(output: string): string {
  execFileSync("go", ["build", "-o", output, "./cmd/chaldea"], {
    cwd: repositoryRoot,
    env: { ...process.env, CGO_ENABLED: "0" },
    stdio: "inherit",
  });
  return output;
}
