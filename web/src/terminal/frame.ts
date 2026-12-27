import { extractBits, readInteger, writeInteger } from "./abi";
import type { GhosttyVt } from "./ghostty-vt";
import { linkPlainUrls, safeLink } from "./links";

export type Rgb = readonly [red: number, green: number, blue: number];
export type Underline = "none" | "single" | "double" | "curly" | "dotted" | "dashed";
export type CellStyle = {
  foreground: string | null;
  background: string | null;
  underlineColor: string | null;
  underline: Underline;
  bold: boolean;
  italic: boolean;
  faint: boolean;
  blink: boolean;
  invisible: boolean;
  strikethrough: boolean;
  overline: boolean;
};
export type Run = {
  text: string;
  cells: number;
  fixed: boolean;
  style: CellStyle | null;
  href: string | null;
};
export type Row = { id: string; wrapped: boolean; runs: readonly Run[] };
export type CursorShape = "bar" | "block" | "underline";
export type Cursor = { x: number; y: number; cells: number; text: string; shape: CursorShape };
export type Frame = {
  rows: readonly Row[];
  cursor: Cursor | null;
  foreground: string;
  background: string;
};

type Cell = Run;
type Colors = { foreground: Rgb; background: Rgb; palette: readonly Rgb[] };

const underlines = ["none", "single", "double", "curly", "dotted", "dashed"] as const;
const decoder = new TextDecoder();
const colorCss = ([red, green, blue]: Rgb) => `rgb(${red} ${green} ${blue})`;

function mergesWithNeighbours(codepoint: number): boolean {
  return codepoint >= 0x20 && codepoint <= 0x7e;
}

function isBlank({ text, style, href }: Cell): boolean {
  return style === null && href === null && text === " ";
}

function mergeCells(cells: readonly Cell[]): Run[] {
  const runs: Run[] = [];
  let styleKey = "";
  for (const cell of cells) {
    const key = JSON.stringify([cell.style, cell.href]);
    const last = runs.at(-1);
    if (last && !last.fixed && !cell.fixed && key === styleKey) {
      last.text += cell.text;
      last.cells += cell.cells;
    } else {
      runs.push({ ...cell });
    }
    styleKey = key;
  }
  return runs;
}

export class FrameReader {
  readonly #vt: GhosttyVt;
  readonly #terminal: number;
  readonly #state: number;
  readonly #rowIterator: number;
  readonly #cells: number;
  readonly #slot: number;
  readonly #output: number;
  readonly #bits;
  readonly #tags;
  readonly #widths;
  readonly #colorTags;
  readonly #underlines: ReadonlyMap<number, Underline>;
  readonly #shapes: ReadonlyMap<number, CursorShape>;
  #known = new Map<string, { content: string; row: Row }>();

  constructor(vt: GhosttyVt, terminal: number) {
    const { abi } = vt;
    this.#vt = vt;
    this.#terminal = terminal;
    this.#state = vt.create("ghostty_render_state_new");
    this.#rowIterator = vt.create("ghostty_render_state_row_iterator_new");
    this.#cells = vt.create("ghostty_render_state_row_cells_new");
    this.#slot = vt.call("ghostty_wasm_alloc_opaque");
    this.#output = vt.scratch;
    const content = (arm: string, inner: string) =>
      abi.armBits("GhosttyCell", "content", arm, inner);
    this.#bits = {
      tag: abi.bits("GhosttyCell", "content_tag"),
      codepoint: content("CODEPOINT", "codepoint"),
      palette: content("BG_COLOR_PALETTE", "index"),
      red: content("BG_COLOR_RGB", "r"),
      green: content("BG_COLOR_RGB", "g"),
      blue: content("BG_COLOR_RGB", "b"),
      styleId: abi.bits("GhosttyCell", "style_id"),
      wide: abi.bits("GhosttyCell", "wide"),
      hyperlink: abi.bits("GhosttyCell", "hyperlink"),
    };
    this.#tags = {
      grapheme: abi.value("GhosttyCellContentTag", "CODEPOINT_GRAPHEME"),
      palette: abi.value("GhosttyCellContentTag", "BG_COLOR_PALETTE"),
      rgb: abi.value("GhosttyCellContentTag", "BG_COLOR_RGB"),
    };
    this.#widths = {
      wide: abi.value("GhosttyCellWide", "WIDE"),
      tail: abi.value("GhosttyCellWide", "SPACER_TAIL"),
      head: abi.value("GhosttyCellWide", "SPACER_HEAD"),
    };
    this.#colorTags = {
      palette: abi.value("GhosttyStyleColorTag", "PALETTE"),
      rgb: abi.value("GhosttyStyleColorTag", "RGB"),
    };
    this.#underlines = new Map(
      underlines.map((name) => [abi.value("GhosttySgrUnderline", name.toUpperCase()), name]),
    );
    this.#shapes = new Map([
      [abi.value("GhosttyCursorStyle", "BAR"), "bar"],
      [abi.value("GhosttyCursorStyle", "UNDERLINE"), "underline"],
    ]);
  }

  read(): Frame {
    const vt = this.#vt;
    vt.check("ghostty_render_state_update", this.#state, this.#terminal);
    const colors = this.#readColors();
    const rows = this.#readRows(colors);
    const cursor = this.#readCursor(rows);
    return {
      rows,
      cursor,
      foreground: colorCss(colors.foreground),
      background: colorCss(colors.background),
    };
  }

  dispose(): void {
    const vt = this.#vt;
    vt.call("ghostty_wasm_free_opaque", this.#slot);
    vt.call("ghostty_render_state_row_cells_free", this.#cells);
    vt.call("ghostty_render_state_row_iterator_free", this.#rowIterator);
    vt.call("ghostty_render_state_free", this.#state);
  }

  #readState(struct: string, key: string): void {
    const vt = this.#vt;
    vt.writeField(struct, "size", this.#output, vt.abi.sizeOf(struct));
    const kind = vt.abi.value("GhosttyRenderStateData", key);
    vt.check("ghostty_render_state_get", this.#state, kind, this.#output);
  }

  #rgb(pointer: number): Rgb {
    const { view } = this.#vt;
    return [view.getUint8(pointer), view.getUint8(pointer + 1), view.getUint8(pointer + 2)];
  }

  #readColors(): Colors {
    const { abi } = this.#vt;
    const struct = "GhosttyRenderStateColors";
    this.#readState(struct, "COLORS");
    const at = (field: string) => this.#output + abi.field(struct, field).offset;
    const stride = abi.sizeOf("GhosttyColorRgb");
    const palette = at("palette");
    return {
      foreground: this.#rgb(at("foreground")),
      background: this.#rgb(at("background")),
      palette: Array.from({ length: 256 }, (_, index) => this.#rgb(palette + index * stride)),
    };
  }

  #readRows(colors: Colors): Row[] {
    const vt = this.#vt;
    const { view } = vt;
    writeInteger(view, this.#slot, vt.abi.sizeOf("pointer"), this.#rowIterator);
    const iterator = vt.abi.value("GhosttyRenderStateData", "ROW_ITERATOR");
    vt.check("ghostty_render_state_get", this.#state, iterator, this.#slot);
    const read: { identity: string; wrapped: boolean; cells: Cell[] }[] = [];
    while (vt.call("ghostty_render_state_row_iterator_next", this.#rowIterator) !== 0) {
      const identity = this.#readRowId();
      const wrapped = this.#isWrapped();
      read.push({ identity, wrapped, cells: this.#readCells(colors, read.length) });
    }
    linkPlainUrls(read);
    const known = new Map<string, { content: string; row: Row }>();
    const rows: Row[] = [];
    for (const { identity, wrapped, cells } of read) {
      const id = known.has(identity) ? `${identity}:${rows.length}` : identity;
      if (!wrapped) {
        cells.length = cells.findLastIndex((cell) => !isBlank(cell)) + 1;
      }
      const runs = mergeCells(cells);
      const content = JSON.stringify([wrapped, runs]);
      const previous = this.#known.get(id);
      const row = previous?.content === content ? previous.row : { id, wrapped, runs };
      known.set(id, { content, row });
      rows.push(row);
    }
    this.#known = known;
    return rows;
  }

  #readRow(key: string, output: number): void {
    const vt = this.#vt;
    const kind = vt.abi.value("GhosttyRenderStateRowData", key);
    vt.check("ghostty_render_state_row_get", this.#rowIterator, kind, output);
  }

  #readRowId(): string {
    this.#readRow("ID", this.#output);
    const { view } = this.#vt;
    const words = this.#vt.abi.sizeOf("GhosttyRenderStateRowId") / 4;
    return Array.from({ length: words }, (_, index) =>
      view.getUint32(this.#output + index * 4, true).toString(36),
    ).join("-");
  }

  #isWrapped(): boolean {
    const vt = this.#vt;
    this.#readRow("RAW", this.#output);
    const row = vt.view.getBigUint64(this.#output, true);
    const wrap = vt.abi.value("GhosttyRowData", "WRAP");
    vt.check("ghostty_row_get", row, wrap, this.#output);
    return vt.view.getUint8(this.#output) !== 0;
  }

  #readCells(colors: Colors, y: number): Cell[] {
    const vt = this.#vt;
    this.#readRow("CELLS_RAW", this.#output);
    const pointer = vt.readField("GhosttyCellsView", "ptr", this.#output);
    const length = vt.readField("GhosttyCellsView", "len", this.#output);
    writeInteger(vt.view, this.#slot, vt.abi.sizeOf("pointer"), this.#cells);
    this.#readRow("CELLS", this.#slot);
    const stride = vt.abi.sizeOf("GhosttyCell");
    const cells: Cell[] = [];
    let styleId = 0;
    let style: CellStyle | null = null;
    for (let x = 0; x < length; x++) {
      const at = pointer + x * stride;
      const low = readInteger(vt.view, at, 4);
      const high = readInteger(vt.view, at + 4, 4);
      const width = extractBits(low, high, this.#bits.wide);
      if (width === this.#widths.tail) {
        continue;
      }
      const id = extractBits(low, high, this.#bits.styleId);
      if (id !== styleId) {
        styleId = id;
        style = id === 0 ? null : this.#readStyle(x, colors);
      }
      const cell = this.#readCell(x, low, high, colors);
      cells.push({
        text: width === this.#widths.head ? "" : cell.text,
        cells: width === this.#widths.wide ? 2 : 1,
        fixed: cell.fixed || width === this.#widths.wide || width === this.#widths.head,
        style: cell.background === null ? style : { ...plainStyle, background: cell.background },
        href: extractBits(low, high, this.#bits.hyperlink) === 0 ? null : this.#readLink(x, y),
      });
    }
    return cells;
  }

  #readLink(x: number, y: number): string | null {
    const vt = this.#vt;
    const { abi } = vt;
    const reference = this.#output + abi.sizeOf("pointer");
    const point = reference + abi.sizeOf("GhosttyGridRef");
    const at = point + abi.field("GhosttyPoint", "value").offset;
    vt.writeField("GhosttyPoint", "tag", point, abi.value("GhosttyPointTag", "VIEWPORT"));
    vt.writeField("GhosttyPointCoordinate", "x", at, x);
    vt.writeField("GhosttyPointCoordinate", "y", at, y);
    vt.check("ghostty_terminal_grid_ref", this.#terminal, point, reference);
    const uri = vt.collect((buffer, capacity, written) =>
      vt.call("ghostty_grid_ref_hyperlink_uri", reference, buffer, capacity, written),
    );
    return safeLink(decoder.decode(uri));
  }

  #readCell(x: number, low: number, high: number, { palette }: Colors) {
    const bits = this.#bits;
    const tag = extractBits(low, high, bits.tag);
    if (tag === this.#tags.palette) {
      const color = palette[extractBits(low, high, bits.palette)];
      return { text: " ", fixed: false, background: color ? colorCss(color) : null };
    }
    if (tag === this.#tags.rgb) {
      const color = [bits.red, bits.green, bits.blue].map((range) => extractBits(low, high, range));
      return { text: " ", fixed: false, background: colorCss(color as unknown as Rgb) };
    }
    if (tag === this.#tags.grapheme) {
      return { text: this.#readGrapheme(x), fixed: true, background: null };
    }
    const codepoint = extractBits(low, high, bits.codepoint);
    return {
      text: codepoint === 0 ? " " : String.fromCodePoint(codepoint),
      fixed: codepoint !== 0 && !mergesWithNeighbours(codepoint),
      background: null,
    };
  }

  #readCellData(x: number, key: string, output: number): number {
    const vt = this.#vt;
    vt.check("ghostty_render_state_row_cells_select", this.#cells, x);
    const kind = vt.abi.value("GhosttyRenderStateRowCellsData", key);
    return vt.call("ghostty_render_state_row_cells_get", this.#cells, kind, output);
  }

  #readGrapheme(x: number): string {
    const vt = this.#vt;
    const request = this.#output;
    const bytes = vt.collect((buffer, capacity, written) => {
      vt.writeField("GhosttyBuffer", "ptr", request, buffer);
      vt.writeField("GhosttyBuffer", "cap", request, capacity);
      vt.writeField("GhosttyBuffer", "len", request, 0);
      const result = this.#readCellData(x, "GRAPHEMES_UTF8", request);
      const length = vt.readField("GhosttyBuffer", "len", request);
      writeInteger(vt.view, written, vt.abi.sizeOf("pointer"), length);
      return result;
    });
    return decoder.decode(bytes);
  }

  #readStyle(x: number, colors: Colors): CellStyle {
    const vt = this.#vt;
    const { abi } = vt;
    if (this.#readCellData(x, "STYLE", this.#output) !== 0) {
      return plainStyle;
    }
    const color = (field: string): Rgb | null => {
      const at = this.#output + abi.field("GhosttyStyle", field).offset;
      const tag = vt.readField("GhosttyStyleColor", "tag", at);
      const value = at + abi.field("GhosttyStyleColor", "value").offset;
      if (tag === this.#colorTags.palette) {
        return colors.palette[vt.view.getUint8(value)] ?? null;
      }
      return tag === this.#colorTags.rgb ? this.#rgb(value) : null;
    };
    const packed = vt.readField("GhosttyStyle", "flags", this.#output);
    const flag = (name: string) => extractBits(packed, 0, abi.bits("GhosttyStyleFlags", name));
    const foreground = color("fg_color");
    const background = color("bg_color");
    const underlineColor = color("underline_color");
    const inverse = flag("inverse") !== 0;
    const [front, back] = inverse
      ? [background ?? colors.background, foreground ?? colors.foreground]
      : [foreground, background];
    return {
      foreground: front && colorCss(front),
      background: back && colorCss(back),
      underlineColor: underlineColor && colorCss(underlineColor),
      underline: this.#underlines.get(flag("underline")) ?? "single",
      bold: flag("bold") !== 0,
      italic: flag("italic") !== 0,
      faint: flag("faint") !== 0,
      blink: flag("blink") !== 0,
      invisible: flag("invisible") !== 0,
      strikethrough: flag("strikethrough") !== 0,
      overline: flag("overline") !== 0,
    };
  }

  #readCursor(rows: readonly Row[]): Cursor | null {
    const vt = this.#vt;
    const struct = "GhosttyRenderStateCursor";
    this.#readState(struct, "CURSOR");
    const read = (field: string) => vt.readField(struct, field, this.#output);
    if (read("viewport_has_value") === 0 || read("visible") === 0) {
      return null;
    }
    const y = read("viewport_y");
    const x = read("viewport_x") - read("wide_tail");
    const { text, cells } = cellAt(rows[y]?.runs ?? [], x);
    return { x, y, cells, text, shape: this.#shapes.get(read("visual_style")) ?? "block" };
  }
}

const plainStyle: CellStyle = {
  foreground: null,
  background: null,
  underlineColor: null,
  underline: "none",
  bold: false,
  italic: false,
  faint: false,
  blink: false,
  invisible: false,
  strikethrough: false,
  overline: false,
};

function cellAt(runs: readonly Run[], x: number): { text: string; cells: number } {
  let start = 0;
  for (const { text, cells, fixed } of runs) {
    if (x < start + cells) {
      return fixed ? { text, cells } : { text: text[x - start] ?? " ", cells: 1 };
    }
    start += cells;
  }
  return { text: " ", cells: 1 };
}
