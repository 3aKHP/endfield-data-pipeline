/**
 * Artwork diffing, coverage aggregation, and zero-tolerance release gate
 * (`efdp-artwork/v1` §7).
 *
 * Strictly separates public `artwork.coverage.json` (aggregate counts only,
 * zero preloaded paths/names) from private internal build diagnostics.
 */
import {
  ARTWORK_REGION,
  ARTWORK_RULES,
  ARTWORK_SCHEMA,
  ARTWORK_VARIANTS,
  artworkTag,
  canonicalJson,
  type ArtworkCoverage,
  type ArtworkEntry,
  type ArtworkIndex,
  type ArtworkManifest,
  type ArtworkPartRecord,
} from "./contract.js";
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from "../reading/exit.js";

export interface ArtworkDiffReport {
  baselineTag: string | null;
  baselineManifestSha256: string | null;
  addedIds: string[];
  removedIds: string[];
  changedObjectIds: string[];
  changedBindingIds: string[];
}

export interface ArtworkCoverageInputs {
  tag: string;
  generation: string;
  selected: string;
  artworks: ReadonlyArray<ArtworkEntry>;
  parts: ReadonlyArray<ArtworkPartRecord>;
  diff: ArtworkDiffReport;
  characterStats: {
    expectedEligible: number;
    located: number;
    decoded: number;
  };
  snsStats: {
    expectedRefs: number;
    boundRefs: number;
    unboundTextRefs: number;
    orphanAssetsExcluded: number;
  };
  readingStats: {
    expectedTags: number;
    boundTags: number;
    expandedCandidates: number;
  };
  skippedSummary: {
    preloadExcluded: number;
    unknownEligibility: number;
    lockedEncryptedReleased: number;
    decodeErrors: number;
  };
}

export interface ArtworkGateVerdict {
  ok: boolean;
  exitCode: number;
  hardFailures: string[];
  reviewRequired: string[];
}

function percentile(sorted: ReadonlyArray<number>, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

/** Compare candidate index against an optional baseline index. */
export function diffArtworkIndexes(
  candidate: ArtworkIndex,
  baseline: { tag: string; manifestSha256: string; index: ArtworkIndex } | null,
): ArtworkDiffReport {
  if (!baseline) {
    return {
      baselineTag: null,
      baselineManifestSha256: null,
      addedIds: candidate.artworks.map((a) => a.id),
      removedIds: [],
      changedObjectIds: [],
      changedBindingIds: [],
    };
  }

  const prevById = new Map(baseline.index.artworks.map((a) => [a.id, a]));
  const currById = new Map(candidate.artworks.map((a) => [a.id, a]));

  const addedIds: string[] = [];
  const removedIds: string[] = [];
  const changedObjectIds: string[] = [];
  const changedBindingIds: string[] = [];

  for (const [id, curr] of currById) {
    const prev = prevById.get(id);
    if (!prev) {
      addedIds.push(id);
      continue;
    }
    const objChanged = ARTWORK_VARIANTS.some(
      (v) => prev.variants[v].sha256 !== curr.variants[v].sha256,
    );
    if (objChanged) changedObjectIds.push(id);
    if (canonicalJson(prev.references) !== canonicalJson(curr.references)) {
      changedBindingIds.push(id);
    }
  }
  for (const id of prevById.keys()) {
    if (!currById.has(id)) removedIds.push(id);
  }

  return {
    baselineTag: baseline.tag,
    baselineManifestSha256: baseline.manifestSha256,
    addedIds,
    removedIds,
    changedObjectIds,
    changedBindingIds,
  };
}

/** Build public `artwork.coverage.json` (aggregate counts only; zero preload details). */
export function buildArtworkCoverage(input: ArtworkCoverageInputs): ArtworkCoverage {
  const { artworks, parts, tag } = input;
  const charArts = artworks.filter((a) => a.group === "character");
  const snsArts = artworks.filter((a) => a.group === "sns");
  const readArts = artworks.filter((a) => a.group === "reading");
  const readSeqs = readArts.filter((a) => a.sequence !== null);

  const uniquePreview = new Set(artworks.map((a) => a.variants.preview.sha256));
  const uniqueLarge = new Set(artworks.map((a) => a.variants.large.sha256));
  const uniqueOriginal = new Set(artworks.map((a) => a.variants.original.sha256));

  const largeSizes = artworks.map((a) => a.variants.large.bytes).sort((a, b) => a - b);
  const origSizes = artworks.map((a) => a.variants.original.bytes).sort((a, b) => a - b);

  return {
    schema: ARTWORK_SCHEMA,
    rules: ARTWORK_RULES,
    region: ARTWORK_REGION,
    generation: input.generation,
    selected: input.selected,
    totals: {
      artworks: artworks.length,
      references: artworks.reduce((sum, a) => sum + a.references.length, 0),
      uniqueObjects: {
        preview: uniquePreview.size,
        large: uniqueLarge.size,
        original: uniqueOriginal.size,
      },
      parts: parts.length,
      reusedParts: parts.filter((p) => p.releaseTag !== tag).length,
      newParts: parts.filter((p) => p.releaseTag === tag).length,
    },
    groups: {
      character: {
        expectedEligible: input.characterStats.expectedEligible,
        located: input.characterStats.located,
        decoded: input.characterStats.decoded,
        artworks: charArts.length,
        byKind: {
          portrait: charArts.filter((a) => a.kind === "portrait").length,
          potential: charArts.filter((a) => a.kind === "potential").length,
        },
      },
      sns: {
        expectedRefs: input.snsStats.expectedRefs,
        boundRefs: input.snsStats.boundRefs,
        unboundTextRefs: input.snsStats.unboundTextRefs,
        orphanAssetsExcluded: input.snsStats.orphanAssetsExcluded,
        artworks: snsArts.length,
      },
      reading: {
        expectedTags: input.readingStats.expectedTags,
        boundTags: input.readingStats.boundTags,
        expandedCandidates: input.readingStats.expandedCandidates,
        artworks: readArts.length,
        sequences: readSeqs.length,
        sequencesFullyVerified: readSeqs.filter(
          (a) => a.sequence !== null && a.sequence.verifiedFrames === a.sequence.frameCount,
        ).length,
      },
    },
    diff: {
      baselineTag: input.diff.baselineTag,
      baselineManifestSha256: input.diff.baselineManifestSha256,
      addedIds: input.diff.addedIds.length,
      removedIds: input.diff.removedIds.length,
      changedObjectIds: input.diff.changedObjectIds.length,
      changedBindingIds: input.diff.changedBindingIds.length,
    },
    skippedSummary: { ...input.skippedSummary },
    sizeStats: {
      large: {
        p50Bytes: percentile(largeSizes, 0.5),
        p95Bytes: percentile(largeSizes, 0.95),
        p99Bytes: percentile(largeSizes, 0.99),
        maxBytes: largeSizes[largeSizes.length - 1] ?? 0,
        over700KB: largeSizes.filter((b) => b > 700 * 1024).length,
        over3500KB: largeSizes.filter((b) => b > 3500 * 1024).length,
      },
      original: {
        p50Bytes: percentile(origSizes, 0.5),
        maxBytes: origSizes[origSizes.length - 1] ?? 0,
        over3500KB: origSizes.filter((b) => b > 3500 * 1024).length,
      },
    },
  };
}

/** Return immutable metadata mismatches forbidden on a pure compaction release. */
export function compactionMetadataMismatches(
  candidate: ArtworkManifest,
  baseline: ArtworkManifest,
): string[] {
  const mismatches: string[] = [];
  if (candidate.generation !== baseline.generation) {
    mismatches.push(`generation ${candidate.generation} != baseline ${baseline.generation}`);
  }
  if (candidate.buildFingerprint !== baseline.buildFingerprint) {
    mismatches.push(
      `buildFingerprint ${candidate.buildFingerprint} != baseline ${baseline.buildFingerprint}`,
    );
  }
  if (candidate.inputs.selected !== baseline.inputs.selected) {
    mismatches.push("inputs.selected does not match baseline");
  }
  if (canonicalJson(candidate.inputs.indexes) !== canonicalJson(baseline.inputs.indexes)) {
    mismatches.push("inputs.indexes does not match baseline");
  }
  if (canonicalJson(candidate.eligibility) !== canonicalJson(baseline.eligibility)) {
    mismatches.push("eligibility does not match baseline");
  }
  if (canonicalJson(candidate.encoder) !== canonicalJson(baseline.encoder)) {
    mismatches.push("encoder does not match baseline");
  }
  if (canonicalJson(candidate.readingPairing) !== canonicalJson(baseline.readingPairing)) {
    mismatches.push("readingPairing does not match baseline");
  }
  if (canonicalJson(candidate.versions) !== canonicalJson(baseline.versions)) {
    mismatches.push("versions does not match baseline");
  }
  if (canonicalJson(candidate.groups) !== canonicalJson(baseline.groups)) {
    mismatches.push("groups does not match baseline");
  }
  return mismatches;
}

/**
 * Evaluate zero-tolerance production gate rules per contract §7.2–§7.3:
 * - Hard failures (exit 1): empty enabled group, decodeErrors > 0, or compaction metadata mismatch.
 * - Review-required halts (exit 2): lockedEncryptedReleased > 0, unknownEligibility > 0,
 *   or removedIds > 0 without explicit approval.
 */
export function evaluateArtworkGate(
  manifest: ArtworkManifest,
  coverage: ArtworkCoverage,
  options: {
    baseline?: { manifest: ArtworkManifest; manifestSha256: string } | null;
    approvedRemovedIds?: ReadonlySet<string>;
    removedIds?: ReadonlyArray<string>;
  } = {},
): ArtworkGateVerdict {
  const hardFailures: string[] = [];
  const reviewRequired: string[] = [];

  for (const group of manifest.groups) {
    const count =
      group === "character"
        ? coverage.groups.character.artworks
        : group === "sns"
          ? coverage.groups.sns.artworks
          : group === "reading"
            ? coverage.groups.reading.artworks
            : 0;
    if (count === 0) {
      hardFailures.push(`enabled group "${group}" has 0 artworks`);
    }
  }

  if (coverage.skippedSummary.decodeErrors > 0) {
    hardFailures.push(
      `decodeErrors=${coverage.skippedSummary.decodeErrors} (must be 0)`,
    );
  }

  if (manifest.publishKind === "compaction") {
    if (!options.baseline) {
      hardFailures.push("compaction release requires an existing baseline");
    } else {
      for (const mismatch of compactionMetadataMismatches(manifest, options.baseline.manifest)) {
        hardFailures.push(`compaction ${mismatch}`);
      }
    }
  }

  if (coverage.skippedSummary.lockedEncryptedReleased > 0) {
    reviewRequired.push(
      `lockedEncryptedReleased=${coverage.skippedSummary.lockedEncryptedReleased} (released character artwork has embargo encryption)`,
    );
  }

  if (coverage.skippedSummary.unknownEligibility > 0) {
    reviewRequired.push(
      `unknownEligibility=${coverage.skippedSummary.unknownEligibility} (unclassified characters require allowlist review)`,
    );
  }

  const removedList = options.removedIds ?? [];
  const effectiveRemovedCount = Math.max(coverage.diff.removedIds, removedList.length);
  if (effectiveRemovedCount > 0) {
    const approved = options.approvedRemovedIds ?? new Set<string>();
    const unapproved =
      removedList.length > 0
        ? removedList.filter((id) => !approved.has(id))
        : [`${coverage.diff.removedIds} removed artwork ID(s)`];
    if (unapproved.length > 0) {
      reviewRequired.push(
        `removedIds=${effectiveRemovedCount} requires human approval (${unapproved.slice(0, 5).join(", ")})`,
      );
    }
  }

  // Ensure manifest tag is valid and consistent
  artworkTag(manifest.versions.res, manifest.revision);

  if (hardFailures.length > 0) {
    return { ok: false, exitCode: EXIT_ERROR, hardFailures, reviewRequired };
  }
  if (reviewRequired.length > 0) {
    return { ok: false, exitCode: EXIT_DRIFT, hardFailures, reviewRequired };
  }
  return { ok: true, exitCode: EXIT_OK, hardFailures, reviewRequired };
}
