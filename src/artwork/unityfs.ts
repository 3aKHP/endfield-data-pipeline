/**
 * Unpack obfuscated CN release artwork bundles into standard uncompressed
 * UnityFS v6 containers, preserving DirectoryInfo nodes and cleanly classifying
 * embargo-encrypted (`bflags & 0x80`) blocks without throwing.
 */
import {
  createBlockStream,
  expandBundleChunk,
  type BundleParams,
} from "../reading/formats/bundle.js";

export interface ArtworkBundleLimits {
  maxBlocks: number;
  maxPlainBlock: number;
  maxBundleBytes: number;
  maxUncompressedBytes: number;
}

export const ARTWORK_BUNDLE_LIMITS: ArtworkBundleLimits = {
  maxBlocks: 2048,
  maxPlainBlock: 2 * 1024 * 1024,
  maxBundleBytes: 64 * 1024 * 1024,
  maxUncompressedBytes: 128 * 1024 * 1024,
};

export interface DirectoryNode {
  offset: number;
  size: number;
  flags: number;
  path: string;
}

export type ArtworkUnpackResult =
  | {
      status: "ok";
      unityfs: Buffer;
      nodes: DirectoryNode[];
      blockCount: number;
      payloadBytes: number;
    }
  | {
      status: "locked_encrypted";
      bflags: number;
      keyId: number;
      blockIndex: number;
    };

const MIN_NODE_BYTES = 16 + 1 + 4;
const UNITYFS_SIGNATURE = Buffer.from("UnityFS\0", "ascii");
const UNITYFS_PLAYER_VERSION = Buffer.from("5.x.x\0", "ascii");
const UNITYFS_ENGINE_VERSION = Buffer.from("2021.3.45f1\0", "ascii");
const UNITYFS_HEADER_FLAGS = 0x40; // BlocksAndDirectoryInfoCombined, Compression=None, BlocksInfoAtStart

function ror32(v: number, n: number): number {
  return ((v >>> n) | (v << (32 - n))) >>> 0;
}

function decodeLength(a: number, b: number): number {
  return (ror32(((a ^ b ^ 0xa121) << 16) | b, 18) ^ 0xf74324ee) >>> 0;
}

function validateNodeBounds(node: DirectoryNode, payloadLength: number): void {
  if (
    !Number.isSafeInteger(node.offset) ||
    !Number.isSafeInteger(node.size) ||
    node.offset < 0 ||
    node.size < 0 ||
    node.offset + node.size > payloadLength
  ) {
    throw new Error(
      `directory node out of payload bounds: ${node.path} (${node.offset}+${node.size} > ${payloadLength})`,
    );
  }
  if (!Number.isInteger(node.flags) || node.flags < 0 || node.flags > 0xffffffff) {
    throw new Error(`invalid directory node flags for ${node.path}: ${node.flags}`);
  }
  if (node.path.includes("\0")) {
    throw new Error("directory node path contains NUL byte");
  }
}

/** Assemble an uncompressed standard UnityFS v6 container from a payload and directory nodes. */
export function assembleStandardUnityFS(
  payload: Buffer,
  nodes: ReadonlyArray<DirectoryNode>,
): Buffer {
  if (payload.length > 0xffffffff) {
    throw new Error(`payload exceeds UnityFS uint32 block limit: ${payload.length}`);
  }
  for (const node of nodes) {
    validateNodeBounds(node, payload.length);
  }

  const infoParts: Buffer[] = [];
  infoParts.push(Buffer.alloc(16)); // uncompressedDataHash

  const blkHdr = Buffer.alloc(4 + 10);
  blkHdr.writeInt32BE(1, 0); // 1 uncompressed block covering entire payload
  blkHdr.writeUInt32BE(payload.length, 4);
  blkHdr.writeUInt32BE(payload.length, 8);
  blkHdr.writeUInt16BE(0, 12); // codec 0 = None
  infoParts.push(blkHdr);

  const nodeCountBuf = Buffer.alloc(4);
  nodeCountBuf.writeInt32BE(nodes.length, 0);
  infoParts.push(nodeCountBuf);

  for (const node of nodes) {
    const pathBuf = Buffer.from(node.path + "\0", "utf8");
    const rec = Buffer.alloc(8 + 8 + 4 + pathBuf.length);
    rec.writeBigInt64BE(BigInt(node.offset), 0);
    rec.writeBigInt64BE(BigInt(node.size), 8);
    rec.writeUInt32BE(node.flags >>> 0, 16);
    pathBuf.copy(rec, 20);
    infoParts.push(rec);
  }

  const stdInfo = Buffer.concat(infoParts);
  const verBuf = Buffer.alloc(4);
  verBuf.writeUInt32BE(6, 0);

  const headFixed = Buffer.alloc(8 + 4 + 4 + 4);
  const totalSize =
    UNITYFS_SIGNATURE.length +
    verBuf.length +
    UNITYFS_PLAYER_VERSION.length +
    UNITYFS_ENGINE_VERSION.length +
    headFixed.length +
    stdInfo.length +
    payload.length;
  headFixed.writeBigInt64BE(BigInt(totalSize), 0);
  headFixed.writeUInt32BE(stdInfo.length, 8);
  headFixed.writeUInt32BE(stdInfo.length, 12);
  headFixed.writeUInt32BE(UNITYFS_HEADER_FLAGS, 16);

  return Buffer.concat([
    UNITYFS_SIGNATURE,
    verBuf,
    UNITYFS_PLAYER_VERSION,
    UNITYFS_ENGINE_VERSION,
    headFixed,
    stdInfo,
    payload,
  ]);
}

/** Build an artwork bundle unpacker bound to one set of container parameters and safety caps. */
export function createArtworkBundleUnpacker(
  params: BundleParams,
  limits?: Partial<ArtworkBundleLimits>,
): (raw: Buffer) => ArtworkUnpackResult {
  const resolved: ArtworkBundleLimits = {
    maxBlocks: limits?.maxBlocks ?? ARTWORK_BUNDLE_LIMITS.maxBlocks,
    maxPlainBlock: limits?.maxPlainBlock ?? ARTWORK_BUNDLE_LIMITS.maxPlainBlock,
    maxBundleBytes: limits?.maxBundleBytes ?? ARTWORK_BUNDLE_LIMITS.maxBundleBytes,
    maxUncompressedBytes:
      limits?.maxUncompressedBytes ?? ARTWORK_BUNDLE_LIMITS.maxUncompressedBytes,
  };
  if (
    !Number.isInteger(resolved.maxBlocks) ||
    resolved.maxBlocks <= 0 ||
    !Number.isInteger(resolved.maxPlainBlock) ||
    resolved.maxPlainBlock < 0 ||
    !Number.isInteger(resolved.maxBundleBytes) ||
    resolved.maxBundleBytes < 0 ||
    !Number.isInteger(resolved.maxUncompressedBytes) ||
    resolved.maxUncompressedBytes < 0
  ) {
    throw new Error("invalid artwork bundle limits");
  }

  const stream = createBlockStream(params);

  return (raw: Buffer): ArtworkUnpackResult => {
    if (raw.length > resolved.maxBundleBytes) {
      throw new Error(
        `bundle exceeds maxBundleBytes (${raw.length} > ${resolved.maxBundleBytes})`,
      );
    }
    if (raw.length < 40) {
      throw new Error(`bundle too short for header: ${raw.length} bytes`);
    }

    const u = (i: number): number => raw.readUInt16BE(i);
    const w = (i: number): number => raw.readUInt32BE(i);
    const flags = w(10) ^ w(22) ^ 0xa7f49310;
    const ver = (w(10) ^ w(14)) >>> 0;
    const start = ver >= 7 ? 48 : 40;
    if (raw.length < start) {
      throw new Error(`bundle too short for header v${ver}: ${raw.length} < ${start}`);
    }

    const packed = decodeLength(u(38), u(8));
    const clear = decodeLength(u(26), u(32));
    if (packed > raw.length - start || clear > resolved.maxPlainBlock) {
      throw new Error(`invalid bundle info lengths: packed=${packed} clear=${clear}`);
    }

    const at = flags & 128 ? raw.length - packed : start;
    const header = raw.subarray(at, at + packed);
    const info = packed === clear ? header : expandBundleChunk(stream, header, clear);

    if (info.length < 4) {
      throw new Error(`bundle info truncated: ${info.length} bytes`);
    }
    const v = info.readUInt32BE(0) ^ 0x23f77b8a;
    const count = (ror32(v ^ (v << 16), 18) ^ 0x91ce0a4f) >>> 0;
    if (count === 0 || count > resolved.maxBlocks) {
      throw new Error(`invalid block count ${count}`);
    }

    let pos = 4;
    let offset = start + (flags & 128 ? 0 : flags & 512 ? (packed + 15) & ~15 : packed);
    const dataEnd = flags & 128 ? at : raw.length;
    if (offset > dataEnd) {
      throw new Error(`invalid payload start offset: ${offset} > ${dataEnd}`);
    }

    const chunks: Buffer[] = [];
    let totalUncompressed = 0;

    for (let i = 0; i < count; i++) {
      if (pos + 10 > info.length) {
        throw new Error(`truncated block table at block ${i}`);
      }
      const read = (j: number): number => info.readUInt16BE(pos + j);
      const size = decodeLength(read(0), read(4));
      const n = decodeLength(read(2), read(8));
      const f = read(6) ^ 0x9cd6;
      const r = (f ^ (f << 8)) & 65535;
      const bflags = (read(4) ^ 0x523f ^ (r >>> 2) ^ (r << 14)) & 65535;
      pos += 10;

      if ((bflags & 0x80) !== 0) {
        if (pos + 4 > info.length) {
          throw new Error(`truncated encrypted block keyId at block ${i}`);
        }
        const keyId = decodeLength(info.readUInt16BE(pos), info.readUInt16BE(pos + 2));
        return {
          status: "locked_encrypted",
          bflags,
          keyId,
          blockIndex: i,
        };
      }

      if (
        n > dataEnd - offset ||
        size > resolved.maxPlainBlock ||
        !(bflags === 5 || (bflags === 0 && size === n))
      ) {
        throw new Error(
          `unsupported block ${i}: bflags=0x${bflags.toString(16)} size=${size} n=${n}`,
        );
      }

      totalUncompressed += size;
      if (totalUncompressed > resolved.maxUncompressedBytes) {
        throw new Error(
          `uncompressed payload exceeds maxUncompressedBytes (${totalUncompressed} > ${resolved.maxUncompressedBytes})`,
        );
      }

      const slice = raw.subarray(offset, offset + n);
      chunks.push(bflags === 5 ? expandBundleChunk(stream, slice, size, true) : slice);
      offset += n;
    }

    if (pos + 4 > info.length) {
      throw new Error("truncated directory node count");
    }
    const nodesCount = (ror32(info.readUInt32BE(pos), 18) ^ 0x9d96a7f1) >>> 0;
    pos += 4;
    if (nodesCount > Math.floor((info.length - pos) / MIN_NODE_BYTES)) {
      throw new Error(`invalid directory node count ${nodesCount}`);
    }

    const nodes: DirectoryNode[] = [];
    for (let i = 0; i < nodesCount; i++) {
      if (pos + 16 > info.length) {
        throw new Error(`truncated directory node header at index ${i}`);
      }
      const w0 = info.readUInt32BE(pos);
      const w1 = info.readUInt32BE(pos + 4);
      const w3 = info.readUInt32BE(pos + 12);
      pos += 16;

      const nul = info.indexOf(0, pos);
      if (nul === -1) {
        throw new Error(`unterminated directory node path at index ${i}`);
      }
      if (nul + 5 > info.length) {
        throw new Error(`truncated directory node trailer at index ${i}`);
      }

      const pathBytes = Buffer.allocUnsafe(nul - pos);
      for (let k = 0; k < nul - pos; k++) {
        pathBytes[k] = info[pos + k]! ^ (0x97 ^ (k & 0xff));
      }
      const path = pathBytes.toString("utf8");
      pos = nul + 5;

      const size = ror32((w1 ^ 0xca08e58b) >>> 0, 18);
      const nodeOffset = ror32((w3 ^ 0xca08e58b) >>> 0, 18);
      const nodeFlags = ror32(
        (w0 ^ 0x6bfd453f ^ ((size << 4) >>> 0) ^ ((size << 20) >>> 0)) >>> 0,
        18,
      );
      nodes.push({ offset: nodeOffset, size, flags: nodeFlags, path });
    }

    if (pos !== info.length) {
      throw new Error(`trailing bundle info bytes: ${pos}/${info.length}`);
    }

    const payload = Buffer.concat(chunks);
    for (const node of nodes) {
      validateNodeBounds(node, payload.length);
    }

    const unityfs = assembleStandardUnityFS(payload, nodes);
    return {
      status: "ok",
      unityfs,
      nodes,
      blockCount: count,
      payloadBytes: payload.length,
    };
  };
}
