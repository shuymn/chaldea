import { Abi, readInteger, tableFunction, writeInteger, type Manifest } from "./abi";

type Parameters = (number | bigint)[];
type Exports = Record<string, (...parameters: Parameters) => number> & {
  memory: WebAssembly.Memory;
  __indirect_function_table: WebAssembly.Table;
};

export type Grid = { cols: number; rows: number; cellWidth: number; cellHeight: number };

const scratchBytes = 4096;
const deviceAttributes = { conformance: 62, ansiColor: 22, terminalType: 1, firmware: 10 };

const decoder = new TextDecoder();

export type Host = {
  replies: Uint8Array[];
  titleChanged: boolean;
  grid: Grid;
};

export class GhosttyVt {
  readonly abi: Abi;
  readonly version: string;
  readonly exports: Exports;
  readonly scratch: number;
  readonly hosts = new Map<number, Host>();
  readonly #callbacks = new Map<string, number>();
  readonly #slot: number;
  #view: DataView;

  constructor(instance: WebAssembly.Instance) {
    this.exports = instance.exports as Exports;
    this.#view = new DataView(this.exports.memory.buffer);
    const manifest = JSON.parse(this.text(this.call("ghostty_type_json"))) as Manifest;
    this.abi = new Abi(manifest);
    this.version = manifest.library_version;
    this.scratch = this.call("ghostty_wasm_alloc", scratchBytes);
    this.#slot = this.call("ghostty_wasm_alloc_opaque");
    this.#registerCallbacks();
  }

  get view(): DataView {
    if (this.#view.buffer !== this.exports.memory.buffer) {
      this.#view = new DataView(this.exports.memory.buffer);
    }
    return this.#view;
  }

  call(name: string, ...parameters: Parameters): number {
    const target = this.exports[name];
    if (!target) {
      throw new Error(`libghostty-vt does not export ${name}`);
    }
    return target(...parameters);
  }

  check(name: string, ...parameters: Parameters): void {
    const result = this.call(name, ...parameters);
    if (result !== 0) {
      throw new Error(`${name} failed with ${result}`);
    }
  }

  create(name: string, ...parameters: Parameters): number {
    this.check(name, 0, this.#slot, ...parameters);
    return this.call("ghostty_wasm_take_opaque", this.#slot);
  }

  text(pointer: number): string {
    const { view } = this;
    let end = pointer;
    while (view.getUint8(end) !== 0) {
      end++;
    }
    return decoder.decode(this.copy(pointer, end - pointer));
  }

  copy(pointer: number, length: number): Uint8Array {
    return new Uint8Array(this.view.buffer, pointer, length).slice();
  }

  withBytes<T>(bytes: Uint8Array, use: (pointer: number, length: number) => T): T {
    const pointer = this.call("ghostty_wasm_alloc", bytes.length);
    new Uint8Array(this.view.buffer, pointer, bytes.length).set(bytes);
    try {
      return use(pointer, bytes.length);
    } finally {
      this.call("ghostty_wasm_free", pointer, bytes.length);
    }
  }

  collect(encode: (buffer: number, capacity: number, written: number) => number): Uint8Array {
    const written = this.scratch;
    const wordSize = this.abi.sizeOf("pointer");
    const outOfSpace = this.abi.value("GhosttyResult", "OUT_OF_SPACE");
    let capacity = 128;
    for (;;) {
      const buffer = this.call("ghostty_wasm_alloc", capacity);
      const result = encode(buffer, capacity, written);
      const length = readInteger(this.view, written, wordSize);
      const bytes = result === 0 ? this.copy(buffer, length) : null;
      this.call("ghostty_wasm_free", buffer, capacity);
      if (bytes) {
        return bytes;
      }
      if (result !== outOfSpace) {
        throw new Error(`encoding failed with ${result}`);
      }
      capacity = length;
    }
  }

  readScratch(size: number): number {
    return readInteger(this.view, this.scratch, size);
  }

  readField(struct: string, field: string, pointer: number): number {
    const { offset, size } = this.abi.field(struct, field);
    return readInteger(this.view, pointer + offset, size);
  }

  writeField(struct: string, field: string, pointer: number, value: number): void {
    const { offset, size } = this.abi.field(struct, field);
    writeInteger(this.view, pointer + offset, size, value);
  }

  zero(pointer: number, size: number): void {
    new Uint8Array(this.view.buffer, pointer, size).fill(0);
  }

  callback(option: string): number {
    const index = this.#callbacks.get(option);
    if (index === undefined) {
      throw new Error(`no callback is registered for ${option}`);
    }
    return index;
  }

  #register(option: string, callback: string, handler: (...parameters: number[]) => number | void) {
    const type = `GhosttyTerminal${callback}Fn`;
    const target = tableFunction(this.abi.signature(type), handler);
    const { __indirect_function_table: table } = this.exports;
    // WebKit gives a function that fills a grown table the wrong signature.
    const index = table.grow(1);
    table.set(index, target);
    this.#callbacks.set(option, index);
  }

  #registerCallbacks(): void {
    this.#register("WRITE_PTY", "WritePty", (terminal = 0, _userdata, data = 0, length = 0) => {
      this.hosts.get(terminal)?.replies.push(this.copy(data, length));
    });
    this.#register("TITLE_CHANGED", "TitleChanged", (terminal = 0) => {
      const host = this.hosts.get(terminal);
      if (host) {
        host.titleChanged = true;
      }
    });
    this.#register("COLOR_SCHEME", "ColorScheme", (_terminal, _userdata, out = 0) => {
      const dark = this.abi.value("GhosttyColorScheme", "DARK");
      writeInteger(this.view, out, this.abi.sizeOf("GhosttyColorScheme"), dark);
      return 1;
    });
    this.#register("SIZE", "Size", (terminal = 0, _userdata, out = 0) => {
      const grid = this.hosts.get(terminal)?.grid;
      if (!grid) {
        return 0;
      }
      const report = "GhosttySizeReportSize";
      this.writeField(report, "rows", out, grid.rows);
      this.writeField(report, "columns", out, grid.cols);
      this.writeField(report, "cell_width", out, Math.round(grid.cellWidth));
      this.writeField(report, "cell_height", out, Math.round(grid.cellHeight));
      return 1;
    });
    this.#register("DEVICE_ATTRIBUTES", "DeviceAttributes", (_terminal, _userdata, out = 0) => {
      const report = "GhosttyDeviceAttributes";
      const [primary, secondary] = [`${report}Primary`, `${report}Secondary`];
      const primaryAt = out + this.abi.field(report, "primary").offset;
      const secondaryAt = out + this.abi.field(report, "secondary").offset;
      const { conformance, ansiColor, terminalType, firmware } = deviceAttributes;
      this.zero(out, this.abi.sizeOf(report));
      this.writeField(primary, "conformance_level", primaryAt, conformance);
      this.writeField(primary, "num_features", primaryAt, 1);
      const features = primaryAt + this.abi.field(primary, "features").offset;
      writeInteger(this.view, features, this.abi.sizeOf("u16"), ansiColor);
      this.writeField(secondary, "device_type", secondaryAt, terminalType);
      this.writeField(secondary, "firmware_version", secondaryAt, firmware);
      return 1;
    });
  }
}
