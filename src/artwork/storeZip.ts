/**
 * Strict deterministic non-ZIP64 `STORE` ZIP writer and reader per
 * `efdp-artwork/v1` §6.
 *
 * Guarantees byte-identical archives across platforms and rejects every
 * container hazard: compression, ZIP64, Extra Fields, Data Descriptors,
 * comments, path traversal, overlapping ranges, duplicate members, or
 * LFH/CD/EOCD mismatches.
 */
import { compareCodeUnits, crc32, hasValidImageMagic, sha256Hex } from "./canonical.js";

export const ARTWORK_PART_MAX_BYTES = 512 * 1024 * 1024;
export const ARTWORK_PART_MAX_MEMBERS = 65534;
export const ZIP_LOCAL_HEADER_FIXED_BYTES = 30;
export const ARTWORK_MEMBER_PATTERN =
  /^objects\/([0-9a-f]{2})\/([0-9a-f]{64})\.(webp|png)$/;

const LFH_SIG = 0x04034b50;
const CD_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP_VERSION = 20;
const ZIP_MOD_TIME = 0x0000;
const ZIP_MOD_DATE = 0x0021; // 1980-01-01 00:00:00
const LFH_FIXED_BYTES = ZIP_LOCAL_HEADER_FIXED_BYTES;
const CD_FIXED_BYTES = 46;
const EOCD_FIXED_BYTES = 22;

export class StoreZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreZipError";
  }
}

export interface StoreZipInput {
  member: string;
  data: Uint8Array;
}

export interface StoreZipEntryInfo {
  member: string;
  sha256: string;
  ext: "webp" | "png";
  mime: "image/webp" | "image/png";
  localHeaderOffset: number;
  offset: number;
  bytes: number;
  crc32: number;
}

export interface BuiltStoreZip {
  bytes: Uint8Array;
  sha256: string;
  entries: StoreZipEntryInfo[];
}

export interface VerifyStoreZipOptions {
  /** Verify every member's CRC-32, SHA-256 and image magic bytes (default true). */
  verifyPayloads?: boolean;
  /** Maximum permitted archive byte length (default 512 MiB). */
  maxBytes?: number;
}

const asciiEncoder = new TextEncoder();

function decodeStrictAscii(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b > 0x7f) {
      throw new StoreZipError(`non-ASCII byte 0x${b.toString(16)} in member name`);
    }
    out += String.fromCharCode(b);
  }
  return out;
}

/** Parse and validate a strict `objects/<xx>/<64hex>.<ext>` member path. */
export function parseMemberPath(member: string): {
  prefix: string;
  sha256: string;
  ext: "webp" | "png";
  mime: "image/webp" | "image/png";
} {
  const match = ARTWORK_MEMBER_PATTERN.exec(member);
  if (!match) {
    throw new StoreZipError(`invalid artwork member path: ${JSON.stringify(member)}`);
  }
  const prefix = match[1]!;
  const hash = match[2]!;
  const ext = match[3] as "webp" | "png";
  if (hash.slice(0, 2) !== prefix) {
    throw new StoreZipError(`member prefix ${prefix} does not match sha256 ${hash}`);
  }
  return {
    prefix,
    sha256: hash,
    ext,
    mime: ext === "webp" ? "image/webp" : "image/png",
  };
}

/**
 * Build a deterministic strict `STORE` ZIP archive from artwork objects,
 * then immediately re-read and verify it before returning member offsets.
 */
export function buildStoreZip(inputs: ReadonlyArray<StoreZipInput>): BuiltStoreZip {
  if (inputs.length === 0) {
    throw new StoreZipError("cannot build an empty STORE ZIP part");
  }
  if (inputs.length > ARTWORK_PART_MAX_MEMBERS) {
    throw new StoreZipError(`member count ${inputs.length} exceeds ${ARTWORK_PART_MAX_MEMBERS}`);
  }

  const sorted = [...inputs].sort((a, b) => compareCodeUnits(a.member, b.member));
  const prepared: Array<{
    member: string;
    nameBytes: Uint8Array;
    data: Uint8Array;
    crc: number;
    sha256: string;
    ext: "webp" | "png";
    mime: "image/webp" | "image/png";
    localHeaderOffset: number;
    offset: number;
  }> = [];

  let cursor = 0;
  let cdBytesTotal = 0;

  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i]!;
    if (i > 0 && item.member === sorted[i - 1]!.member) {
      throw new StoreZipError(`duplicate member in STORE ZIP: ${item.member}`);
    }
    const parsed = parseMemberPath(item.member);
    if (item.data.length === 0) {
      throw new StoreZipError(`member ${item.member} has zero bytes`);
    }
    if (!hasValidImageMagic(item.data, parsed.mime)) {
      throw new StoreZipError(`member ${item.member} failed ${parsed.mime} magic check`);
    }
    const actualSha = sha256Hex(item.data);
    if (actualSha !== parsed.sha256) {
      throw new StoreZipError(
        `member ${item.member} sha256 mismatch: expected ${parsed.sha256}, got ${actualSha}`,
      );
    }

    const nameBytes = asciiEncoder.encode(item.member);
    const localHeaderOffset = cursor;
    const offset = localHeaderOffset + LFH_FIXED_BYTES + nameBytes.length;
    cursor = offset + item.data.length;
    cdBytesTotal += CD_FIXED_BYTES + nameBytes.length;

    prepared.push({
      member: item.member,
      nameBytes,
      data: item.data,
      crc: crc32(item.data),
      sha256: parsed.sha256,
      ext: parsed.ext,
      mime: parsed.mime,
      localHeaderOffset,
      offset,
    });
  }

  const cdOffset = cursor;
  const totalBytes = cdOffset + cdBytesTotal + EOCD_FIXED_BYTES;
  if (totalBytes > ARTWORK_PART_MAX_BYTES) {
    throw new StoreZipError(
      `STORE ZIP size ${totalBytes} exceeds hard limit ${ARTWORK_PART_MAX_BYTES}`,
    );
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // Local file headers + payloads
  for (const item of prepared) {
    const pos = item.localHeaderOffset;
    view.setUint32(pos + 0, LFH_SIG, true);
    view.setUint16(pos + 4, ZIP_VERSION, true);
    view.setUint16(pos + 6, 0, true);
    view.setUint16(pos + 8, 0, true); // STORE
    view.setUint16(pos + 10, ZIP_MOD_TIME, true);
    view.setUint16(pos + 12, ZIP_MOD_DATE, true);
    view.setUint32(pos + 14, item.crc, true);
    view.setUint32(pos + 18, item.data.length, true);
    view.setUint32(pos + 22, item.data.length, true);
    view.setUint16(pos + 26, item.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true); // extra field length
    out.set(item.nameBytes, pos + LFH_FIXED_BYTES);
    out.set(item.data, item.offset);
  }

  // Central directory
  let cdPos = cdOffset;
  for (const item of prepared) {
    view.setUint32(cdPos + 0, CD_SIG, true);
    view.setUint16(cdPos + 4, ZIP_VERSION, true); // version made by
    view.setUint16(cdPos + 6, ZIP_VERSION, true); // version needed
    view.setUint16(cdPos + 8, 0, true);
    view.setUint16(cdPos + 10, 0, true); // STORE
    view.setUint16(cdPos + 12, ZIP_MOD_TIME, true);
    view.setUint16(cdPos + 14, ZIP_MOD_DATE, true);
    view.setUint32(cdPos + 16, item.crc, true);
    view.setUint32(cdPos + 20, item.data.length, true);
    view.setUint32(cdPos + 24, item.data.length, true);
    view.setUint16(cdPos + 28, item.nameBytes.length, true);
    view.setUint16(cdPos + 30, 0, true); // extra
    view.setUint16(cdPos + 32, 0, true); // comment
    view.setUint16(cdPos + 34, 0, true); // disk start
    view.setUint16(cdPos + 36, 0, true); // internal attrs
    view.setUint32(cdPos + 38, 0, true); // external attrs
    view.setUint32(cdPos + 42, item.localHeaderOffset, true);
    out.set(item.nameBytes, cdPos + CD_FIXED_BYTES);
    cdPos += CD_FIXED_BYTES + item.nameBytes.length;
  }

  // EOCD
  view.setUint32(cdPos + 0, EOCD_SIG, true);
  view.setUint16(cdPos + 4, 0, true);
  view.setUint16(cdPos + 6, 0, true);
  view.setUint16(cdPos + 8, prepared.length, true);
  view.setUint16(cdPos + 10, prepared.length, true);
  view.setUint32(cdPos + 12, cdBytesTotal, true);
  view.setUint32(cdPos + 16, cdOffset, true);
  view.setUint16(cdPos + 20, 0, true); // archive comment length

  // Read-back self-verification per contract §6.5
  const verified = verifyStoreZip(out, { verifyPayloads: true });
  return {
    bytes: out,
    sha256: sha256Hex(out),
    entries: verified,
  };
}

/**
 * Verify a strict `STORE` ZIP archive in memory and return all member descriptors.
 * Never performs filesystem extraction.
 */
export function verifyStoreZip(
  zipBytes: Uint8Array,
  options: VerifyStoreZipOptions = {},
): StoreZipEntryInfo[] {
  const maxBytes = options.maxBytes ?? ARTWORK_PART_MAX_BYTES;
  const verifyPayloads = options.verifyPayloads ?? true;

  if (zipBytes.length < EOCD_FIXED_BYTES) {
    throw new StoreZipError(`ZIP too small (${zipBytes.length} bytes)`);
  }
  if (zipBytes.length > maxBytes) {
    throw new StoreZipError(`ZIP size ${zipBytes.length} exceeds limit ${maxBytes}`);
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdPos = zipBytes.length - EOCD_FIXED_BYTES;
  if (view.getUint32(eocdPos, true) !== EOCD_SIG) {
    throw new StoreZipError("missing EOCD signature at exact archive tail (archive comments/ZIP64 forbidden)");
  }

  const diskNumber = view.getUint16(eocdPos + 4, true);
  const cdStartDisk = view.getUint16(eocdPos + 6, true);
  const entriesOnDisk = view.getUint16(eocdPos + 8, true);
  const totalEntries = view.getUint16(eocdPos + 10, true);
  const cdSize = view.getUint32(eocdPos + 12, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  const commentLen = view.getUint16(eocdPos + 20, true);

  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new StoreZipError("multi-disk ZIP archives are forbidden");
  }
  if (commentLen !== 0) {
    throw new StoreZipError("ZIP archive comments are forbidden");
  }
  if (
    entriesOnDisk !== totalEntries ||
    totalEntries === 0 ||
    totalEntries >= 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new StoreZipError("invalid or ZIP64 EOCD counts/offsets");
  }
  if (cdOffset + cdSize !== eocdPos) {
    throw new StoreZipError(
      `central directory [${cdOffset}, ${cdOffset + cdSize}) does not end at EOCD ${eocdPos}`,
    );
  }

  const entries: StoreZipEntryInfo[] = [];
  let cdPos = cdOffset;
  let expectedLocalPos = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cdPos + CD_FIXED_BYTES > eocdPos) {
      throw new StoreZipError(`truncated central directory entry #${i}`);
    }
    if (view.getUint32(cdPos + 0, true) !== CD_SIG) {
      throw new StoreZipError(`invalid central directory signature at entry #${i}`);
    }

    const versionMadeBy = view.getUint16(cdPos + 4, true);
    const versionNeeded = view.getUint16(cdPos + 6, true);
    const flags = view.getUint16(cdPos + 8, true);
    const method = view.getUint16(cdPos + 10, true);
    const modTime = view.getUint16(cdPos + 12, true);
    const modDate = view.getUint16(cdPos + 14, true);
    const expectedCrc = view.getUint32(cdPos + 16, true);
    const compressedSize = view.getUint32(cdPos + 20, true);
    const uncompressedSize = view.getUint32(cdPos + 24, true);
    const nameLen = view.getUint16(cdPos + 28, true);
    const extraLen = view.getUint16(cdPos + 30, true);
    const fileCommentLen = view.getUint16(cdPos + 32, true);
    const diskStart = view.getUint16(cdPos + 34, true);
    const internalAttrs = view.getUint16(cdPos + 36, true);
    const externalAttrs = view.getUint32(cdPos + 38, true);
    const localHeaderOffset = view.getUint32(cdPos + 42, true);

    if (versionMadeBy !== ZIP_VERSION || versionNeeded !== ZIP_VERSION) {
      throw new StoreZipError(`unexpected ZIP version at entry #${i}: ${versionMadeBy}/${versionNeeded}`);
    }
    if (flags !== 0 || method !== 0) {
      throw new StoreZipError(`non-STORE or flagged entry #${i}: flags=${flags}, method=${method}`);
    }
    if (modTime !== ZIP_MOD_TIME || modDate !== ZIP_MOD_DATE) {
      throw new StoreZipError(`non-canonical timestamp at entry #${i}`);
    }
    if (extraLen !== 0 || fileCommentLen !== 0) {
      throw new StoreZipError(`extra fields and file comments are forbidden (entry #${i})`);
    }
    if (diskStart !== 0 || internalAttrs !== 0 || externalAttrs !== 0) {
      throw new StoreZipError(`non-zero disk/attributes forbidden (entry #${i})`);
    }
    if (compressedSize !== uncompressedSize || compressedSize === 0 || compressedSize === 0xffffffff) {
      throw new StoreZipError(`invalid STORE payload size at entry #${i}`);
    }
    if (cdPos + CD_FIXED_BYTES + nameLen > eocdPos) {
      throw new StoreZipError(`central directory filename out of bounds at entry #${i}`);
    }

    const nameSlice = zipBytes.subarray(cdPos + CD_FIXED_BYTES, cdPos + CD_FIXED_BYTES + nameLen);
    const member = decodeStrictAscii(nameSlice);
    const parsed = parseMemberPath(member);

    if (i > 0) {
      const cmp = compareCodeUnits(entries[i - 1]!.member, member);
      if (cmp === 0) throw new StoreZipError(`duplicate member: ${member}`);
      if (cmp > 0) throw new StoreZipError(`members not sorted by UTF-16 code unit: ${member}`);
    }

    // Strict contiguous layout with zero gaps or overlaps
    if (localHeaderOffset !== expectedLocalPos) {
      throw new StoreZipError(
        `member ${member} local header offset ${localHeaderOffset} != expected ${expectedLocalPos}`,
      );
    }
    const dataOffset = localHeaderOffset + LFH_FIXED_BYTES + nameLen;
    const dataEnd = dataOffset + uncompressedSize;
    if (dataEnd > cdOffset) {
      throw new StoreZipError(`member ${member} payload [${dataOffset}, ${dataEnd}) exceeds CD offset ${cdOffset}`);
    }

    // Cross-check Local File Header
    if (view.getUint32(localHeaderOffset + 0, true) !== LFH_SIG) {
      throw new StoreZipError(`missing LFH signature for ${member}`);
    }
    if (
      view.getUint16(localHeaderOffset + 4, true) !== ZIP_VERSION ||
      view.getUint16(localHeaderOffset + 6, true) !== 0 ||
      view.getUint16(localHeaderOffset + 8, true) !== 0 ||
      view.getUint16(localHeaderOffset + 10, true) !== ZIP_MOD_TIME ||
      view.getUint16(localHeaderOffset + 12, true) !== ZIP_MOD_DATE ||
      view.getUint32(localHeaderOffset + 14, true) !== expectedCrc ||
      view.getUint32(localHeaderOffset + 18, true) !== uncompressedSize ||
      view.getUint32(localHeaderOffset + 22, true) !== uncompressedSize ||
      view.getUint16(localHeaderOffset + 26, true) !== nameLen ||
      view.getUint16(localHeaderOffset + 28, true) !== 0
    ) {
      throw new StoreZipError(`LFH/CD header mismatch for ${member}`);
    }
    for (let k = 0; k < nameLen; k++) {
      if (zipBytes[localHeaderOffset + LFH_FIXED_BYTES + k] !== nameSlice[k]) {
        throw new StoreZipError(`LFH/CD filename mismatch for ${member}`);
      }
    }

    if (verifyPayloads) {
      const payload = zipBytes.subarray(dataOffset, dataEnd);
      if (crc32(payload) !== expectedCrc) {
        throw new StoreZipError(`CRC-32 mismatch for ${member}`);
      }
      if (!hasValidImageMagic(payload, parsed.mime)) {
        throw new StoreZipError(`invalid ${parsed.mime} magic bytes for ${member}`);
      }
      if (sha256Hex(payload) !== parsed.sha256) {
        throw new StoreZipError(`SHA-256 mismatch for ${member}`);
      }
    }

    entries.push({
      member,
      sha256: parsed.sha256,
      ext: parsed.ext,
      mime: parsed.mime,
      localHeaderOffset,
      offset: dataOffset,
      bytes: uncompressedSize,
      crc32: expectedCrc,
    });

    expectedLocalPos = dataEnd;
    cdPos += CD_FIXED_BYTES + nameLen;
  }

  if (cdPos !== eocdPos) {
    throw new StoreZipError(`trailing bytes in central directory: ${eocdPos - cdPos}`);
  }
  if (expectedLocalPos !== cdOffset) {
    throw new StoreZipError(
      `gap between last payload (${expectedLocalPos}) and central directory (${cdOffset})`,
    );
  }

  return entries;
}

/** Slice a verified member payload directly by offset and byte length, validating digest and magic. */
export function sliceVerifiedMember(
  zipBytes: Uint8Array,
  member: string,
  offset: number,
  bytes: number,
): Uint8Array {
  const parsed = parseMemberPath(member);
  const minOffset = LFH_FIXED_BYTES + member.length;
  if (!Number.isSafeInteger(offset) || offset < minOffset) {
    throw new StoreZipError(`member ${member} offset ${offset} below minimum ${minOffset}`);
  }
  if (!Number.isSafeInteger(bytes) || bytes < 1 || offset + bytes > zipBytes.length) {
    throw new StoreZipError(`member ${member} slice [${offset}, ${offset + bytes}) out of bounds`);
  }
  const slice = zipBytes.subarray(offset, offset + bytes);
  if (!hasValidImageMagic(slice, parsed.mime)) {
    throw new StoreZipError(`member ${member} failed ${parsed.mime} magic validation`);
  }
  const actualSha = sha256Hex(slice);
  if (actualSha !== parsed.sha256) {
    throw new StoreZipError(
      `member ${member} digest mismatch: expected ${parsed.sha256}, got ${actualSha}`,
    );
  }
  return slice;
}
