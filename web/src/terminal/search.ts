import { writeInteger } from "./abi";
import type { GhosttyVt } from "./ghostty-vt";

export type CellSpan = { x: number; y: number; cells: number; current: boolean };
export type SearchView = { count: number; index: number; spans: readonly CellSpan[] };
type Point = { x: number; y: number };

const encoder = new TextEncoder();

export class GhosttySearch {
  readonly #vt: GhosttyVt;
  readonly #terminal: number;
  readonly #handle: number;
  #buffer = 0;
  #capacity = 0;

  constructor(vt: GhosttyVt, terminal: number) {
    this.#vt = vt;
    this.#terminal = terminal;
    this.#handle = vt.create("ghostty_search_new", terminal);
    const { abi, view, scratch } = vt;
    const scroll = abi.value("GhosttySearchScroll", "IF_NEEDED");
    writeInteger(view, scratch, abi.keySize("GhosttySearchOption", "SELECT_SCROLL"), scroll);
    this.#set("SELECT_SCROLL");
  }

  find(needle: string): void {
    const { scratch } = this.#vt;
    this.#vt.withBytes(encoder.encode(needle), (pointer, length) => {
      this.#vt.writeField("GhosttyString", "ptr", scratch, pointer);
      this.#vt.writeField("GhosttyString", "len", scratch, length);
      this.#set("NEEDLE");
    });
    this.#vt.check("ghostty_search_run", this.#handle);
    this.older();
  }

  update(): void {
    this.#vt.check("ghostty_search_feed", this.#handle);
    this.#vt.check("ghostty_search_run", this.#handle);
  }

  older(): void {
    this.#vt.call("ghostty_search_select_next", this.#handle);
  }

  newer(): void {
    this.#vt.call("ghostty_search_select_prev", this.#handle);
  }

  view(cols: number, rows: number): SearchView {
    const count = this.#number("TOTAL_MATCHES") ?? 0;
    const selected = this.#number("SELECTED_INDEX");
    return {
      count,
      index: selected === null ? 0 : count - selected,
      spans: count === 0 ? [] : this.#spans(cols, rows),
    };
  }

  dispose(): void {
    this.#release();
    this.#vt.call("ghostty_search_free", this.#handle);
  }

  #set(option: string): void {
    const key = this.#vt.abi.value("GhosttySearchOption", option);
    this.#vt.check("ghostty_search_set", this.#handle, key, this.#vt.scratch);
  }

  #get(data: string): number {
    const { abi, scratch } = this.#vt;
    const key = abi.value("GhosttySearchData", data);
    return this.#vt.call("ghostty_search_get", this.#handle, key, scratch);
  }

  #number(data: string): number | null {
    return this.#get(data) === 0
      ? this.#vt.readScratch(this.#vt.abi.keySize("GhosttySearchData", data))
      : null;
  }

  #release(): void {
    if (this.#capacity > 0) {
      this.#vt.call("ghostty_wasm_free", this.#buffer, this.#bytes(this.#capacity));
      this.#capacity = 0;
    }
  }

  #bytes(capacity: number): number {
    return capacity * this.#vt.abi.sizeOf("GhosttySelection");
  }

  #readMatches(): number {
    const struct = "GhosttySelectionBuffer";
    const { scratch } = this.#vt;
    for (;;) {
      this.#vt.writeField(struct, "ptr", scratch, this.#capacity > 0 ? this.#buffer : 0);
      this.#vt.writeField(struct, "cap", scratch, this.#capacity);
      this.#vt.writeField(struct, "len", scratch, 0);
      const result = this.#get("VIEWPORT_MATCHES");
      const length = this.#vt.readField(struct, "len", scratch);
      if (result === 0) {
        return length;
      }
      if (length <= this.#capacity) {
        return 0;
      }
      this.#release();
      this.#buffer = this.#vt.call("ghostty_wasm_alloc", this.#bytes(length));
      this.#capacity = length;
    }
  }

  #spans(cols: number, rows: number): CellSpan[] {
    const { abi } = this.#vt;
    const length = this.#readMatches();
    const selected = this.#get("SELECTED_MATCH") === 0 ? this.#place(this.#vt.scratch) : null;
    const end = abi.field("GhosttySelection", "end").offset;
    return Array.from({ length }, (_, index) => this.#buffer + this.#bytes(index)).flatMap(
      (match) => {
        const from = this.#viewportPoint(match, rows);
        const to = this.#viewportPoint(match + end, rows);
        if (!from && !to) {
          return [];
        }
        const first = from ?? { x: 0, y: 0 };
        const last = to ?? { x: cols - 1, y: rows - 1 };
        const current = selected !== null && this.#place(match) === selected;
        return Array.from({ length: last.y - first.y + 1 }, (_, row) => {
          const y = first.y + row;
          const x = row === 0 ? first.x : 0;
          const lastX = y === last.y ? last.x : cols - 1;
          return { x, y, cells: lastX - x + 1, current };
        });
      },
    );
  }

  #place(selection: number): string {
    const read = (field: string) => this.#vt.readField("GhosttyGridRef", field, selection);
    return [read("node"), read("x"), read("y")].join();
  }

  #viewportPoint(reference: number, rows: number): Point | null {
    const { abi, scratch } = this.#vt;
    const point = scratch + abi.sizeOf("GhosttySelection");
    const tag = abi.value("GhosttyPointTag", "VIEWPORT");
    const result = this.#vt.call(
      "ghostty_terminal_point_from_grid_ref",
      this.#terminal,
      reference,
      tag,
      point,
    );
    const y = this.#vt.readField("GhosttyPointCoordinate", "y", point);
    return result === 0 && y < rows
      ? { x: this.#vt.readField("GhosttyPointCoordinate", "x", point), y }
      : null;
  }
}
