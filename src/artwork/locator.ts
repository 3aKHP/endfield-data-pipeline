/**
 * Artwork asset path locator backed by `StringPathHash.bin` and `manifest.hgmmap`.
 *
 * Parses the same binary layout as the reading locator without modifying it or
 * sharing its dialogue bundle size caps, filtering to artwork asset prefixes
 * with deterministic UTF-16 code unit ordering.
 */
import { brotliDecompressSync } from "node:zlib";
import { GROUPS } from "../reading/groups.js";
import type { VfsDirectorySource } from "../reading/source.js";

export const ARTWORK_ASSET_PREFIXES = {
  portrait: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/CharacterPortrait/",
  poster: "Assets/Beyond/DynamicAssets/Gameplay/UI/Textures/SpaceShip/ImagePoster/LargeSize/",
  sns: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/SNS/Picture/",
  reading: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/Reading/",
} as const;

export interface LocatedAsset {
  assetPath: string;
  bundleFile: string;
}

export interface ArtworkAssetIndex {
  byPath: Map<string, string>;
  byLowerPath: Map<string, LocatedAsset>;
  listByPrefix(prefix: string): LocatedAsset[];
  resolve(assetPath: string): LocatedAsset | null;
}

const MANIFEST_MAGIC = 0xff11ff11;
const MANIFEST_HEADER_BYTES = 156;
// Real `manifest.hgmmap` is ~53 MiB brotli-compressed (~153 MiB decompressed);
// cap at 512 MiB for future game growth headroom while still bounding decompression bombs.
const MANIFEST_MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const BUNDLE_FILE_PATTERN = /^(main|initial)\/[a-f0-9]{24}\.ab$/i;

function readWideString(b: Buffer, p: number): string {
  if (p < 0 || p + 6 > b.length) {
    throw new Error("invalid path record");
  }
  const n = b.readUInt32LE(p);
  if (n % 2 !== 0 || n > 8192 || p + 4 + n + 2 > b.length || b.readUInt16LE(p + 4 + n) !== 0) {
    throw new Error("invalid path record");
  }
  return b.toString("utf16le", p + 4, p + 4 + n);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Parse `StringPathHash.bin` and brotli-compressed `manifest.hgmmap` into an
 * indexed artwork asset lookup table filtered by case-insensitive `prefixes`.
 */
export function buildArtworkAssetIndex(
  pathsBuf: Buffer,
  manifestBuf: Buffer,
  prefixes?: readonly string[],
): ArtworkAssetIndex {
  const table = brotliDecompressSync(manifestBuf, {
    maxOutputLength: MANIFEST_MAX_UNCOMPRESSED_BYTES,
  });
  if (pathsBuf.length < 8 || table.length < MANIFEST_HEADER_BYTES + 4) {
    throw new Error("unknown format");
  }
  const names = pathsBuf.readUInt32LE(0);
  const count = pathsBuf.readUInt32LE(4);
  if (
    names !== 8 + count * 24 ||
    names > pathsBuf.length ||
    table.readUInt32LE(0) !== MANIFEST_MAGIC
  ) {
    throw new Error("unknown format");
  }

  let at = MANIFEST_HEADER_BYTES;
  function section(size: number): { start: number; n: number } {
    if (at + 8 > table.length) {
      throw new Error("unexpected map shape");
    }
    const bytes = table.readUInt32LE(at);
    const n = table.readUInt32LE(at + 4);
    if (bytes !== 4 + n * size || at + 4 + bytes > table.length) {
      throw new Error("unexpected map shape");
    }
    const start = at + 8;
    at += 4 + bytes;
    return { start, n };
  }

  const assets = section(32);
  const bundles = section(56);
  const list = section(48);
  if (at + 4 > table.length) {
    throw new Error("invalid directory");
  }
  const base = at + 4;
  if (list.n !== bundles.n || base + table.readUInt32LE(at) > table.length) {
    throw new Error("invalid directory");
  }

  const activePrefixes = (prefixes ?? Object.values(ARTWORK_ASSET_PREFIXES)).map((p) =>
    p.toLowerCase(),
  );

  const wanted = new Map<bigint, string>();
  for (let i = 0; i < count; i++) {
    const pos = 8 + count * 8 + 16 * i;
    const assetPath = readWideString(pathsBuf, names + pathsBuf.readUInt32LE(pos + 8));
    const lowerPath = assetPath.toLowerCase();
    if (activePrefixes.some((prefix) => lowerPath.startsWith(prefix))) {
      wanted.set(pathsBuf.readBigUInt64LE(pos), assetPath);
    }
  }

  const located: LocatedAsset[] = [];
  for (let i = 0; i < assets.n; i++) {
    const pos = assets.start + 8 * assets.n + 24 * i;
    const assetPath = wanted.get(table.readBigUInt64LE(pos));
    if (!assetPath) continue;
    const index = table.readUInt32LE(pos + 12);
    const row = list.start + 48 * index;
    if (index >= list.n || table.readUInt32LE(row) !== index) {
      throw new Error("bad bundle index");
    }
    const bundleFile = readWideString(table, base + table.readUInt32LE(row + 4));
    if (!BUNDLE_FILE_PATTERN.test(bundleFile)) {
      throw new Error("bad bundle name");
    }
    located.push({ assetPath, bundleFile });
  }

  located.sort((a, b) => compareCodeUnits(a.assetPath, b.assetPath));

  const byPath = new Map<string, string>();
  const byLowerPath = new Map<string, LocatedAsset>();
  for (const item of located) {
    byPath.set(item.assetPath, item.bundleFile);
    byLowerPath.set(item.assetPath.toLowerCase(), item);
  }

  return {
    byPath,
    byLowerPath,
    listByPrefix(prefix: string): LocatedAsset[] {
      const lower = prefix.toLowerCase();
      const out: LocatedAsset[] = [];
      for (const item of located) {
        if (item.assetPath.toLowerCase().startsWith(lower)) {
          out.push(item);
        }
      }
      return out;
    },
    resolve(assetPath: string): LocatedAsset | null {
      const exact = byPath.get(assetPath);
      if (exact !== undefined) return { assetPath, bundleFile: exact };
      return byLowerPath.get(assetPath.toLowerCase()) ?? null;
    },
  };
}

/**
 * Load `StringPathHash.bin` and `manifest.hgmmap` through `VfsDirectorySource`
 * so both metadata files are recorded in `source.selection()`.
 */
export function loadArtworkAssetIndex(
  source: VfsDirectorySource,
  prefixes?: readonly string[],
): ArtworkAssetIndex {
  const pathEntry =
    source.entryBySuffix(GROUPS.pathHash, "/StringPathHash.bin") ??
    source.entryBySuffix(GROUPS.pathHash, "StringPathHash.bin");
  if (!pathEntry) {
    throw new Error(`VFS group ${GROUPS.pathHash} has no StringPathHash.bin`);
  }
  const manifestEntry =
    source.entryBySuffix(GROUPS.bundleManifest, "/manifest.hgmmap") ??
    source.entryBySuffix(GROUPS.bundleManifest, "manifest.hgmmap");
  if (!manifestEntry) {
    throw new Error(`VFS group ${GROUPS.bundleManifest} has no manifest.hgmmap`);
  }
  const pathsBuf = source.read(GROUPS.pathHash, pathEntry.name);
  const manifestBuf = source.read(GROUPS.bundleManifest, manifestEntry.name);
  return buildArtworkAssetIndex(pathsBuf, manifestBuf, prefixes);
}
