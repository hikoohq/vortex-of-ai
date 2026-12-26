// QR Model 2, byte mode, error correction level L. These are the per-version
// error correction codewords per block and number of blocks from ISO/IEC 18004.
const eccPerBlock = [
  0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28,
  28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
];
const blockCount = [
  0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7,
  8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
];

function rawCodewords(version: number): number {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    bits -= (25 * align - 10) * align - 55;
    if (version >= 7) bits -= 36;
  }
  return Math.floor(bits / 8);
}

function fieldMultiply(left: number, right: number) {
  let result = 0;
  while (right) {
    if (right & 1) result ^= left;
    right >>>= 1;
    left <<= 1;
    if (left & 256) left ^= 0x11d;
  }
  return result;
}

function interleave(data: number[], version: number): number[] {
  const count = blockCount[version], degree = eccPerBlock[version];
  let generator = [1];
  for (let root = 1, index = 0; index < degree; index++, root = fieldMultiply(root, 2)) {
    const next = [1, ...generator.map(coef => fieldMultiply(coef, root))];
    for (let column = 1; column < generator.length; column++) next[column] ^= generator[column];
    generator = next;
  }
  const blocks: number[][] = [];
  const remainders: number[][] = [];
  const short = Math.floor(data.length / count);
  let offset = 0;
  for (let index = 0; index < count; index++) {
    const length = short + Number(index >= count - data.length % count);
    const block = data.slice(offset, offset + length);
    offset += length;
    blocks.push(block);
    const rest = block.concat(Array<number>(degree).fill(0));
    for (let column = 0; column < length; column++) {
      const highest = rest[column];
      for (let term = 1; term <= degree; term++) rest[column + term] ^= fieldMultiply(generator[term], highest);
    }
    remainders.push(rest.slice(length));
  }
  const output: number[] = [];
  for (let i = 0; i <= short; i++) {
    for (const block of blocks) if (i < block.length) output.push(block[i]);
  }
  for (let i = 0; i < degree; i++) {
    for (const rest of remainders) output.push(rest[i]);
  }
  return output;
}

function bitSequence(value: number, length: number) {
  return Array.from({ length }, (_, index) => (value >>> (length - index - 1)) & 1);
}

function encode(bytes: Uint8Array) {
  for (let version = 1; version <= 40; version++) {
    const lengthBits = version < 10 ? 8 : 16;
    const capacity = rawCodewords(version) - eccPerBlock[version] * blockCount[version];
    const budget = capacity * 8;
    if (bytes.length * 8 + lengthBits + 4 > budget) continue;
    const bits = [...bitSequence(4, 4), ...bitSequence(bytes.length, lengthBits)];
    for (const byte of bytes) bits.push(...bitSequence(byte, 8));
    bits.push(...bitSequence(0, Math.min(4, budget - bits.length)));
    while (bits.length % 8) bits.push(0);
    const words: number[] = [];
    for (let index = 0; index < bits.length; index += 8) {
      words.push(bits.slice(index, index + 8).reduce((word, bit) => word * 2 + bit, 0));
    }
    for (let pad = 0; words.length < capacity; pad++) words.push(pad % 2 === 0 ? 0xec : 0x11);
    return { version, bits: interleave(words, version).flatMap(word => bitSequence(word, 8)) };
  }
  throw new RangeError("Pairing code exceeds the QR byte capacity.");
}

const masks = [
  (x: number, y: number) => (x + y) % 2 === 0,
  (_x: number, y: number) => y % 2 === 0,
  (x: number) => x % 3 === 0,
  (x: number, y: number) => (x + y) % 3 === 0,
  (x: number, y: number) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x: number, y: number) => (x * y) % 2 + (x * y) % 3 === 0,
  (x: number, y: number) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
  (x: number, y: number) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
];

function maskPenalty(modules: number[][]): number {
  const size = modules.length;
  function linePenalty(line: number[]) {
    let score = 0, run = 1;
    for (let index = 1; index < size; index++) {
      run = line[index] === line[index - 1] ? run + 1 : 1;
      if (run >= 5) score += run === 5 ? 3 : 1;
    }
    const text = "0000" + line.join("") + "0000";
    for (let index = 0; index <= text.length - 11; index++) {
      const pattern = text.slice(index, index + 11);
      if (pattern === "00001011101" || pattern === "10111010000") score += 40;
    }
    return score;
  }
  let score = 0, dark = 0;
  for (let y = 0; y < size; y++) {
    score += linePenalty(modules[y]) + linePenalty(modules.map(row => row[y]));
    for (let x = 0; x < size; x++) {
      const cell = modules[y][x];
      dark += cell;
      if (x && y && cell === modules[y][x - 1] && cell === modules[y - 1][x] && cell === modules[y - 1][x - 1]) score += 3;
    }
  }
  return score + 10 * Math.floor(Math.abs(20 * dark / (size * size) - 10));
}

function qrMatrix(text: string): number[][] {
  const { version, bits } = encode(Buffer.from(text));
  const size = 4 * version + 17;
  const base = Array.from({ length: size }, () => Array<number>(size).fill(-1));
  const at = (x: number, y: number, value: number) => { base[y][x] = value; };
  for (let position = 0; position < size; position++) {
    at(6, position, (position + 1) % 2);
    at(position, 6, (position + 1) % 2);
  }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        if (x + dx < 0 || x + dx >= size || y + dy < 0 || y + dy >= size) continue;
        const radius = Math.max(Math.abs(dx), Math.abs(dy));
        at(x + dx, y + dy, Number(radius !== 2 && radius !== 4));
      }
    }
  }
  if (version >= 2) {
    const count = Math.floor(version / 7) + 2;
    const step = version === 32 ? 26 : Math.ceil((size - 13) / (count - 1) / 2) * 2;
    const centers = [6, ...Array.from({ length: count - 1 }, (_, i) => size - 7 - (count - 2 - i) * step)];
    for (const x of centers) {
      for (const y of centers) {
        if ((x === 6 && (y === 6 || y === size - 7)) || (x === size - 7 && y === 6)) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) at(x + dx, y + dy, Number(Math.max(Math.abs(dx), Math.abs(dy)) !== 1));
        }
      }
    }
  }
  if (version >= 7) {
    let remainder = version;
    for (let i = 0; i < 12; i++) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    const versionBits = (version << 12) | remainder;
    for (let i = 0; i < 18; i++) {
      const x = size - 11 + i % 3, y = Math.floor(i / 3), bit = (versionBits >>> i) & 1;
      at(x, y, bit);
      at(y, x, bit);
    }
  }
  const format = (modules: number[][], mask: number) => {
    const data = 8 | mask;
    let remainder = data;
    for (let i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
    const value = ((data << 10) | remainder) ^ 0x5412;
    const bit = (i: number) => (value >>> i) & 1;
    for (let i = 0; i < 6; i++) modules[i][8] = bit(i);
    modules[7][8] = bit(6);
    modules[8][8] = bit(7);
    modules[8][7] = bit(8);
    for (let i = 9; i < 15; i++) modules[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = bit(i);
    modules[size - 8][8] = 1;
  };
  format(base, 0);

  const positions: [number, number, number][] = [];
  let upward = true, index = 0;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let row = 0; row < size; row++) {
      const y = upward ? size - 1 - row : row;
      for (const x of [right, right - 1]) if (base[y][x] < 0) positions.push([x, y, bits[index++] ?? 0]);
    }
    upward = !upward;
  }

  let best: number[][] = [], penalty = Infinity;
  for (const [index, mask] of masks.entries()) {
    const modules = base.map(row => row.slice());
    for (const [x, y, bit] of positions) modules[y][x] = bit ^ Number(mask(x, y));
    format(modules, index);
    const score = maskPenalty(modules);
    if (score < penalty) {
      best = modules;
      penalty = score;
    }
  }
  return best;
}

export function renderMobileTerminalQr(text: string): string {
  const modules = qrMatrix(text);
  const width = modules.length + 8;
  // A half block represents two rows, retaining square modules in a character terminal.
  return Array.from({ length: Math.ceil(width / 2) }, (_, row) =>
    Array.from({ length: width }, (_, x) => {
      const top = modules[2 * row - 4]?.[x - 4] ?? 0;
      const bottom = modules[2 * row - 3]?.[x - 4] ?? 0;
      return [" ", "▄", "▀", "█"][2 * top + bottom];
    }).join("")).join("\n");
}

export function renderMobileQr(text: string): string {
  const modules = qrMatrix(text);
  const side = modules.length + 8;
  const path: string[] = [];
  for (const [y, row] of modules.entries()) {
    for (let x = 0; x < row.length;) {
      if (!row[x]) { x++; continue; }
      const start = x++;
      while (row[x]) x++;
      const width = x - start;
      path.push("M" + (start + 4) + " " + (y + 4) + "h" + width + "v1h-" + width + "z");
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + side + " " + side +
    '" shape-rendering="crispEdges"><path fill="white" d="M0 0H' + side + "V" + side +
    'H0z"/><path fill="currentColor" d="' + path.join("") + '"/></svg>';
}
