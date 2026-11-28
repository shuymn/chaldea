// FakeCli's report stream (crates/testkit/src/report.rs) on the test side: every FakeCli process
// connects to this listener and writes a hello line, then one JSON event per line. The
// terminal tests read what the CLI received (`input` events) and which `@fake` directives it ran.

import { createServer, type Server, type Socket } from "node:net";

export interface Report {
  readonly event: string;
  readonly [k: string]: unknown;
}

/** One FakeCli process's stream. */
export class Stream {
  readonly events: Report[] = [];
  private rest = "";

  feed(chunk: string): void {
    const lines = (this.rest + chunk).split("\n");
    this.rest = lines.pop() ?? "";
    for (const l of lines) {
      try {
        this.events.push(JSON.parse(l) as Report);
      } catch {
        // A partial last line of a killed process.
      }
    }
  }

  get hello(): Report | undefined {
    return this.events[0];
  }

  /** Every byte the CLI read from its terminal, in order. */
  input(): Buffer {
    return Buffer.concat(
      this.events.filter((e) => e.event === "input").map((e) => Buffer.from(String(e.hex), "hex")),
    );
  }

  /** The `@fake` words the CLI ran, in order; one it did not know or failed to write is marked. */
  directives(): string[] {
    return this.events
      .filter((e) => e.event === "directive")
      .map((e) => (e.known === true && e.ok === true ? String(e.word) : `${String(e.word)} (known ${String(e.known)}, ok ${String(e.ok)})`));
  }
}

export class Reports {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  readonly streams: Stream[] = [];
  port = 0;

  async listen(): Promise<void> {
    const server = createServer((s) => {
      this.sockets.add(s);
      const stream = new Stream();
      this.streams.push(stream);
      s.setEncoding("utf8");
      s.on("data", (d: string) => stream.feed(d));
      s.on("close", () => this.sockets.delete(s));
      s.on("error", () => {});
    });
    this.server = server;
    await new Promise<void>((ok, err) => {
      server.once("error", err);
      server.listen(0, "127.0.0.1", () => {
        const a = server.address();
        this.port = a && typeof a === "object" ? a.port : 0;
        ok();
      });
    });
  }

  /** The first echo CLI to connect whose process is `pid`. */
  echo(pid: unknown): Stream | undefined {
    return this.streams.find((s) => s.hello?.mode === "echo" && s.hello.role === "echo" && s.hello.pid === pid);
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((ok) => server.close(() => ok()));
  }
}
