import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { test as base } from "@playwright/test";

export type Daemon = {
  url: string;
  origin: string;
  repositories: { app: string; library: string; webapp: string; server: string };
};

const repositoryRoot = resolve(import.meta.dirname, "../..");

const widget = `<!doctype html>
<link rel="stylesheet" href="../pi.css">
<output></output>
<script>
  document.querySelector("output").textContent = "inline script ran";
</script>`;

const agent = {
  command: process.execPath,
  args: [resolve(import.meta.dirname, "fake-agent.ts")],
};
const targets = { "claude-fixture": agent, "custom-agent": agent };

function createRepositories(root: string): Daemon["repositories"] {
  const repositories = {
    app: join(root, "demo-app"),
    library: join(root, "demo-library"),
    webapp: join(root, "acme", "webapp"),
    server: join(root, "acme", "api-server"),
  };
  const identity = ["-c", "user.name=Example", "-c", "user.email=example@example.com"];
  for (const path of Object.values(repositories)) {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", path, ...identity, ...args], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      });
    mkdirSync(path, { recursive: true });
    git("init", "--quiet", "--initial-branch=main");
    git("commit", "--quiet", "--allow-empty", "--message=Initial commit");
  }
  const divider = join(root, "demo-app-divider");
  execFileSync("git", ["worktree", "add", "--quiet", "-b", "feature/divider", divider], {
    cwd: repositories.app,
  });
  return repositories;
}

async function savePreference(url: string, key: string, value: unknown): Promise<void> {
  const response = await fetch(new URL("api/commands", url), {
    method: "POST",
    headers: { Origin: new URL(url).origin },
    body: JSON.stringify({
      requestId: crypto.randomUUID(),
      type: "preferences.save",
      payload: { key, value },
    }),
  });
  if (response.status !== 202) {
    throw new Error(`preference was rejected with ${response.status}`);
  }
}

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

        const repositories = createRepositories(join(workspace, "repositories"));
        const configDir = join(workspace, "config");
        mkdirSync(configDir);
        writeFileSync(join(configDir, "targets.json"), JSON.stringify(targets));

        const child = spawn(
          binary,
          ["--listen", "127.0.0.1:0", "--data-dir", dataDir, "--config-dir", configDir],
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
          const { origin } = new URL(url);
          await savePreference(url, "repositoryCommand", [
            "printf",
            "%s\\n",
            ...Object.values(repositories),
          ]);
          await use({ url, origin, repositories });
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
