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

async function sendCommand(url: string, type: string, payload: object): Promise<void> {
  const response = await fetch(new URL("api/commands", url), {
    method: "POST",
    headers: { Origin: new URL(url).origin },
    body: JSON.stringify({ requestId: crypto.randomUUID(), type, payload }),
  });
  if (response.status !== 202) {
    throw new Error(`${type} was rejected with ${response.status}`);
  }
}

type Bootstrap = { drafts: Record<string, unknown>; preferences: Record<string, unknown> };

function repositoryListing(repositories: Repositories): string[] {
  return ["printf", "%s\\n", ...Object.values(repositories)];
}

async function readBootstrap({ url, origin }: Daemon): Promise<Bootstrap> {
  const endpoint = new URL("ws?since=0", url);
  endpoint.protocol = "ws:";
  const Socket = WebSocket as unknown as new (
    url: URL,
    options: { headers: Record<string, string> },
  ) => WebSocket;
  const socket = new Socket(endpoint, { headers: { Origin: origin } });
  try {
    return await new Promise<Bootstrap>((done, fail) => {
      socket.addEventListener("message", ({ data }) => done(JSON.parse(String(data))), {
        once: true,
      });
      socket.addEventListener("error", () => fail(new Error("bootstrap could not be read")), {
        once: true,
      });
    });
  } finally {
    socket.close();
  }
}

async function resetInterface(daemon: Daemon): Promise<void> {
  const { url, repositories } = daemon;
  const { drafts, preferences } = await readBootstrap(daemon);
  const listing = repositoryListing(repositories);
  const updates = [
    ...Object.keys(drafts).map((key) => sendCommand(url, "draft.save", { key, payload: null })),
    ...Object.keys(preferences)
      .filter((key) => key !== "repositoryCommand")
      .map((key) => sendCommand(url, "preferences.save", { key, value: null })),
  ];
  if (JSON.stringify(preferences.repositoryCommand) !== JSON.stringify(listing)) {
    updates.push(
      sendCommand(url, "preferences.save", { key: "repositoryCommand", value: listing }),
    );
  }
  await Promise.all(updates);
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
      await sendCommand(running.url, "preferences.save", {
        key: "repositoryCommand",
        value: repositoryListing(repositories),
      });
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
  daemon: Daemon;
  isolatedDaemon: Daemon;
};
type WorkerFixtures = { binary: string; sharedDaemon: Daemon };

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
  sharedDaemon: [
    async ({ binary }, use) => {
      await withDaemon(binary, { environment: {}, targets: everywhere }, use);
    },
    { scope: "worker" },
  ],
  daemon: async ({ sharedDaemon }, use) => {
    await resetInterface(sharedDaemon);
    await use(sharedDaemon);
  },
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
