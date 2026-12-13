/*
 * A QR code for the link `siren login` and `siren signup` print, so a
 * person at a terminal with no browser, such as an SSH session, points a
 * phone at the screen and opens the approval page there. Nothing is typed
 * or pasted between the two devices.
 *
 * The encoder is written here because the package takes no dependency. It
 * covers what a link needs and no more: byte mode, error correction level
 * M, versions 1 to 10 (up to 213 bytes). The rules are ISO/IEC 18004:2015.
 */

/** The largest version the encoder makes. Version 10 at level M holds 213 bytes. */
const MAX_VERSION = 10;

/** Error correction codewords in each block at level M, by version. */
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];

/** Error correction blocks at level M, by version. */
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

/** The format bits' name for level M. */
const LEVEL_M = 0;

/** The light modules a scanner needs around the code, on each side. */
export const QUIET_ZONE = 4;

/** A QR code as rows of modules, true for dark. It carries no quiet zone. */
export type QrModules = readonly (readonly boolean[])[];

/**
 * The QR code for `text`, or null when the text is longer than the encoder
 * takes. `mask` picks one of the eight mask patterns, for tests, and the
 * pattern with the lowest penalty is used when it is left out.
 */
export function qrCode(text: string, mask?: number): QrModules | null {
  const data = [...new TextEncoder().encode(text)];
  const version = versionFor(data.length);
  if (version === null) return null;
  const codewords = interleaved(dataCodewords(data, version), version);
  const base = new Grid(version);
  base.drawFunctionPatterns();
  base.drawCodewords(codewords);
  let best: Grid | null = null;
  let lowest = Infinity;
  for (let pattern = 0; pattern < 8; pattern++) {
    if (mask !== undefined && pattern !== mask) continue;
    const grid = base.copy();
    grid.applyMask(pattern);
    grid.drawFormat(pattern);
    const penalty = grid.penalty();
    if (penalty < lowest) {
      lowest = penalty;
      best = grid;
    }
  }
  return best === null ? null : best.rows();
}

/**
 * The lines that draw `modules` in a terminal, two rows of modules to a
 * line with half-block characters, inside the quiet zone. Each line sets
 * both colors itself, black on white, so the code reads the same on a dark
 * terminal and a light one.
 */
export function qrLines(modules: QrModules): string[] {
  const size = modules.length + QUIET_ZONE * 2;
  const dark = (row: number, column: number): boolean => modules[row - QUIET_ZONE]?.[column - QUIET_ZONE] === true;
  const lines: string[] = [];
  for (let row = 0; row < size; row += 2) {
    let line = '';
    for (let column = 0; column < size; column++) {
      const top = dark(row, column);
      const bottom = dark(row + 1, column);
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    // Black on white in the 256-color set, which every terminal that draws color has.
    lines.push(`\u001b[38;5;16m\u001b[48;5;231m${line}\u001b[0m`);
  }
  return lines;
}

/** The columns {@link qrLines} needs for `modules`. */
export function qrWidth(modules: QrModules): number {
  return modules.length + QUIET_ZONE * 2;
}

/** Data codewords a version holds at level M. */
function capacity(version: number): number {
  return Math.floor(rawModules(version) / 8) - (ECC_PER_BLOCK[version] ?? 0) * (BLOCKS[version] ?? 0);
}

/** The modules a version has for data and error correction together. */
function rawModules(version: number): number {
  let count = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const aligns = Math.floor(version / 7) + 2;
    count -= (25 * aligns - 10) * aligns - 55;
    if (version >= 7) count -= 36;
  }
  return count;
}

/** The bits of the character count, which grow at version 10. */
function countBits(version: number): number {
  return version < 10 ? 8 : 16;
}

/** The smallest version that holds `bytes` bytes, or null. */
function versionFor(bytes: number): number | null {
  for (let version = 1; version <= MAX_VERSION; version++) {
    if (4 + countBits(version) + bytes * 8 <= capacity(version) * 8) return version;
  }
  return null;
}

/** The data codewords: the mode, the count, the bytes, the terminator and the padding. */
function dataCodewords(data: readonly number[], version: number): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number): void => {
    for (let bit = length - 1; bit >= 0; bit--) bits.push((value >>> bit) & 1);
  };
  push(0b0100, 4);
  push(data.length, countBits(version));
  for (const byte of data) push(byte, 8);
  const room = capacity(version) * 8;
  push(0, Math.min(4, room - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < room; pad ^= 0xec ^ 0x11) push(pad, 8);
  const codewords: number[] = [];
  for (let at = 0; at < bits.length; at += 8) {
    let byte = 0;
    for (let bit = 0; bit < 8; bit++) byte = (byte << 1) | (bits[at + bit] ?? 0);
    codewords.push(byte);
  }
  return codewords;
}

/** The data split into blocks, each with its error correction, woven into the order the code is drawn in. */
function interleaved(data: readonly number[], version: number): number[] {
  const blocks = BLOCKS[version] ?? 1;
  const eccLength = ECC_PER_BLOCK[version] ?? 0;
  const total = Math.floor(rawModules(version) / 8);
  const shortBlocks = blocks - (total % blocks);
  const shortLength = Math.floor(total / blocks) - eccLength;
  const divisor = rsDivisor(eccLength);
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  let at = 0;
  for (let block = 0; block < blocks; block++) {
    const length = shortLength + (block < shortBlocks ? 0 : 1);
    const part = data.slice(at, at + length);
    at += length;
    dataBlocks.push(part);
    eccBlocks.push(rsRemainder(part, divisor));
  }
  const out: number[] = [];
  for (let index = 0; index <= shortLength; index++) {
    for (const block of dataBlocks) {
      const value = block[index];
      if (value !== undefined) out.push(value);
    }
  }
  for (let index = 0; index < eccLength; index++) {
    for (const block of eccBlocks) out.push(block[index] ?? 0);
  }
  return out;
}

/** The product of two field elements, in GF(2^8) over the polynomial 0x11D. */
function rsMultiply(x: number, y: number): number {
  let z = 0;
  for (let bit = 7; bit >= 0; bit--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> bit) & 1) * x;
  }
  return z;
}

/** The Reed-Solomon divisor polynomial of `degree`, without its leading 1. */
function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let turn = 0; turn < degree; turn++) {
    for (let index = 0; index < degree; index++) {
      result[index] = rsMultiply(result[index] ?? 0, root);
      if (index + 1 < degree) result[index] = (result[index] ?? 0) ^ (result[index + 1] ?? 0);
    }
    root = rsMultiply(root, 0x02);
  }
  return result;
}

/** The error correction codewords for `data`. */
function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ (result.shift() ?? 0);
    result.push(0);
    divisor.forEach((coefficient, index) => {
      result[index] = (result[index] ?? 0) ^ rsMultiply(coefficient, factor);
    });
  }
  return result;
}

/** The modules of one code while it is drawn. */
class Grid {
  readonly size: number;
  private readonly dark: boolean[][];
  /** True for a module that is part of a finder, timing, alignment, format or version pattern. */
  private readonly fixed: boolean[][];

  constructor(private readonly version: number) {
    this.size = version * 4 + 17;
    this.dark = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
    this.fixed = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
  }

  copy(): Grid {
    const grid = new Grid(this.version);
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        grid.dark[y]![x] = this.dark[y]![x]!;
        grid.fixed[y]![x] = this.fixed[y]![x]!;
      }
    }
    return grid;
  }

  rows(): QrModules {
    return this.dark.map((row) => [...row]);
  }

  private at(x: number, y: number): boolean {
    return this.dark[y]?.[x] === true;
  }

  private set(x: number, y: number, dark: boolean): void {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size) return;
    this.dark[y]![x] = dark;
    this.fixed[y]![x] = true;
  }

  drawFunctionPatterns(): void {
    for (let index = 0; index < this.size; index++) {
      this.set(6, index, index % 2 === 0);
      this.set(index, 6, index % 2 === 0);
    }
    this.drawFinder(3, 3);
    this.drawFinder(this.size - 4, 3);
    this.drawFinder(3, this.size - 4);
    const centers = this.alignmentCenters();
    const last = centers.length - 1;
    centers.forEach((y, row) => {
      centers.forEach((x, column) => {
        // The three corners that hold a finder take no alignment pattern.
        if ((row === 0 && column === 0) || (row === 0 && column === last) || (row === last && column === 0)) return;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) this.set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      });
    });
    // The format bits are drawn again for each mask. This holds their place.
    this.drawFormat(0);
    this.drawVersion();
  }

  private drawFinder(centerX: number, centerY: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        this.set(centerX + dx, centerY + dy, ring !== 2 && ring !== 4);
      }
    }
  }

  private alignmentCenters(): number[] {
    if (this.version === 1) return [];
    const count = Math.floor(this.version / 7) + 2;
    const step = Math.ceil((this.version * 4 + 4) / (count * 2 - 2)) * 2;
    const centers = [6];
    for (let position = this.size - 7; centers.length < count; position -= step) centers.splice(1, 0, position);
    return centers;
  }

  drawFormat(mask: number): void {
    const data = (LEVEL_M << 3) | mask;
    let remainder = data;
    for (let turn = 0; turn < 10; turn++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
    const bits = ((data << 10) | remainder) ^ 0x5412;
    const bit = (index: number): boolean => ((bits >>> index) & 1) === 1;
    for (let index = 0; index <= 5; index++) this.set(8, index, bit(index));
    this.set(8, 7, bit(6));
    this.set(8, 8, bit(7));
    this.set(7, 8, bit(8));
    for (let index = 9; index < 15; index++) this.set(14 - index, 8, bit(index));
    for (let index = 0; index < 8; index++) this.set(this.size - 1 - index, 8, bit(index));
    for (let index = 8; index < 15; index++) this.set(8, this.size - 15 + index, bit(index));
    this.set(8, this.size - 8, true);
  }

  private drawVersion(): void {
    if (this.version < 7) return;
    let remainder = this.version;
    for (let turn = 0; turn < 12; turn++) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    const bits = (this.version << 12) | remainder;
    for (let index = 0; index < 18; index++) {
      const dark = ((bits >>> index) & 1) === 1;
      const a = this.size - 11 + (index % 3);
      const b = Math.floor(index / 3);
      this.set(a, b, dark);
      this.set(b, a, dark);
    }
  }

  /** Lays the codewords in the zigzag the standard names, two columns at a time from the right. */
  drawCodewords(codewords: readonly number[]): void {
    let index = 0;
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < this.size; step++) {
        for (let side = 0; side < 2; side++) {
          const x = right - side;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? this.size - 1 - step : step;
          if (this.fixed[y]![x] === true || index >= codewords.length * 8) continue;
          this.dark[y]![x] = (((codewords[index >>> 3] ?? 0) >>> (7 - (index & 7))) & 1) === 1;
          index += 1;
        }
      }
    }
  }

  applyMask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        if (this.fixed[y]![x] === true) continue;
        if (flips(mask, x, y)) this.dark[y]![x] = !this.dark[y]![x];
      }
    }
  }

  /** The standard's score for how hard this code is to scan. Lower is better. */
  penalty(): number {
    let result = 0;
    for (let line = 0; line < this.size; line++) {
      result += this.runPenalty((index) => this.at(index, line));
      result += this.runPenalty((index) => this.at(line, index));
    }
    let darkCount = 0;
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        const color = this.at(x, y);
        if (color) darkCount += 1;
        if (x + 1 < this.size && y + 1 < this.size && color === this.at(x + 1, y) && color === this.at(x, y + 1) && color === this.at(x + 1, y + 1)) result += 3;
      }
    }
    const total = this.size * this.size;
    result += (Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1) * 10;
    return result;
  }

  /** The penalty of one row or column: runs of five or more, and patterns that look like a finder. */
  private runPenalty(at: (index: number) => boolean): number {
    let result = 0;
    let run = 1;
    for (let index = 1; index <= this.size; index++) {
      if (index < this.size && at(index) === at(index - 1)) {
        run += 1;
        continue;
      }
      if (run >= 5) result += run - 2;
      run = 1;
    }
    // Dark, light, three dark, light, dark, with four light modules before or after it.
    const finder = [true, false, true, true, true, false, true];
    for (let start = 0; start + 7 <= this.size; start++) {
      if (!finder.every((dark, offset) => at(start + offset) === dark)) continue;
      const lightBefore = [1, 2, 3, 4].every((offset) => start - offset < 0 || !at(start - offset));
      const lightAfter = [7, 8, 9, 10].every((offset) => start + offset >= this.size || !at(start + offset));
      if (lightBefore) result += 40;
      if (lightAfter) result += 40;
    }
    return result;
  }
}

/** True when mask pattern `mask` flips the module at `x`, `y`. */
function flips(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}
