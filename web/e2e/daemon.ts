import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { test as base } from "@playwright/test";

type Environment = Record<string, string>;
type Repositories = { app: string; library: string; webapp: string; server: string };

type ToolServer = { url: string; headers: { name: string; value: string }[] };

export type Daemon = {
  readonly url: string;
  readonly origin: string;
  readonly repositories: Repositories;
  tools(acpSessionId: string): ToolServer | undefined;
  restart(environment?: Environment): Promise<void>;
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
type Targets = Record<string, { hosts?: string[] }>;
const everywhere: Targets = { "claude-fixture": {}, "custom-agent": {} };

function createRepositories(root: string): Repositories {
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

type Process = { url: string; stop: () => Promise<void> };

async function launch(command: string[], environment: Environment): Promise<Process> {
  const [binary = "", ...args] = command;
  const child = spawn(binary, args, {
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const stop = async () => {
    child.kill("SIGTERM");
    const [exitCode] = await exited;
    if (exitCode !== 0) {
      throw new Error(`daemon exited with ${String(exitCode)}`);
    }
  };
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const { value: url, done } = await lines.next();
  if (done || !/^http:\/\/127\.0\.0\.1:\d+\/_cap_[\da-f]{32}\/$/.test(url)) {
    child.kill("SIGKILL");
    throw new Error("daemon did not print its capability URL");
  }
  return { url, stop };
}

type Settings = { environment: Environment; targets: Targets; server?: object | null };

async function withDaemon(
  binary: string,
  { environment, targets, server }: Settings,
  use: (daemon: Daemon) => Promise<void>,
): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), "chaldea-e2e-"));
  try {
    const dataDir = join(workspace, "data");
    mkdirSync(join(dataDir, "widgets"), { recursive: true });
    writeFileSync(join(dataDir, "widgets", "example.html"), widget);
    const repositories = createRepositories(join(workspace, "repositories"));
    const toolsDir = join(workspace, "tools");
    mkdirSync(toolsDir);
    const configDir = join(workspace, "config");
    mkdirSync(configDir);
    writeFileSync(
      join(configDir, "targets.json"),
      JSON.stringify(
        Object.fromEntries(
          Object.entries(targets).map(([id, limits]) => [
            id,
            { ...agent, env: { FAKE_AGENT_TOOLS: toolsDir }, ...limits },
          ]),
        ),
      ),
    );

    if (server) {
      writeFileSync(join(configDir, "server.json"), JSON.stringify(server));
    }
    const homeDir = join(workspace, "home");
    mkdirSync(homeDir);
    const baseEnvironment: Environment = {
      HOME: homeDir,
      SHELL: "/bin/sh",
      PS1: "$ ",
      LC_ALL: "en_US.UTF-8",
    };
    const flags = ["--listen", "127.0.0.1:0", "--data-dir", dataDir, "--config-dir", configDir];
    const command = [binary, ...flags];
    let running = await launch(command, { ...baseEnvironment, ...environment });
    try {
      const listing = ["printf", "%s\\n", ...Object.values(repositories)];
      await savePreference(running.url, "repositoryCommand", listing);
      await use({
        get url() {
          return running.url;
        },
        get origin() {
          return new URL(running.url).origin;
        },
        repositories,
        tools: (acpSessionId) => {
          const path = join(toolsDir, acpSessionId);
          const servers: ({ name: string } & ToolServer)[] =
            acpSessionId !== "" && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
          return servers.find(({ name }) => name === "chaldea");
        },
        restart: async (next = {}) => {
          await running.stop();
          running = await launch(command, { ...baseEnvironment, ...environment, ...next });
        },
      });
    } finally {
      await running.stop();
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

type TestFixtures = {
  agentEnvironment: Environment;
  targets: Targets;
  server: object | null;
  isolatedDaemon: Daemon;
};
type WorkerFixtures = { binary: string; daemon: Daemon };

export const test = base.extend<TestFixtures, WorkerFixtures>({
  binary: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument.
    async ({}, use) => {
      const directory = mkdtempSync(join(tmpdir(), "chaldea-e2e-bin-"));
      try {
        await use(process.env.CHALDEA_BIN ?? buildDaemon(join(directory, "chaldea")));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    { scope: "worker" },
  ],
  daemon: [
    async ({ binary }, use) => {
      await withDaemon(binary, { environment: {}, targets: everywhere }, use);
    },
    { scope: "worker" },
  ],
  agentEnvironment: [{}, { option: true }],
  targets: [everywhere, { option: true }],
  server: [null, { option: true }],
  isolatedDaemon: async ({ binary, agentEnvironment, targets, server }, use) => {
    await withDaemon(binary, { environment: agentEnvironment, targets, server }, use);
  },
});

function buildDaemon(output: string): string {
  execFileSync("go", ["build", "-o", output, "./cmd/chaldea"], {
    cwd: repositoryRoot,
    env: { ...process.env, CGO_ENABLED: "0" },
    stdio: "inherit",
  });
  return output;
}
