/**
 * Pure compaction orchestrator for `efdp-artwork/v1`:
 * repacks all live members from an existing baseline directory (plus optional
 * historical part directories) into fresh `STORE` ZIPs at a higher revision,
 * guaranteeing byte-identical `generation` and writing a bound build report.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { producerInfo } from "../reading/config.js";
import {
  loadLocalBaseline,
  readBoundedFile,
  writePrivateJsonReport,
  type BuildArtworkReport,
} from "./buildCommon.js";
import {
  ARTWORK_PART_MAX_BYTES,
  ARTWORK_VARIANTS,
  ArtworkContractError,
  partBucketKey,
  sha256Hex,
  sliceVerifiedMember,
  verifyStoreZip,
  type ArtworkPartRecord,
  type ArtworkVariantName,
} from "./contract.js";
import { evaluateArtworkGate, type ArtworkGateVerdict } from "./gate.js";
import {
  packArtworkRelease,
  writePackedArtworkRelease,
  type EncodedVariantInput,
  type PackArtworkItem,
  type PackedArtworkRelease,
} from "./pack.js";

function readVerifiedPartZip(part: ArtworkPartRecord, searchDirs: ReadonlyArray<string>): Uint8Array {
  for (const dir of searchDirs) {
    const candidate = join(dir, part.asset);
    if (!existsSync(candidate)) continue;
    const raw = readBoundedFile(candidate, ARTWORK_PART_MAX_BYTES, part.asset);
    if (raw.length !== part.bytes || sha256Hex(raw) !== part.sha256) {
      throw new ArtworkContractError(`part ${candidate} size or SHA-256 mismatch during compaction`);
    }
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    verifyStoreZip(bytes, { verifyPayloads: false });
    return bytes;
  }
  throw new ArtworkContractError(`historical part ${part.asset} not found in search dirs`);
}

export interface CompactArtworkOptions {
  baselineDir: string;
  /** Directories searched for historical reused parts (defaults to `[baselineDir]`). */
  partSearchDirs?: string[];
  outDir: string;
  revision: number;
  /** Optional path to write the private bound build report (mode 0600). */
  reportPath?: string;
  /** Optional producer metadata override (defaults to `producerInfo()`). */
  producer?: { name: string; version: string; commit: string | null };
}

/**
 * Pure compaction: repack all live members from an existing baseline directory
 * (plus any historical part directories) into fresh `STORE` ZIPs at a higher
 * revision, guaranteeing byte-identical `generation`.
 */
export function compactArtworkPackage(
  options: CompactArtworkOptions,
): PackedArtworkRelease & { gate: ArtworkGateVerdict } {
  const t0 = performance.now();
  const baseline = loadLocalBaseline(options.baselineDir);
  if (options.revision <= baseline.manifest.revision) {
    throw new Error(
      `compaction revision (${options.revision}) must exceed baseline r${baseline.manifest.revision}`,
    );
  }
  const searchDirs = options.partSearchDirs ?? [options.baselineDir];
  const partsByBucket = new Map(
    baseline.manifest.parts.map((p) => [partBucketKey(p.group, p.variant, p.sha256), p]),
  );

  // Load and slice at most one part ZIP at a time per (group, variant) bucket,
  // copying extracted live slices so the source ZIP ArrayBuffer can be freed immediately.
  const extractedByKey = new Map<string, Uint8Array>();
  for (const group of baseline.manifest.groups) {
    for (const variantName of ARTWORK_VARIANTS) {
      const membersByPart = new Map<
        string,
        Map<string, { member: string; offset: number; bytes: number }>
      >();
      for (const art of baseline.index.artworks) {
        if (art.group !== group) continue;
        const v = art.variants[variantName];
        const bucketKey = partBucketKey(group, variantName, v.partSha256);
        let partMembers = membersByPart.get(bucketKey);
        if (!partMembers) {
          partMembers = new Map();
          membersByPart.set(bucketKey, partMembers);
        }
        if (!partMembers.has(v.member)) {
          partMembers.set(v.member, { member: v.member, offset: v.offset, bytes: v.bytes });
        }
      }
      for (const [bucketKey, partMembers] of membersByPart) {
        const part = partsByBucket.get(bucketKey);
        if (!part) {
          throw new ArtworkContractError(`missing baseline part record for ${bucketKey}`);
        }
        const zipBytes = readVerifiedPartZip(part, searchDirs);
        for (const desc of partMembers.values()) {
          const slice = sliceVerifiedMember(zipBytes, desc.member, desc.offset, desc.bytes);
          extractedByKey.set(`${group}:${variantName}:${desc.member}`, Uint8Array.from(slice));
        }
      }
    }
  }

  const items: PackArtworkItem[] = baseline.index.artworks.map((art) => {
    const variants = {} as Record<ArtworkVariantName, EncodedVariantInput>;
    for (const variantName of ARTWORK_VARIANTS) {
      const v = art.variants[variantName];
      const data = extractedByKey.get(`${art.group}:${variantName}:${v.member}`);
      if (!data) {
        throw new ArtworkContractError(`missing extracted payload for ${art.id} (${variantName})`);
      }
      variants[variantName] = {
        mime: v.mime,
        width: v.width,
        height: v.height,
        bytes: v.bytes,
        sha256: v.sha256,
        hasAlpha: v.hasAlpha,
        data,
      };
    }
    return { ...art, variants };
  });

  const cov = baseline.coverage;
  const packed = packArtworkRelease({
    publishKind: "compaction",
    versions: baseline.manifest.versions,
    revision: options.revision,
    selected: baseline.manifest.inputs.selected,
    indexDigests: baseline.manifest.inputs.indexes,
    readingPairing: baseline.manifest.readingPairing,
    eligibility: baseline.manifest.eligibility,
    encoder: baseline.manifest.encoder,
    producer: options.producer ?? producerInfo(),
    groups: baseline.manifest.groups,
    items,
    baseline,
    compact: true,
    characterStats: cov.groups.character,
    snsStats: cov.groups.sns,
    readingStats: cov.groups.reading,
    skippedSummary: cov.skippedSummary,
  });

  const gate = evaluateArtworkGate(packed.manifest, packed.coverage, {
    baseline,
    removedIds: packed.diff.removedIds,
  });

  writePackedArtworkRelease(options.outDir, packed);

  if (options.reportPath) {
    const report: BuildArtworkReport = {
      tag: packed.tag,
      publishKind: "compaction",
      generation: packed.manifest.generation,
      buildFingerprint: packed.manifest.buildFingerprint,
      manifestSha256: packed.manifestSha256,
      baselineTag: packed.diff.baselineTag,
      baselineManifestSha256: packed.diff.baselineManifestSha256,
      gate,
      elapsedSec: Number(((performance.now() - t0) / 1000).toFixed(2)),
      totals: packed.coverage.totals,
      groups: packed.coverage.groups,
      skippedSummary: packed.coverage.skippedSummary,
      sizeStats: packed.coverage.sizeStats,
      diff: packed.diff,
      diagnostics: [],
      decodeFailures: [],
      lockedReleased: [],
    };
    writePrivateJsonReport(options.reportPath, report);
  }

  return { ...packed, gate };
}
