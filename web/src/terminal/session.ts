import type { FindEngine } from "../find/finder";
import type { Frame } from "./frame";
import type { GhosttyVt, Grid } from "./ghostty-vt";
import type { SearchView } from "./search";
import { GhosttyTerminal, type Effects, type KeyInput, type TerminalColors } from "./terminal";

export type TerminalView = {
  frame: Frame;
  found: SearchView | null;
  title: string;
  exitCode: number | null;
};
export type TerminalSessionOptions = {
  grid: Grid;
  colors: TerminalColors;
  onUnseenOutput: () => void;
};
type Control = { type: "replayed" } | { type: "exit"; exitCode: number | null };

const shortestRetry = 250;
const longestRetry = 5000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function streamUrl(terminalId: string): string {
  const url = new URL(
    `./ws/pty?terminal=${encodeURIComponent(terminalId)}`,
    window.location.href.split("#")[0],
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export class TerminalSession {
  readonly #terminalId: string;
  readonly #terminal: GhosttyTerminal;
  readonly #onUnseenOutput: () => void;
  readonly #listeners = new Set<() => void>();
  #view: TerminalView;
  #socket: WebSocket | undefined;
  #size: Grid | null = null;
  #outgoing: (Uint8Array | string)[] = [];
  #replaying = true;
  #visible = false;
  #unseen = false;
  #disposed = false;
  #drawing: number | undefined;
  #retryDelay = shortestRetry;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    vt: GhosttyVt,
    terminalId: string,
    { grid, colors, onUnseenOutput }: TerminalSessionOptions,
  ) {
    this.#onUnseenOutput = onUnseenOutput;
    this.#terminalId = terminalId;
    this.#terminal = new GhosttyTerminal(vt, grid, colors);
    this.#view = { frame: this.#terminal.frame(), found: null, title: "", exitCode: null };
    this.#connect();
  }

  readonly find: FindEngine = {
    search: (query) => {
      this.#terminal.find(query);
      this.#show();
    },
    step: (direction) => {
      this.#terminal.stepFind(direction);
      this.#show();
    },
    close: () => {
      if (!this.#disposed) {
        this.#terminal.find("");
        this.#show();
      }
    },
  };

  readonly getView = (): TerminalView => this.#view;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  setVisible(visible: boolean): void {
    this.#visible = visible;
    this.#unseen = false;
    this.#draw();
  }

  resize(grid: Grid): void {
    const { cols, rows, cellWidth } = this.#size ?? {};
    if (cols === grid.cols && rows === grid.rows && cellWidth === grid.cellWidth) {
      return;
    }
    this.#size = grid;
    for (const report of this.#settle(this.#terminal.resize(grid))) {
      this.#send(report);
    }
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#sendSize();
    }
    this.#draw();
  }

  scrollBy(rows: number): void {
    this.#terminal.scrollBy(rows);
    this.#draw();
  }

  pressKey(input: KeyInput): boolean {
    const bytes = this.#terminal.encodeKey(input);
    this.#input(bytes);
    return bytes.length > 0;
  }

  insertText(text: string): void {
    this.#input(encoder.encode(text));
  }

  paste(text: string): void {
    this.#input(this.#terminal.encodePaste(text));
  }

  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#retryTimer);
    if (this.#drawing !== undefined) {
      cancelAnimationFrame(this.#drawing);
    }
    this.#socket?.close();
    this.#terminal.dispose();
  }

  #input(bytes: Uint8Array): void {
    if (bytes.length > 0) {
      this.#terminal.scrollToEnd();
      this.#send(bytes);
      this.#draw();
    }
  }

  #send(content: Uint8Array | string): void {
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(content as Uint8Array<ArrayBuffer> | string);
    } else if (this.#socket?.readyState === WebSocket.CONNECTING) {
      this.#outgoing.push(content);
    }
  }

  #sendSize(): void {
    if (this.#size) {
      const { cols, rows } = this.#size;
      this.#send(JSON.stringify({ type: "resize", cols, rows }));
    }
  }

  #connect(): void {
    const socket = new WebSocket(streamUrl(this.#terminalId));
    socket.binaryType = "arraybuffer";
    this.#socket = socket;
    socket.addEventListener("open", () => {
      this.#retryDelay = shortestRetry;
      this.#replaying = true;
      this.#terminal.reset();
      this.#sendSize();
      for (const content of this.#outgoing.splice(0)) {
        this.#send(content);
      }
    });
    socket.addEventListener("message", ({ data }: MessageEvent<ArrayBuffer | string>) => {
      if (this.#disposed) {
        return;
      }
      if (typeof data === "string") {
        this.#receiveControl(JSON.parse(data) as Control);
      } else {
        this.#receiveOutput(new Uint8Array(data));
      }
    });
    socket.addEventListener("close", () => {
      if (!this.#disposed && this.#view.exitCode === null) {
        this.#retryTimer = setTimeout(() => this.#connect(), this.#retryDelay);
        this.#retryDelay = Math.min(this.#retryDelay * 2, longestRetry);
      }
    });
  }

  #receiveControl(control: Control): void {
    if (control.type === "replayed") {
      this.#replaying = false;
    } else {
      this.#update({ exitCode: control.exitCode ?? 0 });
    }
  }

  #receiveOutput(bytes: Uint8Array): void {
    for (const reply of this.#settle(this.#terminal.write(bytes))) {
      this.#send(JSON.stringify({ type: "reply", data: decoder.decode(reply) }));
    }
    if (!this.#visible && !this.#replaying && !this.#unseen) {
      this.#unseen = true;
      this.#onUnseenOutput();
    }
    this.#draw();
  }

  #settle({ replies, title }: Effects): Uint8Array[] {
    if (title !== null) {
      this.#update({ title });
    }
    return this.#replaying ? [] : replies;
  }

  #draw(): void {
    if (this.#visible) {
      this.#drawing ??= requestAnimationFrame(() => {
        this.#drawing = undefined;
        this.#show();
      });
    }
  }

  #show(): void {
    this.#update({ frame: this.#terminal.frame(), found: this.#terminal.found() });
  }

  #update(changes: Partial<TerminalView>): void {
    this.#view = { ...this.#view, ...changes };
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
