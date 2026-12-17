/**
 * VFS catalog (`.blc`) parser and logical-file ChaCha20 decryptor.
 *
 * Adapted from `mary-ext/endfield-kitchensink` (0BSD).
 */

import { chacha20Xor } from "./chacha20.js";

const CATALOG_HEAD_LENGTH = 12;

export interface VfsFileEntry {
  /** Logical path, e.g. `Data/TableCfg/CharacterTable.bytes`. */
  name: string;
  /** Uppercase hex MD5 of the `.chk` chunk holding this file. */
  chunkMd5: string;
  /** Uppercase hex MD5 of the decrypted logical file bytes. */
  dataMd5: string;
  /** Byte offset within the `.chk` chunk. */
  offset: number;
  /** Byte length of the logical file. */
  length: number;
  blockType: number;
  /** Per-file ChaCha20 seed, or `null` when stored unencrypted. */
  ivSeed: bigint | null;
}

export interface VfsCatalog {
  version: number;
  codeVersion: number;
  groupName: string;
  groupHash: string;
  blockType: number;
  fileCount: number;
  chunksLength: number;
  files: Map<string, VfsFileEntry>;
}

function toUpperHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex").toUpperCase();
}

class LeReader {
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  private ensure(n: number): void {
    if (this.offset + n > this.bytes.length) {
      throw new Error(
        `Unexpected EOF in VFS catalog at offset ${this.offset} (need ${n} bytes)`,
      );
    }
  }

  skip(n: number): void {
    this.ensure(n);
    this.offset += n;
  }

  u8(): number {
    this.ensure(1);
    return this.bytes[this.offset++]!;
  }

  bool(): boolean {
    return this.u8() !== 0;
  }

  i16(): number {
    this.ensure(2);
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i32(): number {
    this.ensure(4);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  u32(): number {
    this.ensure(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  i64(): bigint {
    this.ensure(8);
    const v = this.view.getBigInt64(this.offset, true);
    this.offset += 8;
    return v;
  }

  i64Number(): number {
    const v = this.i64();
    const n = Number(v);
    if (!Number.isSafeInteger(n)) {
      throw new Error(`Unsafe int64 value in VFS catalog: ${v.toString()}`);
    }
    return n;
  }

  slice(n: number): Uint8Array {
    this.ensure(n);
    const out = this.bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  shortString(): string {
    const len = this.i16();
    if (len < 0) {
      throw new Error(
        `Negative string length (${len}) in VFS catalog at offset ${this.offset - 2}`,
      );
    }
    return Buffer.from(this.slice(len)).toString("utf-8");
  }
}

/**
 * Decrypt and parse a `.blc` catalog buffer.
 */
export function parseVfsCatalog(raw: Uint8Array, key: Uint8Array): VfsCatalog {
  if (key.length !== 32) {
    throw new Error(`VFS key must be 32 bytes, got ${key.length}`);
  }
  if (raw.length <= CATALOG_HEAD_LENGTH) {
    throw new Error(`VFS catalog is too short (${raw.length} bytes)`);
  }

  const plain = new Uint8Array(raw.length);
  plain.set(raw.subarray(0, CATALOG_HEAD_LENGTH));
  chacha20Xor(
    key,
    raw.subarray(0, CATALOG_HEAD_LENGTH),
    1,
    raw.subarray(CATALOG_HEAD_LENGTH),
    plain.subarray(CATALOG_HEAD_LENGTH),
  );

  const r = new LeReader(plain);
  const version = r.u32();
  if (version === 0 || version > 100) {
    throw new Error(`Unexpected VFS catalog version: ${version}`);
  }
  r.offset = CATALOG_HEAD_LENGTH;

  const codeVersion = r.u32();
  if (codeVersion !== 4 && codeVersion !== 5) {
    throw new Error(
      `Unknown VFS catalog codeVersion ${codeVersion}; verify EFDP_VFS_KEY.`,
    );
  }
  const tagLength = codeVersion === 5 ? 8 : 4;
  r.skip(4);

  const groupName = r.shortString();
  const groupHash = toUpperHex(r.slice(8).subarray(0, 4));
  const fileCount = r.i32();
  const chunksLength = r.i64Number();
  const blockType = r.u8();
  const chunkCount = r.i32();

  if (fileCount < 0 || chunkCount < 0 || chunkCount > 100_000) {
    throw new Error(
      `Implausible VFS catalog counts: fileCount=${fileCount}, chunkCount=${chunkCount}`,
    );
  }

  const files = new Map<string, VfsFileEntry>();

  for (let c = 0; c < chunkCount; c++) {
    // chunk header: chunkMd5 (16) + contentMd5 (16) + length (i64) + blockType (u8) + tag
    r.skip(32);
    const chunkLen = r.i64Number();
    r.skip(1 + tagLength);

    const itemCount = r.i32();
    if (itemCount < 0) {
      throw new Error(`Negative file count (${itemCount}) in chunk #${c}`);
    }

    for (let i = 0; i < itemCount; i++) {
      const name = r.shortString();
      r.skip(8); // name hash
      const entryChunkMd5 = toUpperHex(r.slice(16));
      const dataMd5 = toUpperHex(r.slice(16));
      const offset = r.i64Number();
      const length = r.i64Number();
      const entryBlockType = r.u8();
      const encrypted = r.bool();
      const ivSeed = encrypted ? r.i64() : null;
      r.skip(tagLength);

      if (offset < 0 || length < 0 || offset + length > chunkLen) {
        throw new Error(
          `VFS entry ${name} lies outside its chunk (${offset}+${length} > ${chunkLen})`,
        );
      }
      files.set(name, {
        name,
        chunkMd5: entryChunkMd5,
        dataMd5,
        offset,
        length,
        blockType: entryBlockType,
        ivSeed,
      });
    }
  }

  if (files.size !== fileCount) {
    throw new Error(
      `VFS catalog file count mismatch: declared=${fileCount}, parsed=${files.size}`,
    );
  }

  return {
    version,
    codeVersion,
    groupName,
    groupHash,
    blockType,
    fileCount,
    chunksLength,
    files,
  };
}

/**
 * Decrypt a full logical file buffer in place using its VFS catalog entry.
 */
export function decryptVfsFileInPlace(
  data: Uint8Array,
  catalogVersion: number,
  entry: VfsFileEntry,
  key: Uint8Array,
): Uint8Array {
  if (entry.ivSeed === null) {
    return data;
  }
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  view.setUint32(0, catalogVersion, true);
  view.setBigInt64(4, entry.ivSeed, true);
  return chacha20Xor(key, nonce, 1, data, data);
}
