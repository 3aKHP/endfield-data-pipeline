/**
 * Deterministic zero-copyright synthetic fixture generator for `efdp-artwork/v1`.
 *
 * Produces three complete generations (`g1`, `g2`, `g3`) covering initial release,
 * incremental add/modify/delete + partial part reuse, and pure compaction.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ARTWORK_FILES,
  ARTWORK_MATCHED_INDEX_GROUPS,
  ARTWORK_REGION,
  ARTWORK_RULES,
  ARTWORK_SCHEMA,
  ARTWORK_VARIANTS,
  artworkTag,
  buildStoreZip,
  compareCodeUnits,
  deriveBuildFingerprint,
  deriveGeneration,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  partAssetName,
  partBucketKey,
  selectedArtworkFingerprint,
  sha256Hex,
  sortArtworkReferences,
  validateArtworkPackage,
  type ArtworkCoverage,
  type ArtworkEntry,
  type ArtworkIndex,
  type ArtworkManifest,
  type ArtworkPartRecord,
  type ArtworkPublishKind,
  type ArtworkSelectedEntry,
  type ArtworkVariantEntry,
  type ArtworkVariantName,
  type ArtworkVersions,
  type StoreZipEntryInfo,
} from "./contract.js";
import { buildFixtureCoverage } from "./fixtureCoverage.js";
import {
  FIXTURE_ELIGIBILITY,
  FIXTURE_ENCODER,
  fixtureIndexDigests,
  g1Specs,
  g2Specs,
  type SyntheticArtworkSpec,
} from "./fixtureSpecs.js";
import {
  deterministicGzip,
  encodeSpecVariants,
  type EncodedVariantBlob,
} from "./syntheticImage.js";

export { encodeSolidPng, encodeSolidWebp } from "./syntheticImage.js";

export interface GeneratedFixturePackage {
  name: "g1" | "g2" | "g3";
  tag: string;
  manifest: ArtworkManifest;
  manifestBytes: Uint8Array;
  manifestSha256: string;
  index: ArtworkIndex;
  indexBytes: Uint8Array;
  indexGzipBytes: Uint8Array;
  coverage: ArtworkCoverage;
  coverageBytes: Uint8Array;
  /** Newly created part ZIPs belonging to this release (`releaseTag === tag`). */
  newParts: Map<string, Uint8Array>;
  /** All part ZIPs referenced by this manifest (including reused historical parts). */
  allReferencedParts: Map<string, Uint8Array>;
}

interface PartReusePool {
  /** Key: `${group}:${variant}:${member}` -> location in a previously published part */
  members: Map<
    string,
    {
      partRecord: ArtworkPartRecord;
      entry: StoreZipEntryInfo;
      zipBytes: Uint8Array;
    }
  >;
}

function buildGenerationPackage(params: {
  name: "g1" | "g2" | "g3";
  publishKind: ArtworkPublishKind;
  versions: ArtworkVersions;
  revision: number;
  selectedInputs: ArtworkSelectedEntry[];
  indexDigests: Record<string, string>;
  readingSnapshot: string | null;
  specs: SyntheticArtworkSpec[];
  reusePool: PartReusePool | null;
  baseline: {
    tag: string;
    manifestSha256: string;
    index: ArtworkIndex;
  } | null;
}): GeneratedFixturePackage {
  const tag = artworkTag(params.versions.res, params.revision);
  const sortedSpecs = [...params.specs].sort((a, b) => compareCodeUnits(a.id, b.id));

  // Encode all variants first
  const encodedBySpec = new Map<string, Record<ArtworkVariantName, EncodedVariantBlob>>();
  for (const spec of sortedSpecs) {
    encodedBySpec.set(spec.id, encodeSpecVariants(spec));
  }

  // Group needed unique objects per (group, variant) and decide reuse vs pack-new
  const partRecordsBySha = new Map<string, ArtworkPartRecord>();
  const newParts = new Map<string, Uint8Array>();
  const allReferencedParts = new Map<string, Uint8Array>();
  const memberLocation = new Map<
    string,
    { partSha256: string; member: string; offset: number; bytes: number }
  >();

  for (const group of ["character", "sns", "reading"] as const) {
    for (const variant of ARTWORK_VARIANTS) {
      const uniqueObjects = new Map<string, EncodedVariantBlob>();
      for (const spec of sortedSpecs) {
        if (spec.group !== group) continue;
        const blob = encodedBySpec.get(spec.id)![variant];
        if (!uniqueObjects.has(blob.member)) {
          uniqueObjects.set(blob.member, blob);
        }
      }

      const toPack: EncodedVariantBlob[] = [];
      const reusedCounts = new Map<string, number>();

      for (const [member, blob] of uniqueObjects) {
        const poolKey = `${group}:${variant}:${member}`;
        const reused = params.reusePool?.members.get(poolKey);
        if (reused) {
          const bKey = partBucketKey(reused.partRecord.group, reused.partRecord.variant, reused.partRecord.sha256);
          reusedCounts.set(bKey, (reusedCounts.get(bKey) ?? 0) + 1);
          if (!partRecordsBySha.has(bKey)) {
            partRecordsBySha.set(bKey, {
              ...reused.partRecord,
              liveMembers: 0,
            });
            allReferencedParts.set(reused.partRecord.asset, reused.zipBytes);
          }
          memberLocation.set(poolKey, {
            partSha256: reused.partRecord.sha256,
            member,
            offset: reused.entry.offset,
            bytes: reused.entry.bytes,
          });
        } else {
          toPack.push(blob);
        }
      }

      for (const [bKey, liveCount] of reusedCounts) {
        const rec = partRecordsBySha.get(bKey)!;
        rec.liveMembers += liveCount;
      }

      if (toPack.length > 0) {
        const built = buildStoreZip(toPack.map((b) => ({ member: b.member, data: b.data })));
        const asset = partAssetName(group, variant, built.sha256);
        const partRec: ArtworkPartRecord = {
          sha256: built.sha256,
          releaseTag: tag,
          asset,
          bytes: built.bytes.length,
          group,
          variant,
          members: built.entries.length,
          liveMembers: built.entries.length,
        };
        partRecordsBySha.set(partBucketKey(group, variant, built.sha256), partRec);
        newParts.set(asset, built.bytes);
        allReferencedParts.set(asset, built.bytes);
        for (const entry of built.entries) {
          memberLocation.set(`${group}:${variant}:${entry.member}`, {
            partSha256: built.sha256,
            member: entry.member,
            offset: entry.offset,
            bytes: entry.bytes,
          });
        }
      }
    }
  }

  const artworks: ArtworkEntry[] = sortedSpecs.map((spec) => {
    const encoded = encodedBySpec.get(spec.id)!;
    const mkVariant = (variant: ArtworkVariantName): ArtworkVariantEntry => {
      const blob = encoded[variant];
      const loc = memberLocation.get(`${spec.group}:${variant}:${blob.member}`)!;
      return {
        mime: blob.mime,
        width: blob.width,
        height: blob.height,
        bytes: blob.bytes,
        sha256: blob.sha256,
        hasAlpha: blob.hasAlpha,
        partSha256: loc.partSha256,
        member: loc.member,
        offset: loc.offset,
      };
    };
    return {
      id: spec.id,
      group: spec.group,
      kind: spec.kind,
      title: spec.title,
      subject: spec.subject,
      variantHint: spec.variantHint,
      sequence: spec.sequence,
      references: sortArtworkReferences(spec.references),
      source: {
        assetPath: spec.assetPath,
        sourceAssetMd5: sha256Hex(spec.sourceMd5Tag).slice(0, 32).toUpperCase(),
        width: spec.width,
        height: spec.height,
        hasAlpha: spec.hasAlpha,
        textureFormat: spec.hasAlpha ? "BC7" : "RGBA32",
      },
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

  const indexObj: ArtworkIndex = {
    schema: ARTWORK_SCHEMA,
    rules: ARTWORK_RULES,
    region: ARTWORK_REGION,
    generation,
    artworks,
  };
  const indexBytes = new TextEncoder().encode(`${JSON.stringify(indexObj, null, 2)}\n`);
  const indexGzipBytes = deterministicGzip(indexBytes);

  const selected = selectedArtworkFingerprint(params.selectedInputs);
  const buildFingerprint = deriveBuildFingerprint({
    rules: ARTWORK_RULES,
    region: ARTWORK_REGION,
    selected,
    eligibility: FIXTURE_ELIGIBILITY,
    encoder: FIXTURE_ENCODER,
  });

  const parts = [...partRecordsBySha.values()].sort(
    (a, b) =>
      compareCodeUnits(a.group, b.group) ||
      compareCodeUnits(a.variant, b.variant) ||
      compareCodeUnits(a.sha256, b.sha256),
  );

  const { coverageBytes } = buildFixtureCoverage({
    tag,
    generation,
    selected,
    artworks,
    parts,
    baseline: params.baseline,
  });

  const matchedIndexGroups = [...ARTWORK_MATCHED_INDEX_GROUPS];
  const pairingDigests: Record<string, string> = {};
  for (const g of matchedIndexGroups) pairingDigests[g] = params.indexDigests[g]!;

  const manifestObj: ArtworkManifest = {
    schema: ARTWORK_SCHEMA,
    rules: ARTWORK_RULES,
    region: ARTWORK_REGION,
    publishKind: params.publishKind,
    versions: params.versions,
    revision: params.revision,
    generation,
    buildFingerprint,
    inputs: {
      selected,
      indexes: params.indexDigests,
    },
    readingPairing: {
      readingSchema: "efdp-reading/v1",
      readingRules: 2,
      readingSnapshot: params.readingSnapshot,
      matchedIndexGroups,
      indexDigests: pairingDigests,
    },
    eligibility: FIXTURE_ELIGIBILITY,
    encoder: FIXTURE_ENCODER,
    producer: {
      name: "endfield-data-pipeline",
      version: "0.6.0-fixture",
      commit: null,
    },
    groups: ["character", "sns", "reading"],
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

  // Self-validate everything using contract parsers before returning
  const parsedManifest = parseArtworkManifest(JSON.parse(new TextDecoder().decode(manifestBytes)));
  const parsedIndex = parseArtworkIndex(JSON.parse(new TextDecoder().decode(indexBytes)));
  const parsedCoverage = parseArtworkCoverage(JSON.parse(new TextDecoder().decode(coverageBytes)));
  validateArtworkPackage(parsedManifest, parsedIndex, parsedCoverage);

  return {
    name: params.name,
    tag,
    manifest: parsedManifest,
    manifestBytes,
    manifestSha256,
    index: parsedIndex,
    indexBytes,
    indexGzipBytes,
    coverage: parsedCoverage,
    coverageBytes,
    newParts,
    allReferencedParts,
  };
}

function makePoolFromPackage(pkg: GeneratedFixturePackage): PartReusePool {
  const members: PartReusePool["members"] = new Map();
  const partsByBucket = new Map(
    pkg.manifest.parts.map((p) => [partBucketKey(p.group, p.variant, p.sha256), p]),
  );
  for (const art of pkg.index.artworks) {
    for (const variant of ARTWORK_VARIANTS) {
      const v = art.variants[variant];
      const partRecord = partsByBucket.get(partBucketKey(art.group, variant, v.partSha256))!;
      const zipBytes = pkg.allReferencedParts.get(partRecord.asset)!;
      const key = `${art.group}:${variant}:${v.member}`;
      if (!members.has(key)) {
        members.set(key, {
          partRecord,
          entry: {
            member: v.member,
            sha256: v.sha256,
            ext: v.mime === "image/webp" ? "webp" : "png",
            mime: v.mime,
            localHeaderOffset: v.offset - 30 - v.member.length,
            offset: v.offset,
            bytes: v.bytes,
            crc32: 0,
          },
          zipBytes,
        });
      }
    }
  }
  return { members };
}


export function buildSyntheticArtworkFixtures(): {
  g1: GeneratedFixturePackage;
  g2: GeneratedFixturePackage;
  g3: GeneratedFixturePackage;
} {
  const g1Selected: ArtworkSelectedEntry[] = [
    { group: "42A8FCA6", name: "Data/TableCfg/CharacterTable.bytes", md5: "11111111111111111111111111111111", length: 96 },
    { group: "7064D8E2", name: "Data/Bundles/Windows/main/fixture_g1.ab", md5: "22222222222222222222222222222222", length: 512 },
  ];
  const g2Selected: ArtworkSelectedEntry[] = [
    { group: "42A8FCA6", name: "Data/TableCfg/CharacterTable.bytes", md5: "33333333333333333333333333333333", length: 104 },
    { group: "7064D8E2", name: "Data/Bundles/Windows/main/fixture_g2.ab", md5: "44444444444444444444444444444444", length: 640 },
  ];

  const g1 = buildGenerationPackage({
    name: "g1",
    publishKind: "new_version",
    versions: {
      launcher: "1.0.0",
      game: "1.0",
      res: "initial_1000-1_main_1000-1",
      main: "1000-1",
      initial: "1000-1",
    },
    revision: 1,
    selectedInputs: g1Selected,
    indexDigests: fixtureIndexDigests("fixture-g1"),
    readingSnapshot: sha256Hex("fixture-reading-snapshot-g1"),
    specs: g1Specs(),
    reusePool: null,
    baseline: null,
  });

  const g2 = buildGenerationPackage({
    name: "g2",
    publishKind: "new_version",
    versions: {
      launcher: "1.0.1",
      game: "1.0",
      res: "initial_1000-2_main_1000-2",
      main: "1000-2",
      initial: "1000-2",
    },
    revision: 1,
    selectedInputs: g2Selected,
    indexDigests: fixtureIndexDigests("fixture-g2"),
    readingSnapshot: sha256Hex("fixture-reading-snapshot-g2"),
    specs: g2Specs(),
    reusePool: makePoolFromPackage(g1),
    baseline: { tag: g1.tag, manifestSha256: g1.manifestSha256, index: g1.index },
  });

  // G3: pure compaction of G2 (no historical reuse, revision=2, identical generation to G2)
  const g3 = buildGenerationPackage({
    name: "g3",
    publishKind: "compaction",
    versions: {
      launcher: "1.0.1",
      game: "1.0",
      res: "initial_1000-2_main_1000-2",
      main: "1000-2",
      initial: "1000-2",
    },
    revision: 2,
    selectedInputs: g2Selected,
    indexDigests: fixtureIndexDigests("fixture-g2"),
    readingSnapshot: sha256Hex("fixture-reading-snapshot-g2"),
    specs: g2Specs(),
    reusePool: null,
    baseline: { tag: g2.tag, manifestSha256: g2.manifestSha256, index: g2.index },
  });

  if (g3.manifest.generation !== g2.manifest.generation) {
    throw new Error("G3 compaction fixture generation diverged from G2");
  }
  return { g1, g2, g3 };
}

/** Write the three frozen fixture directories (`g1/`, `g2/`, `g3/`) under `outRoot`. */
export function writeSyntheticArtworkFixtures(outRoot: string): {
  g1: GeneratedFixturePackage;
  g2: GeneratedFixturePackage;
  g3: GeneratedFixturePackage;
} {
  const built = buildSyntheticArtworkFixtures();
  for (const pkg of [built.g1, built.g2, built.g3]) {
    const dir = join(outRoot, pkg.name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ARTWORK_FILES.manifest), pkg.manifestBytes);
    writeFileSync(join(dir, ARTWORK_FILES.indexGzip), pkg.indexGzipBytes);
    writeFileSync(join(dir, ARTWORK_FILES.coverage), pkg.coverageBytes);
    for (const [assetName, bytes] of pkg.newParts) {
      writeFileSync(join(dir, assetName), bytes);
    }
  }
  return built;
}

if (import.meta.main) {
  const outRoot = process.argv[2] ?? join(import.meta.dir, "..", "..", "tests", "fixtures", "artwork");
  const { g1, g2, g3 } = writeSyntheticArtworkFixtures(outRoot);
  process.stdout.write(
    `Generated synthetic artwork fixtures under ${outRoot}:\n` +
      `  g1: ${g1.tag} gen=${g1.manifest.generation.slice(0, 12)} artworks=${g1.index.artworks.length} newParts=${g1.newParts.size}\n` +
      `  g2: ${g2.tag} gen=${g2.manifest.generation.slice(0, 12)} artworks=${g2.index.artworks.length} newParts=${g2.newParts.size} reused=${g2.coverage.totals.reusedParts}\n` +
      `  g3: ${g3.tag} gen=${g3.manifest.generation.slice(0, 12)} artworks=${g3.index.artworks.length} newParts=${g3.newParts.size} reused=${g3.coverage.totals.reusedParts}\n`,
  );
}
