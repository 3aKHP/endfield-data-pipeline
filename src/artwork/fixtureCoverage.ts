/** Coverage and diff summary builder for synthetic `efdp-artwork/v1` fixtures. */
import {
  ARTWORK_REGION,
  ARTWORK_RULES,
  ARTWORK_SCHEMA,
  ARTWORK_VARIANTS,
  canonicalJson,
  type ArtworkCoverage,
  type ArtworkEntry,
  type ArtworkIndex,
  type ArtworkPartRecord,
} from "./contract.js";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

export function buildFixtureCoverage(params: {
  tag: string;
  generation: string;
  selected: string;
  artworks: ArtworkEntry[];
  parts: ArtworkPartRecord[];
  baseline: { tag: string; manifestSha256: string; index: ArtworkIndex } | null;
}): { coverage: ArtworkCoverage; coverageBytes: Uint8Array } {
  const { tag, generation, selected, artworks, parts } = params;
  // Diff vs baseline
  let addedIds = 0;
  let removedIds = 0;
  let changedObjectIds = 0;
  let changedBindingIds = 0;
  if (params.baseline) {
    const prevById = new Map(params.baseline.index.artworks.map((a) => [a.id, a]));
    const currById = new Map(artworks.map((a) => [a.id, a]));
    for (const [id, curr] of currById) {
      const prev = prevById.get(id);
      if (!prev) {
        addedIds++;
      } else {
        const objChanged = ARTWORK_VARIANTS.some(
          (v) => prev.variants[v].sha256 !== curr.variants[v].sha256,
        );
        if (objChanged) changedObjectIds++;
        if (canonicalJson(prev.references) !== canonicalJson(curr.references)) {
          changedBindingIds++;
        }
      }
    }
    for (const id of prevById.keys()) {
      if (!currById.has(id)) removedIds++;
    }
  } else {
    addedIds = artworks.length;
  }

  const uniquePreview = new Set(artworks.map((a) => a.variants.preview.sha256));
  const uniqueLarge = new Set(artworks.map((a) => a.variants.large.sha256));
  const uniqueOriginal = new Set(artworks.map((a) => a.variants.original.sha256));

  const charArts = artworks.filter((a) => a.group === "character");
  const snsArts = artworks.filter((a) => a.group === "sns");
  const readArts = artworks.filter((a) => a.group === "reading");
  const readSeqs = readArts.filter((a) => a.sequence !== null);

  const largeSizes = artworks.map((a) => a.variants.large.bytes).sort((a, b) => a - b);
  const origSizes = artworks.map((a) => a.variants.original.bytes).sort((a, b) => a - b);

  const coverageObj: ArtworkCoverage = {
    schema: ARTWORK_SCHEMA,
    rules: ARTWORK_RULES,
    region: ARTWORK_REGION,
    generation,
    selected,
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
        expectedEligible: charArts.length,
        located: charArts.length,
        decoded: charArts.length,
        artworks: charArts.length,
        byKind: {
          portrait: charArts.filter((a) => a.kind === "portrait").length,
          potential: charArts.filter((a) => a.kind === "potential").length,
        },
      },
      sns: {
        expectedRefs: snsArts.reduce((s, a) => s + a.references.length, 0),
        boundRefs: snsArts.reduce((s, a) => s + a.references.length, 0),
        unboundTextRefs: 0,
        orphanAssetsExcluded: 1,
        artworks: snsArts.length,
      },
      reading: {
        expectedTags: 3,
        boundTags: 3,
        expandedCandidates: readArts.length,
        artworks: readArts.length,
        sequences: readSeqs.length,
        sequencesFullyVerified: readSeqs.filter(
          (a) => a.sequence && a.sequence.verifiedFrames === a.sequence.frameCount,
        ).length,
      },
    },
    diff: {
      baselineTag: params.baseline?.tag ?? null,
      baselineManifestSha256: params.baseline?.manifestSha256 ?? null,
      addedIds,
      removedIds,
      changedObjectIds,
      changedBindingIds,
    },
    skippedSummary: {
      preloadExcluded: 1,
      unknownEligibility: 0,
      lockedEncryptedReleased: 0,
      decodeErrors: 0,
    },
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
  const coverageBytes = new TextEncoder().encode(`${JSON.stringify(coverageObj, null, 2)}\n`);
  return { coverage: coverageObj, coverageBytes };
}
