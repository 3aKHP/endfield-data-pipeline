/**
 * Level-format LZ4 block unpacking and the script string pool.
 *
 * Format reference: An1X3R/Endfield-map-extractor (MIT),
 * `src/extractor_core/scene_string_pool.py`.
 */

/** Inflated block limit: nothing legitimate comes close, corrupt lengths do. */
const MAX_BLOCK_SIZE = 16 * 1024 * 1024;
/** Pool blocks on the installed client hold 4000 entries; leave room for growth. */
const MAX_POOL_ENTRIES = 10000;
const MAX_POOL_BLOCKS = 1024;

/** Older clients partition the pool differently. Derive the stride from block zero. */
export function unpack(input: Buffer, size: number, inverted = false): Buffer {
  if (!Number.isInteger(size) || size < 0 || size > MAX_BLOCK_SIZE) {
    throw new Error("invalid block size");
  }
  const out = Buffer.alloc(size);
  let i = 0;
  let j = 0;
  function span(n: number): number {
    if (n === 15) {
      let b: number;
      do {
        b = input.readUInt8(i++);
        n += b;
      } while (b === 255);
    }
    return n;
  }
  while (i < input.length) {
    const raw = input[i++]!;
    const token = inverted
      ? ((raw & 3) << 4) | ((raw & 48) << 2) | ((raw & 12) >> 2) | ((raw & 192) >> 4)
      : raw;
    const len = span(token >> 4);
    if (i + len > input.length || j + len > size) throw new Error("literal outside block");
    input.copy(out, j, i, i + len);
    i += len;
    j += len;
    if (i === input.length) break;
    const distance = inverted ? input.readUInt16BE(i) : input.readUInt16LE(i);
    i += 2;
    const count = span(token & 15) + 4;
    if (distance === 0 || distance > j || j + count > size) throw new Error("invalid match");
    for (let k = 0; k < count; k++, j++) out[j] = out[j - distance]!;
  }
  if (j !== size) throw new Error("wrong output size");
  return out;
}

export interface StringPool {
  /** Every string constant a level script can refer to by index. */
  all: string[];
  /** Entries per full block. */
  stride: number;
}

/** Decode `StringPool0.byte` … `StringPool<N>.byte` into one index-aligned list. */
export function strings(read: (name: string) => Buffer): StringPool {
  const all: string[] = [];
  const first = read("StringPool0.byte");
  const last = first.readUInt32LE();
  if (last >= MAX_POOL_BLOCKS) throw new Error("pool count");
  let stride = 0;
  for (let i = 0; i <= last; i++) {
    const b = i ? read("StringPool" + i + ".byte") : first.subarray(4);
    const n = b.readUInt32LE(12);
    if (!i) stride = n;
    if (
      b.toString("ascii", 0, 4) !== "USPC" ||
      b.readUInt32LE(4) !== 1 ||
      b.readUInt32LE(8) !== 1 ||
      !n ||
      n > MAX_POOL_ENTRIES ||
      n > stride ||
      (i < last && n !== stride) ||
      b.length !== 24 + b.readUInt32LE(20)
    ) {
      throw new Error("bad pool header " + i);
    }
    const data = unpack(b.subarray(24), b.readUInt32LE(16));
    const base = 4 + 4 * n;
    if (data.readUInt32LE() !== n) throw new Error("pool length");
    let pos = base;
    for (let j = 0; j < n; j++) {
      if (data.readUInt32LE(4 + j * 4) !== pos - base) throw new Error("pool entry offset");
      const end = pos + 4 + data.readUInt32LE(pos);
      if (end > data.length) throw new Error("truncated entry");
      all.push(data.toString("utf8", pos + 4, end));
      pos = end;
    }
    if (pos !== data.length) throw new Error("pool trailing bytes");
  }
  return { all, stride };
}
