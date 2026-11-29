// Test only: the attach client's fakes, shared by its unit tests (attach.test.ts) and the
// key bar's sync integration (ui/cardArrival.test.ts). No page module imports this file.

import type { AttachServerMessage } from "@chaldea/contracts/generated/AttachServerMessage";

import type { AttachSocket } from "./attach";
import type { Emulator, Size } from "./ghostty";

export const THREAD = "00000000-0000-4000-8000-000000000001";
export const LAUNCH = "00000000-0000-4000-8000-0000000000a1";

export class FakeSocket implements AttachSocket {
  binaryType: BinaryType = "blob";
  readyState = 1;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: (string | Uint8Array)[] = [];
  closed = false;
  constructor(readonly url: string) {}
  send(data: string | Uint8Array<ArrayBuffer>): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  msg(m: AttachServerMessage | Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(m) } as MessageEvent);
  }
  bin(s: string): void {
    this.onmessage?.({ data: new TextEncoder().encode(s).buffer } as MessageEvent);
  }
  end(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
  /** The client frames: text frames parsed, binary frames as text. */
  frames(): unknown[] {
    return this.sent.map((d) => (typeof d === "string" ? JSON.parse(d) : { binary: new TextDecoder().decode(d) }));
  }
  inputs(): unknown[] {
    return this.frames().filter((f) => (f as { type?: string }).type !== "resize");
  }
}

export class FakeEmulator implements Emulator {
  readonly calls: string[] = [];
  readonly written: string[] = [];
  proposal: Size | undefined = { cols: 100, rows: 30 };
  data: ((s: string) => void) | null = null;
  resizeListener: (() => void) | null = null;
  /** Runs inside `write`, as ghostty-web answers queries synchronously. */
  duringWrite: ((s: string) => void) | null = null;
  disposed = false;
  write(d: string | Uint8Array): void {
    const s = typeof d === "string" ? d : new TextDecoder().decode(d);
    this.written.push(s);
    this.duringWrite?.(s);
  }
  reset(): void {
    this.calls.push("reset");
  }
  resize(cols: number, rows: number): void {
    this.calls.push(`resize ${cols}x${rows}`);
  }
  proposeSize(): Size | undefined {
    return this.proposal;
  }
  onData(l: (s: string) => void): void {
    this.data = l;
  }
  onContainerResize(l: () => void): void {
    this.resizeListener = l;
  }
  focus(): void {
    this.calls.push("focus");
  }
  /** DECCKM as the emulator holds it. */
  decckm = false;
  appCursor(): boolean {
    return this.decckm;
  }
  recordReplay(): void {}
  compositionResets = 0;
  resetComposition(): void {
    this.compositionResets += 1;
  }
  dispose(): void {
    this.disposed = true;
  }
  /** The human typing (or an IME commit). */
  type(s: string): void {
    this.data?.(s);
  }
}

export const MODES = { bracketed_paste: true, alt_screen: false, show_cursor: true, app_cursor: false, app_keypad: false, kitty_flags: 0 };

export const ATTACHED = (over: Partial<Extract<AttachServerMessage, { type: "attached" }>> = {}): AttachServerMessage => ({
  type: "attached",
  thread_id: THREAD,
  launch_id: LAUNCH,
  cols: 80,
  rows: 24,
  cursor: { row: 1, col: 2, visible: true },
  modes: MODES,
  grid: [["a", "b"]],
  ...over,
});
