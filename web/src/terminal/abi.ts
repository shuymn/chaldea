type TypeRef = { type: string; elem?: string | TypeRef; count?: number };
type Bits = Record<string, BitRange & { arms?: Record<string, { bits: Bits }> }>;
type Definition = {
  size: number;
  fields?: Record<string, { offset: number; size: number }>;
  values?: Record<string, number>;
  bits?: Bits;
  keys?: Record<string, TypeRef>;
  params?: TypeRef[];
  return?: TypeRef;
};
export type Manifest = { library_version: string; types: Record<string, Definition> };
export type BitRange = { lsb: number; width: number };
export type Signature = { parameters: number; result: boolean };

const scalarSizes: Record<string, number> = {
  bool: 1,
  u8: 1,
  u16: 2,
  u32: 4,
  i32: 4,
  pointer: 4,
  opaque: 4,
  u64: 8,
};

export function readInteger(view: DataView, pointer: number, size: number): number {
  switch (size) {
    case 1:
      return view.getUint8(pointer);
    case 2:
      return view.getUint16(pointer, true);
    default:
      return view.getUint32(pointer, true);
  }
}

export function writeInteger(view: DataView, pointer: number, size: number, value: number): void {
  switch (size) {
    case 1:
      view.setUint8(pointer, value);
      return;
    case 2:
      view.setUint16(pointer, value, true);
      return;
    default:
      view.setUint32(pointer, value, true);
  }
}

export function extractBits(low: number, high: number, { lsb, width }: BitRange): number {
  const shifted =
    lsb >= 32 ? high >>> (lsb - 32) : lsb === 0 ? low : (low >>> lsb) | (high << (32 - lsb));
  return (width >= 32 ? shifted : shifted & (2 ** width - 1)) >>> 0;
}

export class Abi {
  readonly #types: Manifest["types"];

  constructor(manifest: Manifest) {
    this.#types = manifest.types;
  }

  #definition(name: string): Definition {
    return this.#described(this.#types[name], name);
  }

  #described<T>(value: T | undefined, subject: string): T {
    if (value === undefined) {
      throw new Error(`libghostty-vt does not describe ${subject}`);
    }
    return value;
  }

  sizeOf(type: string): number {
    return scalarSizes[type] ?? this.#definition(type).size;
  }

  #sizeOfReference({ type, elem, count = 0 }: TypeRef): number {
    return type === "array" && elem !== undefined
      ? count * this.#sizeOfReference(typeof elem === "string" ? { type: elem } : elem)
      : this.sizeOf(type);
  }

  field(struct: string, name: string): { offset: number; size: number } {
    return this.#described(this.#definition(struct).fields?.[name], `${struct}.${name}`);
  }

  value(type: string, name: string): number {
    return this.#described(this.#definition(type).values?.[name], `${type}.${name}`);
  }

  values(type: string): Readonly<Record<string, number>> {
    return this.#described(this.#definition(type).values, `${type} values`);
  }

  keySize(type: string, key: string): number {
    return this.#sizeOfReference(
      this.#described(this.#definition(type).keys?.[key], `the type of ${type}.${key}`),
    );
  }

  bits(type: string, name: string): BitRange {
    return this.#described(this.#definition(type).bits?.[name], `${type}.${name}`);
  }

  armBits(type: string, name: string, arm: string, inner: string): BitRange {
    const outer = this.#described(this.#definition(type).bits?.[name], `${type}.${name}`);
    const { lsb, width } = this.#described(outer.arms?.[arm]?.bits[inner], `${type}.${arm}`);
    return { lsb: outer.lsb + lsb, width };
  }

  signature(callback: string): Signature {
    const { params = [], return: result } = this.#definition(callback);
    return { parameters: params.length, result: result?.type !== "void" };
  }
}

type Handler = (...parameters: number[]) => number | void;

const wasmHeader = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const wasmI32 = 0x7f;

function section(id: number, content: readonly number[]): number[] {
  return [id, content.length, ...content];
}

export function tableFunction({ parameters, result }: Signature, handler: Handler): unknown {
  const inputs = Array.from({ length: parameters }, () => wasmI32);
  const outputs = result ? [wasmI32] : [];
  const name = [1, "f".charCodeAt(0)];
  const bytes = new Uint8Array([
    ...wasmHeader,
    ...section(1, [1, 0x60, inputs.length, ...inputs, outputs.length, ...outputs]),
    ...section(2, [1, ...name, ...name, 0, 0]),
    ...section(7, [1, ...name, 0, 0]),
  ]);
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), { f: { f: handler } }).exports.f;
}
