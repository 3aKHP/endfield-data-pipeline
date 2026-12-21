/**
 * Incremental & compaction part packer for `efdp-artwork/v1` (§6).
 *
 * Groups unique encoded variants strictly within `(group, variant)` (never
 * sharing parts across groups), reuses immutable historical parts when a
 * baseline is provided (unless `compact` is enabled), packs new objects into
 * deterministic `STORE` ZIPs respecting per-variant target budgets and the
 * 512 MiB hard ceiling, and validates all generated files before writing.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ARTWORK_FILES,
  ARTWORK_PART_MAX_BYTES,
  ARTWORK_PART_MAX_MEMBERS,
  ARTWORK_REGION,
  ARTWORK_RULES,
  ARTWORK_SCHEMA,
  ARTWORK_VARIANTS,
  ArtworkContractError,
  artworkTag,
  buildStoreZip,
  compareCodeUnits,
  deriveBuildFingerprint,
  deriveGeneration,
  memberPathFor,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  partAssetName,
  partBucketKey,
  sha256Hex,
  sortArtworkReferences,
  validateArtworkPackage,
  type ArtworkCoverage,
  type ArtworkEligibilityMeta,
  type ArtworkEncoderMeta,
  type ArtworkEntry,
  type ArtworkIndex,
  type ArtworkManifest,
  type ArtworkPartRecord,
  type ArtworkPublishKind,
  type ArtworkReadingPairing,
  type ArtworkReference,
  type ArtworkSequenceMeta,
  type ArtworkSourceMeta,
  type ArtworkSubject,
  type ArtworkVariantEntry,
  type ArtworkVariantName,
  type ArtworkVersions,
} from "./contract.js";
import { buildArtworkCoverage, diffArtworkIndexes, type ArtworkDiffReport } from "./gate.js";
import { parseJsonNoDuplicateKeys } from "./strictJson.js";
import { deterministicGzip } from "./syntheticImage.js";

/** Default target part byte budgets per variant (`efdp-artwork/v1` §6.4). */
export const PART_TARGET_BYTES: Readonly<Record<ArtworkVariantName, number>> = {
  preview: 32 * 1024 * 1024,
  large: 64 * 1024 * 1024,
  original: 256 * 1024 * 1024,
};

export interface EncodedVariantInput {
  mime: "image/webp" | "image/png";
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  hasAlpha: boolean;
  /** Either in-memory bytes or a local file path to read on demand. */
  data?: Uint8Array;
  filePath?: string;
}

export interface PackArtworkItem {
  id: string;
  group: string;
  kind: string;
  title: string;
  subject: ArtworkSubject | null;
  variantHint: "m" | "f" | null;
  sequence: ArtworkSequenceMeta | null;
  references: ArtworkReference[];
  source: ArtworkSourceMeta;
  variants: Record<ArtworkVariantName, EncodedVariantInput>;
}

export interface BaselineReuseSource {
  tag: string;
  manifestSha256: string;
  manifest: ArtworkManifest;
  index: ArtworkIndex;
}

export interface PackArtworkOptions {
  publishKind: ArtworkPublishKind;
  versions: ArtworkVersions;
  revision: number;
  selected: string;
  indexDigests: Record<string, string>;
  readingPairing: ArtworkReadingPairing;
  eligibility: ArtworkEligibilityMeta;
  encoder: ArtworkEncoderMeta;
  producer: { name: string; version: string; commit: string | null };
  groups: string[];
  items: ReadonlyArray<PackArtworkItem>;
  baseline: BaselineReuseSource | null;
  /** Disable historical part reuse (compaction mode). */
  compact?: boolean;
  /** Optional custom target sizes (primarily for unit tests). */
  targetBytes?: Partial<Record<ArtworkVariantName, number>>;
  characterStats: { expectedEligible: number; located: number; decoded: number };
  snsStats: {
    expectedRefs: number;
    boundRefs: number;
    unboundTextRefs: number;
    orphanAssetsExcluded: number;
  };
  readingStats: { expectedTags: number; boundTags: number; expandedCandidates: number };
  skippedSummary: {
    preloadExcluded: number;
    unknownEligibility: number;
    lockedEncryptedReleased: number;
    decodeErrors: number;
  };
}

export interface PackedArtworkRelease {
  tag: string;
  manifest: ArtworkManifest;
  manifestBytes: Uint8Array;
  manifestSha256: string;
  index: ArtworkIndex;
  indexBytes: Uint8Array;
  indexGzipBytes: Uint8Array;
  coverage: ArtworkCoverage;
  coverageBytes: Uint8Array;
  diff: ArtworkDiffReport;
  /** Newly created part ZIPs (`releaseTag === tag`). */
  newParts: Map<string, Uint8Array>;
}

function readBlobBytes(v: EncodedVariantInput): Uint8Array {
  if (v.data) return v.data;
  if (v.filePath) return new Uint8Array(readFileSync(v.filePath));
  throw new ArtworkContractError(`encoded variant ${v.sha256} missing both data and filePath`);
}

interface ReuseEntry {
  part: ArtworkPartRecord;
  offset: number;
  bytes: number;
}

function buildReuseLookup(
  baseline: BaselineReuseSource,
  currentTag: string,
): Map<string, ReuseEntry> {
  const partsByBucket = new Map(
    baseline.manifest.parts.map((p) => [partBucketKey(p.group, p.variant, p.sha256), p]),
  );
  const lookup = new Map<string, ReuseEntry>();
  for (const art of baseline.index.artworks) {
    for (const variant of ARTWORK_VARIANTS) {
      const v = art.variants[variant];
      const part = partsByBucket.get(partBucketKey(art.group, variant, v.partSha256));
      if (!part) continue;
      // Never reuse parts tagged with the current release; repacking avoids 0-ZIP inconsistent releases.
      if (part.releaseTag === currentTag) continue;
      const key = `${art.group}:${variant}:${v.member}`;
      if (!lookup.has(key)) {
        lookup.set(key, { part, offset: v.offset, bytes: v.bytes });
      }
    }
  }
  return lookup;
}

function uniquePartAssetName(
  group: string,
  variant: ArtworkVariantName,
  sha256: string,
  usedAssets: ReadonlySet<string>,
): string {
  for (const prefixLen of [16, 24, 32, 64]) {
    const candidate = partAssetName(group, variant, sha256, prefixLen);
    if (!usedAssets.has(candidate)) return candidate;
  }
  throw new ArtworkContractError(`part asset name collision for ${sha256}`);
}

/**
 * Pack encoded artwork items into a complete `efdp-artwork/v1` release
 * (manifest, gzipped index, coverage, and new deterministic `STORE` ZIPs).
 */
export function packArtworkRelease(options: PackArtworkOptions): PackedArtworkRelease {
  const compact = options.compact ?? options.publishKind === "compaction";
  if (compact && options.publishKind !== "compaction") {
    throw new ArtworkContractError("compact=true requires publishKind='compaction'");
  }
  const tag = artworkTag(options.versions.res, options.revision);
  const reuseLookup =
    !compact && options.baseline
      ? buildReuseLookup(options.baseline, tag)
      : new Map<string, ReuseEntry>();

  const sortedItems = [...options.items].sort((a, b) => compareCodeUnits(a.id, b.id));
  const partRecordsByBucket = new Map<string, ArtworkPartRecord>();
  const newParts = new Map<string, Uint8Array>();
  const usedTagAssets = new Set<string>();
  const memberLocations = new Map<
    string,
    { partSha256: string; member: string; offset: number; bytes: number }
  >();

  for (const group of options.groups) {
    for (const variant of ARTWORK_VARIANTS) {
      const uniqueObjects = new Map<string, EncodedVariantInput>();
      for (const item of sortedItems) {
        if (item.group !== group) continue;
        const v = item.variants[variant];
        const member = memberPathFor(v.sha256, v.mime);
        if (!uniqueObjects.has(member)) uniqueObjects.set(member, v);
      }

      const toPack: Array<{ member: string; blob: EncodedVariantInput }> = [];
      const reusedCounts = new Map<string, number>();

      for (const [member, blob] of [...uniqueObjects.entries()].sort((a, b) =>
        compareCodeUnits(a[0], b[0]),
      )) {
        const poolKey = `${group}:${variant}:${member}`;
        const reused = reuseLookup.get(poolKey);
        if (reused && reused.bytes === blob.bytes) {
          const reusedBucketKey = partBucketKey(group, variant, reused.part.sha256);
          reusedCounts.set(reusedBucketKey, (reusedCounts.get(reusedBucketKey) ?? 0) + 1);
          if (!partRecordsByBucket.has(reusedBucketKey)) {
            partRecordsByBucket.set(reusedBucketKey, {
              ...reused.part,
              liveMembers: 0,
            });
          }
          memberLocations.set(poolKey, {
            partSha256: reused.part.sha256,
            member,
            offset: reused.offset,
            bytes: reused.bytes,
          });
        } else {
          toPack.push({ member, blob });
        }
      }

      for (const [bucketKey, count] of reusedCounts) {
        partRecordsByBucket.get(bucketKey)!.liveMembers += count;
      }

      if (toPack.length === 0) continue;

      // Greedy chunking respecting per-variant target budget & 512 MiB hard ceiling
      const targetBudget = options.targetBytes?.[variant] ?? PART_TARGET_BYTES[variant];
      const chunks: Array<Array<{ member: string; blob: EncodedVariantInput }>> = [];
      let currentChunk: Array<{ member: string; blob: EncodedVariantInput }> = [];
      let currentEstBytes = 22; // EOCD

      for (const entry of toPack) {
        const entryOverhead = 30 + 46 + entry.member.length * 2 + entry.blob.bytes;
        if (entryOverhead + 22 > ARTWORK_PART_MAX_BYTES) {
          throw new ArtworkContractError(
            `single artwork object ${entry.member} exceeds 512 MiB hard part ceiling`,
          );
        }
        const exceedsBudget =
          currentChunk.length > 0 &&
          (currentEstBytes + entryOverhead > targetBudget ||
            currentChunk.length >= ARTWORK_PART_MAX_MEMBERS);
        if (exceedsBudget) {
          chunks.push(currentChunk);
          currentChunk = [];
          currentEstBytes = 22;
        }
        currentChunk.push(entry);
        currentEstBytes += entryOverhead;
      }
      if (currentChunk.length > 0) chunks.push(currentChunk);

      for (const chunk of chunks) {
        const built = buildStoreZip(
          chunk.map((c) => ({ member: c.member, data: readBlobBytes(c.blob) })),
        );
        const bucketKey = partBucketKey(group, variant, built.sha256);
        if (partRecordsByBucket.has(bucketKey)) {
          throw new ArtworkContractError(
            `duplicate part SHA-256 ${built.sha256} within bucket (${group}, ${variant})`,
          );
        }
        const asset = uniquePartAssetName(group, variant, built.sha256, usedTagAssets);
        usedTagAssets.add(asset);
        partRecordsByBucket.set(bucketKey, {
          sha256: built.sha256,
          releaseTag: tag,
          asset,
          bytes: built.bytes.length,
          group,
          variant,
          members: built.entries.length,
          liveMembers: built.entries.length,
        });
        newParts.set(asset, built.bytes);
        for (const e of built.entries) {
          memberLocations.set(`${group}:${variant}:${e.member}`, {
            partSha256: built.sha256,
            member: e.member,
            offset: e.offset,
            bytes: e.bytes,
          });
        }
      }
    }
  }

  const artworks: ArtworkEntry[] = sortedItems.map((item) => {
    const mkVariant = (variant: ArtworkVariantName): ArtworkVariantEntry => {
      const v = item.variants[variant];
      const member = memberPathFor(v.sha256, v.mime);
      const loc = memberLocations.get(`${item.group}:${variant}:${member}`);
      if (!loc) {
        throw new ArtworkContractError(`missing packed location for ${item.id} (${variant})`);
      }
      return {
        mime: v.mime,
        width: v.width,
        height: v.height,
        bytes: v.bytes,
        sha256: v.sha256,
        hasAlpha: v.hasAlpha,
        partSha256: loc.partSha256,
        member: loc.member,
        offset: loc.offset,
      };
    };

    return {
      id: item.id,
      group: item.group,
      kind: item.kind,
      title: item.title,
      subject: item.subject,
      variantHint: item.variantHint,
      sequence: item.sequence,
      references: sortArtworkReferences(item.references),
      source: item.source,
      variants: {
        preview: mkVariant("preview"),
        large: mkVariant("large"),
        original: mkVariant("original"),
      },
    };
  });

  const generation = deriveGeneration({
    rules: ARTWORK_RULES,
    region: ARTWORK_REGION,
    artworks,
  });

  if (compact && options.baseline && generation !== options.baseline.manifest.generation) {
    throw new ArtworkContractError(
      `compaction generation mismatch: got ${generation}, baseline is ${options.baseline.manifest.generation}`,
    );
  }

  const indexObj: ArtworkIndex = {
    schema: ARTWORK_SCHEMA,
    rules: ARTWORK_RULES,
    region: ARTWORK_REGION,
    generation,
    artworks,
  };
  const indexBytes = new TextEncoder().encode(`${JSON.stringify(indexObj, null, 2)}\n`);
  const indexGzipBytes = deterministicGzip(indexBytes);

  const parts = [...partRecordsByBucket.values()].sort(
    (a, b) =>
      compareCodeUnits(a.group, b.group) ||
      compareCodeUnits(a.variant, b.variant) ||
      compareCodeUnits(a.sha256, b.sha256),
  );
  const currentTagParts = parts.filter((p) => p.releaseTag === tag).length;
  if (newParts.size !== currentTagParts) {
    throw new ArtworkContractError(
      `internal packer mismatch: emitted ${newParts.size} ZIP(s) for ${currentTagParts} current-tag part(s)`,
    );
  }

  const diff = diffArtworkIndexes(indexObj, options.baseline);
  const coverageObj = buildArtworkCoverage({
    tag,
    generation,
    selected: options.selected,
    artworks,
    parts,
    diff,
    characterStats: options.characterStats,
    snsStats: options.snsStats,
    readingStats: options.readingStats,
    skippedSummary: options.skippedSummary,
  });
  const coverageBytes = new TextEncoder().encode(`${JSON.stringify(coverageObj, null, 2)}\n`);

  const buildFingerprint = deriveBuildFingerprint({
    rules: ARTWORK_RULES,
    region: ARTWORK_REGION,
    selected: options.selected,
    eligibility: options.eligibility,
    encoder: options.encoder,
  });

  const manifestObj: ArtworkManifest = {
    schema: ARTWORK_SCHEMA,
    rules: ARTWORK_RULES,
    region: ARTWORK_REGION,
    publishKind: options.publishKind,
    versions: options.versions,
    revision: options.revision,
    generation,
    buildFingerprint,
    inputs: {
      selected: options.selected,
      indexes: options.indexDigests,
    },
    readingPairing: options.readingPairing,
    eligibility: options.eligibility,
    encoder: options.encoder,
    producer: options.producer,
    groups: options.groups,
    index: {
      bytes: indexBytes.length,
      sha256: sha256Hex(indexBytes),
      gzipBytes: indexGzipBytes.length,
      gzipSha256: sha256Hex(indexGzipBytes),
    },
    coverage: {
      bytes: coverageBytes.length,
      sha256: sha256Hex(coverageBytes),
    },
    parts,
  };
  const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifestObj, null, 2)}\n`);
  const manifestSha256 = sha256Hex(manifestBytes);

  // Full self-check via strict parsers before returning
  const parsedManifest = parseArtworkManifest(
    parseJsonNoDuplicateKeys(new TextDecoder().decode(manifestBytes), ARTWORK_FILES.manifest),
  );
  const parsedIndex = parseArtworkIndex(
    parseJsonNoDuplicateKeys(new TextDecoder().decode(indexBytes), ARTWORK_FILES.index),
  );
  const parsedCoverage = parseArtworkCoverage(
    parseJsonNoDuplicateKeys(new TextDecoder().decode(coverageBytes), ARTWORK_FILES.coverage),
  );
  validateArtworkPackage(parsedManifest, parsedIndex, parsedCoverage);

  return {
    tag,
    manifest: parsedManifest,
    manifestBytes,
    manifestSha256,
    index: parsedIndex,
    indexBytes,
    indexGzipBytes,
    coverage: parsedCoverage,
    coverageBytes,
    diff,
    newParts,
  };
}

/** Write a packed artwork release into a fresh output directory (refuses to clobber existing dir). */
export function writePackedArtworkRelease(outDir: string, pkg: PackedArtworkRelease): void {
  if (existsSync(outDir)) {
    throw new ArtworkContractError(`output directory already exists: ${outDir}`);
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, ARTWORK_FILES.manifest), pkg.manifestBytes);
  writeFileSync(join(outDir, ARTWORK_FILES.indexGzip), pkg.indexGzipBytes);
  writeFileSync(join(outDir, ARTWORK_FILES.coverage), pkg.coverageBytes);
  for (const [asset, bytes] of pkg.newParts) {
    writeFileSync(join(outDir, asset), bytes);
  }
}
