export type QrMatrix = readonly (readonly boolean[])[];
type Level = "M" | "L";
type Grid = { dark: boolean[][]; fixed: boolean[][] };

const latestVersion = 20;
const formatBits: Record<Level, number> = { L: 1, M: 0 };
const checkLengths: Record<Level, readonly number[]> = {
  L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28],
  M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26],
};
const blockCounts: Record<Level, readonly number[]> = {
  L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8],
  M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16],
};
const masks: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

const sizeOf = (version: number) => version * 4 + 17;
const bitOf = (value: number, index: number) => ((value >>> index) & 1) !== 0;
const range = (length: number) => Array.from({ length }, (_, index) => index);

function alignmentCenters(version: number): number[] {
  if (version === 1) {
    return [];
  }
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  return [6, ...range(count - 1).map((index) => sizeOf(version) - 7 - (count - 2 - index) * step)];
}

function rawBytes(version: number): number {
  const alignments = Math.floor(version / 7) + 2;
  const modules =
    (16 * version + 128) * version +
    64 -
    (version >= 2 ? (25 * alignments - 10) * alignments - 55 : 0) -
    (version >= 7 ? 36 : 0);
  return Math.floor(modules / 8);
}

const dataBytes = (version: number, level: Level) =>
  rawBytes(version) -
  (checkLengths[level][version - 1] ?? 0) * (blockCounts[level][version - 1] ?? 0);

const headerBits = (version: number) => 4 + (version < 10 ? 8 : 16);

function fit(length: number): { version: number; level: Level } {
  for (const level of ["M", "L"] as const) {
    const version = range(latestVersion)
      .map((index) => index + 1)
      .find((candidate) => headerBits(candidate) + length * 8 <= dataBytes(candidate, level) * 8);
    if (version !== undefined) {
      return { version, level };
    }
  }
  throw new RangeError("the text does not fit in a QR code");
}

function multiply(a: number, b: number): number {
  let product = 0;
  for (let index = 7; index >= 0; index--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d) ^ (((b >>> index) & 1) * a);
  }
  return product;
}

function divisorOf(degree: number): number[] {
  const divisor = [...Array.from({ length: degree - 1 }, () => 0), 1];
  let root = 1;
  for (let step = 0; step < degree; step++) {
    for (let index = 0; index < degree; index++) {
      divisor[index] = multiply(divisor[index] ?? 0, root) ^ (divisor[index + 1] ?? 0);
    }
    root = multiply(root, 2);
  }
  return divisor;
}

function checkBytes(data: readonly number[], divisor: readonly number[]): number[] {
  const remainder = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ (remainder.shift() ?? 0);
    remainder.push(0);
    for (const [index, coefficient] of divisor.entries()) {
      remainder[index] = (remainder[index] ?? 0) ^ multiply(coefficient, factor);
    }
  }
  return remainder;
}

function packed(content: Uint8Array, version: number, level: Level): number[] {
  const capacity = dataBytes(version, level);
  const bits: boolean[] = [];
  const append = (value: number, length: number) => {
    for (let index = length - 1; index >= 0; index--) {
      bits.push(bitOf(value, index));
    }
  };
  append(0b0100, 4);
  append(content.length, headerBits(version) - 4);
  for (const byte of content) {
    append(byte, 8);
  }
  append(0, Math.min(4, capacity * 8 - bits.length));
  append(0, (8 - (bits.length % 8)) % 8);
  for (let index = 0; bits.length < capacity * 8; index++) {
    append(index % 2 === 0 ? 0xec : 0x11, 8);
  }
  return range(capacity).map((index) =>
    bits.slice(index * 8, index * 8 + 8).reduce((byte, bit) => (byte << 1) | Number(bit), 0),
  );
}

function interleaved(data: readonly number[], version: number, level: Level): number[] {
  const count = blockCounts[level][version - 1] ?? 1;
  const divisor = divisorOf(checkLengths[level][version - 1] ?? 0);
  const short = Math.floor(data.length / count);
  const longer = data.length % count;
  let start = 0;
  const blocks = range(count).map((index) => {
    const length = short + (index < count - longer ? 0 : 1);
    const block = data.slice(start, start + length);
    start += length;
    return block;
  });
  const columns = (rows: readonly (readonly number[])[], length: number) =>
    range(length).flatMap((index) => rows.flatMap((row) => row[index] ?? []));
  return [
    ...columns(blocks, short + 1),
    ...columns(
      blocks.map((block) => checkBytes(block, divisor)),
      divisor.length,
    ),
  ];
}

function place(grid: Grid, x: number, y: number, dark: boolean): void {
  const [row, fixed] = [grid.dark[y], grid.fixed[y]];
  if (row && fixed && x >= 0 && x < row.length) {
    row[x] = dark;
    fixed[x] = true;
  }
}

function drawFinder(grid: Grid, centerX: number, centerY: number): void {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      place(grid, centerX + dx, centerY + dy, distance !== 2 && distance !== 4);
    }
  }
}

function drawFormat(grid: Grid, level: Level, mask: number): void {
  const size = grid.dark.length;
  const data = (formatBits[level] << 3) | mask;
  let remainder = data;
  for (let step = 0; step < 10; step++) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  }
  const bits = ((data << 10) | remainder) ^ 0x5412;
  for (let index = 0; index < 15; index++) {
    const dark = bitOf(bits, index);
    const near = index < 6 ? index : index < 8 ? index + 1 : 14 - index;
    if (index < 8) {
      place(grid, 8, near, dark);
      place(grid, size - 1 - index, 8, dark);
    } else {
      place(grid, index === 8 ? 7 : near, 8, dark);
      place(grid, 8, size - 15 + index, dark);
    }
  }
  place(grid, 8, size - 8, true);
}

function drawVersion(grid: Grid, version: number): void {
  if (version < 7) {
    return;
  }
  let remainder = version;
  for (let step = 0; step < 12; step++) {
    remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
  }
  const bits = (version << 12) | remainder;
  for (let index = 0; index < 18; index++) {
    const far = grid.dark.length - 11 + (index % 3);
    const near = Math.floor(index / 3);
    place(grid, far, near, bitOf(bits, index));
    place(grid, near, far, bitOf(bits, index));
  }
}

function patterns(version: number, level: Level): Grid {
  const size = sizeOf(version);
  const blank = () => range(size).map(() => Array.from({ length: size }, () => false));
  const grid = { dark: blank(), fixed: blank() };
  for (let index = 0; index < size; index++) {
    place(grid, 6, index, index % 2 === 0);
    place(grid, index, 6, index % 2 === 0);
  }
  drawFinder(grid, 3, 3);
  drawFinder(grid, size - 4, 3);
  drawFinder(grid, 3, size - 4);
  const centers = alignmentCenters(version);
  const last = size - 7;
  for (const centerX of centers) {
    for (const centerY of centers) {
      const onFinder =
        (centerX === 6 && (centerY === 6 || centerY === last)) ||
        (centerX === last && centerY === 6);
      if (onFinder) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          place(grid, centerX + dx, centerY + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  drawFormat(grid, level, 0);
  drawVersion(grid, version);
  return grid;
}

function drawData(grid: Grid, bytes: readonly number[]): void {
  const size = grid.dark.length;
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const y = upward ? size - 1 - step : step;
      for (const x of [right, right - 1]) {
        const row = grid.dark[y];
        if (row && !grid.fixed[y]?.[x] && index < bytes.length * 8) {
          row[x] = bitOf(bytes[index >>> 3] ?? 0, 7 - (index & 7));
          index++;
        }
      }
    }
  }
}

function masked(grid: Grid, level: Level, mask: number): boolean[][] {
  const dark = grid.dark.map((row, y) =>
    row.map((module, x) => module !== (!grid.fixed[y]?.[x] && (masks[mask]?.(x, y) ?? false))),
  );
  drawFormat({ dark, fixed: grid.fixed }, level, mask);
  return dark;
}

const finderLike = /(?=10111010000|00001011101)/g;

function penalty(rows: readonly (readonly boolean[])[]): number {
  const size = rows.length;
  const columns = range(size).map((x) => rows.map((row) => row[x] ?? false));
  let score = 0;
  for (const line of [...rows, ...columns]) {
    const text = line.map(Number).join("");
    for (const [{ length }] of text.matchAll(/0{5,}|1{5,}/g)) {
      score += length - 2;
    }
    score += [...text.matchAll(finderLike)].length * 40;
  }
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const module = rows[y]?.[x];
      if (
        module === rows[y]?.[x + 1] &&
        module === rows[y + 1]?.[x] &&
        module === rows[y + 1]?.[x + 1]
      ) {
        score += 3;
      }
    }
  }
  const dark = rows.flat().filter(Boolean).length;
  return score + Math.floor(Math.abs(dark / (size * size) - 0.5) * 20) * 10;
}

export function encodeQr(text: string): QrMatrix {
  const content = new TextEncoder().encode(text);
  const { version, level } = fit(content.length);
  const grid = patterns(version, level);
  drawData(grid, interleaved(packed(content, version, level), version, level));
  return masks
    .map((_, mask) => masked(grid, level, mask))
    .map((modules) => ({ modules, score: penalty(modules) }))
    .reduce((best, candidate) => (candidate.score < best.score ? candidate : best)).modules;
}

export function qrPath(matrix: QrMatrix): string {
  return matrix
    .flatMap((row, y) => {
      const text = row.map(Number).join("");
      return [...text.matchAll(/1+/g)].map(
        ({ 0: { length }, index }) => `M${index} ${y}h${length}v1h-${length}z`,
      );
    })
    .join("");
}
