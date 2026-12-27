import { writeInteger } from "./abi";
import { FrameReader, type Frame, type Rgb } from "./frame";
import type { GhosttyVt, Grid, Host } from "./ghostty-vt";
import { GhosttySearch, type SearchView } from "./search";

export type TerminalColors = {
  foreground: Rgb;
  background: Rgb;
  cursor: Rgb;
  ansi: readonly Rgb[];
};
export type Effects = { replies: Uint8Array[]; title: string | null };
export type KeyInput = Pick<
  KeyboardEvent,
  "key" | "code" | "altKey" | "ctrlKey" | "shiftKey" | "repeat"
>;

export const scrollbackLines = 10_000;

const unboundedBytes = 0xffffffff;
const privateModes = { bracketedPaste: 2004, graphemeCluster: 2027 };
const modifiers = { shift: 1, ctrl: 2, alt: 4 };
const controlAliases: Record<string, string> = { "[": "ESCAPE", i: "TAB", m: "ENTER" };
const effects = ["WRITE_PTY", "TITLE_CHANGED", "SIZE", "COLOR_SCHEME", "DEVICE_ATTRIBUTES"];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function keyName({ code, key }: KeyInput): string {
  return (code || key)
    .replace(/^Key(?=[A-Z]$)/, "")
    .replaceAll(/([a-z])([A-Z\d])/g, "$1_$2")
    .toUpperCase();
}

function unshiftedText({ code, key }: KeyInput): string {
  const named = /^(?:Key([A-Z])|Digit(\d))$/.exec(code);
  return (named?.[1] ?? named?.[2] ?? key).toLowerCase();
}

export class GhosttyTerminal {
  readonly #vt: GhosttyVt;
  readonly #handle: number;
  readonly #keyEncoder: number;
  readonly #keyEvent: number;
  readonly #reader: FrameReader;
  readonly #host: Host;
  #search: GhosttySearch | null = null;
  #searched = false;

  constructor(vt: GhosttyVt, grid: Grid, colors: TerminalColors) {
    this.#vt = vt;
    this.#handle = vt.create("ghostty_terminal_new", grid.cols, grid.rows);
    this.#keyEncoder = vt.create("ghostty_key_encoder_new");
    this.#keyEvent = vt.create("ghostty_key_event_new");
    this.#reader = new FrameReader(vt, this.#handle);
    this.#host = { replies: [], titleChanged: false, grid };
    vt.hosts.set(this.#handle, this.#host);

    this.#setNumber("SCROLLBACK_MAX_BYTES", unboundedBytes);
    this.#setNumber("SCROLLBACK_MAX_LINES", scrollbackLines);
    this.#writeMode(privateModes.graphemeCluster, true);
    this.#set("MODE_DEFAULT", vt.scratch);
    for (const effect of effects) {
      this.#set(effect, vt.callback(effect));
    }
    this.#setColor("COLOR_FOREGROUND", colors.foreground);
    this.#setColor("COLOR_BACKGROUND", colors.background);
    this.#setColor("COLOR_CURSOR", colors.cursor);
    this.#setAnsiPalette(colors.ansi);
    this.resize(grid);
  }

  get grid(): Grid {
    return this.#host.grid;
  }

  get scrollbackRows(): number {
    return this.#getNumber("SCROLLBACK_ROWS");
  }

  write(bytes: Uint8Array): Effects {
    this.#vt.withBytes(bytes, (pointer, length) =>
      this.#vt.call("ghostty_terminal_vt_write", this.#handle, pointer, length),
    );
    this.#searched = false;
    return this.#takeEffects();
  }

  resize(grid: Grid): Effects {
    this.#host.grid = grid;
    const { cols, rows, cellWidth, cellHeight } = grid;
    this.#vt.check(
      "ghostty_terminal_resize",
      this.#handle,
      cols,
      rows,
      Math.round(cellWidth),
      Math.round(cellHeight),
    );
    this.#searched = false;
    return this.#takeEffects();
  }

  reset(): void {
    this.#vt.call("ghostty_terminal_reset", this.#handle);
    this.#searched = false;
    this.#takeEffects();
  }

  scrollBy(rows: number): void {
    this.#scroll("DELTA", rows);
  }

  scrollToEnd(): void {
    this.#scroll("BOTTOM", 0);
  }

  find(needle: string): void {
    if (needle === "") {
      this.#search?.dispose();
      this.#search = null;
      return;
    }
    this.#search ??= new GhosttySearch(this.#vt, this.#handle);
    this.#search.find(needle);
    this.#searched = false;
  }

  stepFind(direction: 1 | -1): void {
    this.#refreshSearch();
    if (direction === 1) {
      this.#search?.newer();
    } else {
      this.#search?.older();
    }
    this.#searched = false;
  }

  found(): SearchView | null {
    this.#refreshSearch();
    return this.#search?.view(this.grid.cols, this.grid.rows) ?? null;
  }

  #refreshSearch(): void {
    if (this.#search && !this.#searched) {
      this.#search.update();
      this.#searched = true;
    }
  }

  frame(): Frame {
    return this.#reader.read();
  }

  encodeKey(input: KeyInput): Uint8Array {
    const { abi, scratch } = this.#vt;
    const { altKey, ctrlKey, shiftKey, repeat, key } = input;
    const base = [...key].length === 1 ? unshiftedText(input) : "";
    const alias =
      ctrlKey && !altKey && !shiftKey && this.#getNumber("KITTY_KEYBOARD_FLAGS") === 0
        ? controlAliases[base]
        : undefined;
    const text = alias === undefined && base !== "" ? key : "";
    const mods = Number(shiftKey) * modifiers.shift + Number(ctrlKey) * modifiers.ctrl;
    const composed = altKey && text.toLowerCase() !== base;
    const set = (property: string, value: number) =>
      this.#vt.call(`ghostty_key_event_set_${property}`, this.#keyEvent, value);

    set("action", abi.value("GhosttyKeyAction", repeat ? "REPEAT" : "PRESS"));
    set("key", abi.values("GhosttyKey")[alias ?? keyName(input)] ?? 0);
    set("mods", alias === undefined ? mods + Number(altKey) * modifiers.alt : 0);
    set("consumed_mods", composed ? modifiers.alt : 0);
    set("unshifted_codepoint", alias === undefined ? (base.codePointAt(0) ?? 0) : 0);
    this.#vt.call("ghostty_key_encoder_set_from_terminal", this.#keyEncoder, this.#handle);
    return this.#vt.withBytes(encoder.encode(text), (pointer, length) => {
      this.#vt.writeField("GhosttyString", "ptr", scratch, pointer);
      this.#vt.writeField("GhosttyString", "len", scratch, length);
      set("utf8", scratch);
      return this.#vt.collect((buffer, capacity, written) =>
        this.#vt.call(
          "ghostty_key_encoder_encode",
          this.#keyEncoder,
          this.#keyEvent,
          buffer,
          capacity,
          written,
        ),
      );
    });
  }

  encodePaste(text: string): Uint8Array {
    const bracketed = Number(this.#readMode(privateModes.bracketedPaste));
    return this.#vt.withBytes(encoder.encode(text), (pointer, length) =>
      this.#vt.collect((buffer, capacity, written) =>
        this.#vt.call(
          "ghostty_paste_encode",
          pointer,
          length,
          bracketed,
          buffer,
          capacity,
          written,
        ),
      ),
    );
  }

  dispose(): void {
    const vt = this.#vt;
    this.#search?.dispose();
    vt.hosts.delete(this.#handle);
    this.#reader.dispose();
    vt.call("ghostty_key_event_free", this.#keyEvent);
    vt.call("ghostty_key_encoder_free", this.#keyEncoder);
    vt.call("ghostty_terminal_free", this.#handle);
  }

  #takeEffects(): Effects {
    const { replies, titleChanged } = this.#host;
    this.#host.replies = [];
    this.#host.titleChanged = false;
    return { replies, title: titleChanged ? this.#readTitle() : null };
  }

  #readTitle(): string {
    const vt = this.#vt;
    this.#get("TITLE");
    const pointer = vt.readField("GhosttyString", "ptr", vt.scratch);
    const length = vt.readField("GhosttyString", "len", vt.scratch);
    return decoder.decode(vt.copy(pointer, length));
  }

  #set(option: string, value: number): void {
    const key = this.#vt.abi.value("GhosttyTerminalOption", option);
    this.#vt.check("ghostty_terminal_set", this.#handle, key, value);
  }

  #setNumber(option: string, value: number): void {
    const { abi, view, scratch } = this.#vt;
    writeInteger(view, scratch, abi.keySize("GhosttyTerminalOption", option), value);
    this.#set(option, scratch);
  }

  #setColor(option: string, color: Rgb): void {
    this.#writeColor(this.#vt.scratch, color);
    this.#set(option, this.#vt.scratch);
  }

  #writeColor(pointer: number, [red, green, blue]: Rgb): void {
    this.#vt.writeField("GhosttyColorRgb", "r", pointer, red);
    this.#vt.writeField("GhosttyColorRgb", "g", pointer, green);
    this.#vt.writeField("GhosttyColorRgb", "b", pointer, blue);
  }

  #setAnsiPalette(ansi: readonly Rgb[]): void {
    const { abi, scratch } = this.#vt;
    this.#get("COLOR_PALETTE_DEFAULT");
    const stride = abi.sizeOf("GhosttyColorRgb");
    for (const [index, color] of ansi.entries()) {
      this.#writeColor(scratch + index * stride, color);
    }
    this.#set("COLOR_PALETTE", scratch);
  }

  #get(data: string): void {
    const key = this.#vt.abi.value("GhosttyTerminalData", data);
    this.#vt.check("ghostty_terminal_get", this.#handle, key, this.#vt.scratch);
  }

  #getNumber(data: string): number {
    this.#get(data);
    return this.#vt.readScratch(this.#vt.abi.keySize("GhosttyTerminalData", data));
  }

  #writeMode(mode: number, value: boolean): void {
    const { scratch } = this.#vt;
    this.#vt.writeField("GhosttyTerminalModeConfig", "mode", scratch, mode);
    this.#vt.writeField("GhosttyTerminalModeConfig", "value", scratch, Number(value));
  }

  #readMode(mode: number): boolean {
    this.#writeMode(mode, false);
    this.#get("MODE");
    return this.#vt.readField("GhosttyTerminalModeConfig", "value", this.#vt.scratch) !== 0;
  }

  #scroll(tag: string, delta: number): void {
    const { abi, scratch } = this.#vt;
    const struct = "GhosttyTerminalScrollViewport";
    this.#vt.zero(scratch, abi.sizeOf(struct));
    this.#vt.writeField(struct, "tag", scratch, abi.value(`${struct}Tag`, tag));
    const union = scratch + abi.field(struct, "value").offset;
    this.#vt.writeField(`${struct}Value`, "delta", union, delta);
    this.#vt.call("ghostty_terminal_scroll_viewport", this.#handle, scratch);
    this.#searched = false;
  }
}
