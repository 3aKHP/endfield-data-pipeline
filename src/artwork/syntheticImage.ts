/** Pure-TS deterministic solid-color PNG, lossless VP8L WebP, and gzip encoders for test fixtures. */
import { deflateSync, gzipSync } from "node:zlib";
import { crc32, memberPathFor, sha256Hex, type ArtworkVariantName } from "./contract.js";
import type { SyntheticArtworkSpec } from "./fixtureSpecs.js";

export function encodeSolidPng(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number],
  hasAlpha: boolean,
): Uint8Array {
  const channels = hasAlpha ? 4 : 3;
  const stride = 1 + width * channels;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * channels;
      raw[p] = rgba[0];
      raw[p + 1] = rgba[1];
      raw[p + 2] = rgba[2];
      if (hasAlpha) raw[p + 3] = rgba[3];
    }
  }
  const compressed = deflateSync(raw, { level: 6 });

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = hasAlpha ? 6 : 2; // RGBA or RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    const crcVal = crc32(out.subarray(4, 8 + data.length));
    v.setUint32(8 + data.length, crcVal, false);
    return out;
  };

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const c1 = chunk("IHDR", ihdr);
  const c2 = chunk("IDAT", compressed);
  const c3 = chunk("IEND", new Uint8Array(0));
  const total = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let pos = 0;
  for (const part of [sig, c1, c2, c3]) {
    total.set(part, pos);
    pos += part.length;
  }
  return total;
}

/**
 * Deterministic solid-color lossless VP8L WebP encoder (RFC 9649).
 * Uses 5 single-symbol simple prefix trees so every pixel costs 0 bits while
 * remaining 100% standard decodable WebP across libwebp/Pillow/browsers.
 */
export function encodeSolidWebp(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number],
  hasAlpha: boolean,
): Uint8Array {
  const a = hasAlpha ? rgba[3] : 255;
  const bits: number[] = [];
  const pushBits = (value: number, count: number): void => {
    for (let i = 0; i < count; i++) bits.push((value >>> i) & 1);
  };

  pushBits(0, 1); // transform_present = 0
  pushBits(0, 1); // color_cache_used = 0
  pushBits(0, 1); // use_meta_prefix = 0

  // 5 prefix trees: Green, Red, Blue, Alpha, Distance (each 1-symbol simple 8-bit code)
  for (const sym of [rgba[1], rgba[0], rgba[2], a, 0]) {
    pushBits(1, 1); // is_simple = 1
    pushBits(0, 1); // num_symbols - 1 = 0
    pushBits(1, 1); // is_first_8bits = 1
    pushBits(sym & 0xff, 8);
  }

  const streamBytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) streamBytes[i >> 3] = (streamBytes[i >> 3]! | (1 << (i & 7))) & 0xff;
  }

  const vp8lPayload = new Uint8Array(5 + streamBytes.length);
  vp8lPayload[0] = 0x2f; // VP8L signature
  const headerBits =
    ((width - 1) & 0x3fff) |
    (((height - 1) & 0x3fff) << 14) |
    ((hasAlpha ? 1 : 0) << 28);
  new DataView(vp8lPayload.buffer).setUint32(1, headerBits >>> 0, true);
  vp8lPayload.set(streamBytes, 5);

  const paddedLen = vp8lPayload.length + (vp8lPayload.length % 2);
  const riffSize = 4 + 8 + paddedLen; // "WEBP" + "VP8L" header + padded payload
  const out = new Uint8Array(8 + riffSize);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, riffSize, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  out.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  view.setUint32(16, vp8lPayload.length, true);
  out.set(vp8lPayload, 20);
  return out;
}

/** Platform-independent deterministic gzip (zero mtime, OS=0xff). */
export function deterministicGzip(bytes: Uint8Array): Uint8Array {
  const gz = new Uint8Array(gzipSync(bytes, { level: 6 }));
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 0xff;
  return gz;
}


export interface EncodedVariantBlob {
  mime: "image/webp" | "image/png";
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  hasAlpha: boolean;
  member: string;
  data: Uint8Array;
}

function scaleDimensions(w: number, h: number, maxEdge: number): [number, number] {
  const longest = Math.max(w, h);
  if (longest <= maxEdge) return [w, h];
  const scale = maxEdge / longest;
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

export function encodeSpecVariants(spec: SyntheticArtworkSpec): Record<ArtworkVariantName, EncodedVariantBlob> {
  const [pw, ph] = scaleDimensions(spec.width, spec.height, 256);
  const [lw, lh] = scaleDimensions(spec.width, spec.height, 1024);
  const previewData = encodeSolidWebp(pw, ph, spec.rgba, spec.hasAlpha);
  const largeData = encodeSolidWebp(lw, lh, spec.rgba, spec.hasAlpha);
  const originalData = encodeSolidPng(spec.width, spec.height, spec.rgba, spec.hasAlpha);

  const mk = (
    mime: "image/webp" | "image/png",
    width: number,
    height: number,
    data: Uint8Array,
  ): EncodedVariantBlob => {
    const sha256 = sha256Hex(data);
    return {
      mime,
      width,
      height,
      bytes: data.length,
      sha256,
      hasAlpha: spec.hasAlpha,
      member: memberPathFor(sha256, mime),
      data,
    };
  };

  return {
    preview: mk("image/webp", pw, ph, previewData),
    large: mk("image/webp", lw, lh, largeData),
    original: mk("image/png", spec.width, spec.height, originalData),
  };
}
