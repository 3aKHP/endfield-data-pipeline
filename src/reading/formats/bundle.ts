/**
 * CN release container layout for the small bundles that hold dialogue assets.
 *
 * Layout reference: Escartem/AnimeStudio (MIT) at 76234e9, `VFSFile` and
 * `VFSUtils`. This reader deliberately accepts only the small single payloads
 * the dialogue and playable probes need; blocks of any other codec are
 * rejected rather than guessed.
 */
import { unpack } from "./pool.js";

/** Container parameters supplied by the operator; never stored in this repository. */
export interface BundleParams {
  sbox: Buffer;
  iv: Buffer;
  xor: Buffer;
  key: Buffer;
}

export interface BundleLimits {
  maxBlocks: number;
  maxPlainBlock: number;
}

const PARAMETER_SIZES = { SBOX: 256, IV: 16, XOR: 8, KEY: 16 } as const;
const MAX_PLAIN_BLOCK = 2 ** 20;
const MAX_BLOCKS = 128;

export const DEFAULT_BUNDLE_LIMITS: BundleLimits = {
  maxBlocks: MAX_BLOCKS,
  maxPlainBlock: MAX_PLAIN_BLOCK,
};

/** Parse the `EF_BUNDLE_<NAME>=<hex>` lines of a parameter file. */
export function parseBundleParams(text: string): BundleParams {
  function field(name: keyof typeof PARAMETER_SIZES): Buffer {
    const value = new RegExp("^EF_BUNDLE_" + name + "=([a-fA-F0-9]+)$", "m").exec(text)?.[1];
    const bytes = PARAMETER_SIZES[name];
    if (value?.length !== 2 * bytes) throw new Error("Missing bundle parameter " + name);
    return Buffer.from(value, "hex");
  }
  return {
    sbox: field("SBOX"),
    iv: field("IV"),
    xor: field("XOR").reverse(),
    key: field("KEY"),
  };
}

/** Expand the 256-byte XOR stream the container header is masked with. */
export function createBlockStream(params: BundleParams): Buffer {
  if (
    params.sbox.length !== PARAMETER_SIZES.SBOX ||
    params.iv.length !== PARAMETER_SIZES.IV ||
    params.xor.length !== PARAMETER_SIZES.XOR ||
    params.key.length !== PARAMETER_SIZES.KEY
  ) {
    throw new Error("invalid bundle parameter lengths");
  }
  const sub = (v: number): number => params.sbox[v & 255]!;
  const xt = (n: number): number => ((n << 1) ^ (n & 128 ? 283 : 0)) & 255;
  const keys = Buffer.alloc(176);
  keys.set(params.key);
  let rc = 1;
  for (let i = 16; i < 176; i += 4) {
    for (let j = 0; j < 4; j++) {
      keys[i + j] =
        keys[i - 16 + j]! ^
        (i % 16
          ? keys[i - 4 + j]!
          : sub(keys[i - 4 + ((j + 1) % 4)]!) ^ (j ? 0 : rc));
    }
    if (i % 16 === 0) rc = xt(rc);
  }
  const stream = Buffer.alloc(256);
  const state = Buffer.from(params.iv);
  const tmp = Buffer.alloc(16);
  for (let off = 0; off < 256; off += 16) {
    for (let j = 0; j < 16; j++) state[j] = state[j]! ^ keys[j]!;
    for (let round = 1; round <= 10; round++) {
      for (let j = 0; j < 16; j++) {
        tmp[j] = sub(state[(j + 4 * (j % 4)) % 16]!);
      }
      for (let col = 0; col < 16; col += 4) {
        const sum = tmp[col]! ^ tmp[col + 1]! ^ tmp[col + 2]! ^ tmp[col + 3]!;
        for (let r = 0; r < 4; r++) {
          const k = col + r;
          state[k] =
            keys[16 * round + k]! ^
            tmp[k]! ^
            (round === 10 ? 0 : sum ^ xt(tmp[k]! ^ tmp[col + ((r + 1) % 4)]!));
        }
      }
    }
    stream.set(state, off);
    for (let j = 0; j < 16; j++) {
      const t = state[j]! ^ ((31 * j) & 255) ^ params.xor[j % 8]!;
      state[j] = sub((t << 3) | (t >>> 5));
    }
  }
  return stream;
}

/** De-obfuscate a masked bundle chunk with `stream` and inflate its LZ4 payload. */
export function expandBundleChunk(
  stream: Buffer,
  b: Buffer,
  size: number,
  inverted = false,
): Buffer {
  if (stream.length < 256) throw new Error("invalid block stream length");
  const data = Buffer.from(b);
  if (data.length <= 256) {
    for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ stream[i]!;
  } else {
    const rows = Math.min(256, data.length >> 4);
    const width = Math.floor(256 / rows);
    for (let i = 0; i < rows; i++) {
      for (let j = 0; j < width; j++) {
        data[i * 16 + j] = data[i * 16 + j]! ^ stream[i * width + j]!;
      }
    }
  }
  return unpack(data, size, inverted);
}

export type PayloadReader = (bundle: Buffer) => Buffer;

/** Build the reader for one set of container parameters. */
export function createPayloadReader(
  params: BundleParams,
  limits?: Partial<BundleLimits>,
): PayloadReader {
  const maxBlocks = limits?.maxBlocks ?? DEFAULT_BUNDLE_LIMITS.maxBlocks;
  const maxPlainBlock = limits?.maxPlainBlock ?? DEFAULT_BUNDLE_LIMITS.maxPlainBlock;
  if (
    !Number.isInteger(maxBlocks) ||
    maxBlocks <= 0 ||
    !Number.isInteger(maxPlainBlock) ||
    maxPlainBlock < 0
  ) {
    throw new Error("invalid bundle limits");
  }
  const stream = createBlockStream(params);

  function rotate(v: number): number {
    return (v >>> 18) | (v << 14);
  }
  function length(a: number, b: number): number {
    return (rotate(((a ^ b ^ 0xa121) << 16) | b) ^ 0xf74324ee) >>> 0;
  }

  return (b: Buffer): Buffer => {
    const u = (i: number): number => b.readUInt16BE(i);
    const w = (i: number): number => b.readUInt32BE(i);
    const flags = w(10) ^ w(22) ^ 0xa7f49310;
    const start = (w(10) ^ w(14)) >>> 0 >= 7 ? 48 : 40;
    const packed = length(u(38), u(8));
    const clear = length(u(26), u(32));
    if (packed > b.length - start || clear > maxPlainBlock) {
      throw new Error("invalid bundle lengths");
    }
    const at = flags & 128 ? b.length - packed : start;
    const header = b.subarray(at, at + packed);
    const info = packed === clear ? header : expandBundleChunk(stream, header, clear);
    const v = info.readUInt32BE(0) ^ 0x23f77b8a;
    const count = (rotate(v ^ (v << 16)) ^ 0x91ce0a4f) >>> 0;
    if (!count || count > maxBlocks || 4 + 10 * count > info.length) {
      throw new Error("invalid block count " + count);
    }
    let offset = start + (flags & 128 ? 0 : flags & 512 ? (packed + 15) & ~15 : packed);
    const chunks: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      const read = (j: number): number => info.readUInt16BE(4 + 10 * i + j);
      const size = length(read(0), read(4));
      const n = length(read(2), read(8));
      const f = read(6) ^ 0x9cd6;
      const r = (f ^ (f << 8)) & 65535;
      const codec = (read(4) ^ 0x523f ^ (r >>> 2) ^ (r << 14)) & 65535;
      if (
        n > b.length - offset ||
        size > maxPlainBlock ||
        !(codec === 5 || (codec === 0 && size === n))
      ) {
        throw new Error("unsupported block " + codec);
      }
      const data = b.subarray(offset, offset + n);
      chunks.push(codec === 5 ? expandBundleChunk(stream, data, size, true) : data);
      offset += n;
    }
    return Buffer.concat(chunks);
  };
}
