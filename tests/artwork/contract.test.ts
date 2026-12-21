import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ARTWORK_FILES,
  ARTWORK_SCHEMA,
  ArtworkContractError,
  artworkTag,
  canonicalJson,
  compareArtworkResVersion,
  deriveGeneration,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  parseArtworkTag,
  selectedArtworkFingerprint,
  sha256Hex,
  sliceVerifiedMember,
  validateArtworkPackage,
  verifyStoreZip,
  type ArtworkCoverage,
  type ArtworkIndex,
  type ArtworkManifest,
} from "../../src/artwork/contract.js";
import { buildSyntheticArtworkFixtures } from "../../src/artwork/fixtureGen.js";

const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");

function loadFrozenGen(name: "g1" | "g2" | "g3"): {
  dir: string;
  manifest: ArtworkManifest;
  index: ArtworkIndex;
  coverage: ArtworkCoverage;
  manifestRaw: Uint8Array;
  indexGzRaw: Uint8Array;
  coverageRaw: Uint8Array;
} {
  const dir = join(FIXTURE_ROOT, name);
  const manifestRaw = readFileSync(join(dir, ARTWORK_FILES.manifest));
  const indexGzRaw = readFileSync(join(dir, ARTWORK_FILES.indexGzip));
  const coverageRaw = readFileSync(join(dir, ARTWORK_FILES.coverage));
  const indexRaw = gunzipSync(indexGzRaw);

  const manifest = parseArtworkManifest(JSON.parse(manifestRaw.toString("utf8")));
  const index = parseArtworkIndex(JSON.parse(indexRaw.toString("utf8")));
  const coverage = parseArtworkCoverage(JSON.parse(coverageRaw.toString("utf8")));

  expect(manifest.index.gzipBytes).toBe(indexGzRaw.length);
  expect(manifest.index.gzipSha256).toBe(sha256Hex(indexGzRaw));
  expect(manifest.index.bytes).toBe(indexRaw.length);
  expect(manifest.index.sha256).toBe(sha256Hex(indexRaw));
  expect(manifest.coverage.bytes).toBe(coverageRaw.length);
  expect(manifest.coverage.sha256).toBe(sha256Hex(coverageRaw));

  validateArtworkPackage(manifest, index, coverage);
  return { dir, manifest, index, coverage, manifestRaw, indexGzRaw, coverageRaw };
}

describe("artwork contract: canonicalJson & identity", () => {
  test("canonicalJson sorts keys by UTF-16 code units, normalizes -0, skips undefined", () => {
    expect(canonicalJson({ b: 1, a: -0, c: undefined, Z: true, _k: [null, "x"] })).toBe(
      '{"Z":true,"_k":[null,"x"],"a":0,"b":1}',
    );
    expect(() => canonicalJson(Number.NaN)).toThrow();
    expect(() => canonicalJson(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => canonicalJson([undefined])).toThrow();
  });

  test("artwork tag helpers and version ranking follow the contract", () => {
    expect(ARTWORK_SCHEMA).toBe("efdp-artwork/v1");
    expect(artworkTag("initial_12641590-7_main_12641590-7", 1)).toBe(
      "artwork-initial_12641590-7_main_12641590-7-r1",
    );
    expect(artworkTag("a/b c", 2)).toBe("artwork-a_b_c-r2");
    expect(parseArtworkTag("artwork-x-r5-r3")).toEqual({ res: "x-r5", revision: 3 });
    expect(parseArtworkTag("artwork-a-r0")).toBeNull();
    expect(parseArtworkTag("reading-a-r1")).toBeNull();
    expect(compareArtworkResVersion("initial_1000-1", "initial_1000-2")).toBe(-1);
    expect(compareArtworkResVersion("a_1", "a_1-0")).toBe(-1);
    expect(compareArtworkResVersion("no_digits", "1")).toBeNull();
  });

  test("selectedArtworkFingerprint deduplicates and sorts deterministically", () => {
    const a = selectedArtworkFingerprint([
      { group: "B", name: "n2", md5: "abcdef0123456789abcdef0123456789", length: 2 },
      { group: "A", name: "n1", md5: "00000000000000000000000000000001", length: 1 },
    ]);
    const b = selectedArtworkFingerprint([
      { group: "A", name: "n1", md5: "00000000000000000000000000000001", length: 1 },
      { group: "B", name: "n2", md5: "ABCDEF0123456789ABCDEF0123456789", length: 2 },
      { group: "A", name: "n1", md5: "00000000000000000000000000000001", length: 1 },
    ]);
    expect(a).toBe(b);
  });
});

describe("artwork contract: frozen 3-generation fixtures (G1 / G2 / G3)", () => {
  test("rebuilt fixtures match frozen bytes under tests/fixtures/artwork/{g1,g2,g3}", () => {
    const rebuilt = buildSyntheticArtworkFixtures();
    for (const name of ["g1", "g2", "g3"] as const) {
      const pkg = rebuilt[name];
      const dir = join(FIXTURE_ROOT, name);
      const filesOnDisk = readdirSync(dir).sort();
      const expectedFiles = [
        ARTWORK_FILES.manifest,
        ARTWORK_FILES.indexGzip,
        ARTWORK_FILES.coverage,
        ...pkg.newParts.keys(),
      ].sort();
      expect(filesOnDisk).toEqual(expectedFiles);

      expect(Buffer.compare(readFileSync(join(dir, ARTWORK_FILES.manifest)), Buffer.from(pkg.manifestBytes))).toBe(0);
      expect(Buffer.compare(readFileSync(join(dir, ARTWORK_FILES.indexGzip)), Buffer.from(pkg.indexGzipBytes))).toBe(0);
      expect(Buffer.compare(readFileSync(join(dir, ARTWORK_FILES.coverage)), Buffer.from(pkg.coverageBytes))).toBe(0);
      for (const [asset, bytes] of pkg.newParts) {
        expect(Buffer.compare(readFileSync(join(dir, asset)), Buffer.from(bytes))).toBe(0);
      }
    }
  });

  test("G1 initial release covers all 3 groups, alpha/opaque, dual fm//, sequence, and legal min offsets 110/109", () => {
    const g1 = loadFrozenGen("g1");
    expect(g1.manifest.publishKind).toBe("new_version");
    expect(g1.index.artworks).toHaveLength(8);
    expect(g1.coverage.totals.reusedParts).toBe(0);
    expect(g1.coverage.totals.newParts).toBe(9);
    expect(g1.coverage.groups.character.byKind).toEqual({ portrait: 1, potential: 2 });
    expect(g1.coverage.groups.reading.sequences).toBe(1);
    expect(g1.coverage.groups.reading.sequencesFullyVerified).toBe(1);

    const webpOffsets: number[] = [];
    const pngOffsets: number[] = [];
    for (const part of g1.manifest.parts) {
      const zipRaw = readFileSync(join(g1.dir, part.asset));
      expect(zipRaw.length).toBe(part.bytes);
      expect(sha256Hex(zipRaw)).toBe(part.sha256);
      const entries = verifyStoreZip(zipRaw, { verifyPayloads: true });
      expect(entries.length).toBe(part.members);
      for (const e of entries) {
        if (e.ext === "webp") webpOffsets.push(e.offset);
        else pngOffsets.push(e.offset);
        const sliced = sliceVerifiedMember(zipRaw, e.member, e.offset, e.bytes);
        expect(sliced.length).toBe(e.bytes);
      }
    }
    expect(Math.min(...webpOffsets)).toBe(110);
    expect(Math.min(...pngOffsets)).toBe(109);
  });

  test("G2 incremental release exercises add, modify, delete, same-group dedup, full reuse, and partial reuse", () => {
    const g1 = loadFrozenGen("g1");
    const g2 = loadFrozenGen("g2");

    expect(g2.manifest.publishKind).toBe("new_version");
    expect(g2.manifest.generation).not.toBe(g1.manifest.generation);
    expect(g2.coverage.diff.addedIds).toBe(2);
    expect(g2.coverage.diff.removedIds).toBe(1);
    expect(g2.coverage.diff.changedObjectIds).toBe(1);

    // Same-group byte dedup in sns: 2 artworks share 1 unique object
    const snsArts = g2.index.artworks.filter((a) => a.group === "sns");
    expect(snsArts).toHaveLength(2);
    expect(snsArts[0]!.variants.large.sha256).toBe(snsArts[1]!.variants.large.sha256);
    expect(snsArts[0]!.variants.large.partSha256).toBe(snsArts[1]!.variants.large.partSha256);
    expect(snsArts[0]!.variants.large.offset).toBe(snsArts[1]!.variants.large.offset);
    expect(g2.coverage.totals.uniqueObjects.large).toBe(8);
    expect(g2.coverage.totals.artworks).toBe(9);

    // Reading group fully reuses G1 parts (no new reading parts in G2)
    const g2Tag = artworkTag(g2.manifest.versions.res, g2.manifest.revision);
    const readingParts = g2.manifest.parts.filter((p) => p.group === "reading");
    expect(readingParts).toHaveLength(3);
    expect(readingParts.every((p) => p.releaseTag !== g2Tag)).toBe(true);

    // Character group partially reuses G1 parts: members=3, liveMembers=2 (pic_3 removed)
    const reusedCharParts = g2.manifest.parts.filter(
      (p) => p.group === "character" && p.releaseTag !== g2Tag,
    );
    expect(reusedCharParts).toHaveLength(3);
    for (const p of reusedCharParts) {
      expect(p.members).toBe(3);
      expect(p.liveMembers).toBe(2);
    }
  });

  test("G3 compaction preserves generation identically to G2 while repacking all parts", () => {
    const g2 = loadFrozenGen("g2");
    const g3 = loadFrozenGen("g3");

    expect(g3.manifest.publishKind).toBe("compaction");
    expect(g3.manifest.revision).toBe(g2.manifest.revision + 1);
    expect(g3.manifest.generation).toBe(g2.manifest.generation);
    expect(g3.coverage.totals.reusedParts).toBe(0);
    expect(g3.coverage.totals.newParts).toBe(9);
    for (const part of g3.manifest.parts) {
      expect(part.liveMembers).toBe(part.members);
    }
    // Generation derived directly from artworks matches both G2 and G3
    expect(
      deriveGeneration({
        rules: g3.index.rules,
        region: g3.index.region,
        artworks: g3.index.artworks,
      }),
    ).toBe(g2.manifest.generation);
  });
});

describe("artwork contract: invariant & tamper rejection", () => {
  test("rejects buildFingerprint tampering", () => {
    const g1 = loadFrozenGen("g1");
    const mutated = structuredClone(g1.manifest);
    mutated.buildFingerprint = "0".repeat(64);
    expect(() => parseArtworkManifest(mutated)).toThrow(ArtworkContractError);
  });

  test("rejects readingPairing.indexDigests mismatch against inputs.indexes", () => {
    const g1 = loadFrozenGen("g1");
    const mutated = structuredClone(g1.manifest);
    mutated.readingPairing.indexDigests.Table = "f".repeat(64);
    expect(() => parseArtworkManifest(mutated)).toThrow(ArtworkContractError);
  });

  test("rejects index generation tampering and unsorted artwork IDs", () => {
    const g1 = loadFrozenGen("g1");
    const badGen = structuredClone(g1.index);
    badGen.generation = "0".repeat(64);
    expect(() => parseArtworkIndex(badGen)).toThrow(ArtworkContractError);

    const unsorted = structuredClone(g1.index);
    [unsorted.artworks[0], unsorted.artworks[1]] = [unsorted.artworks[1]!, unsorted.artworks[0]!];
    expect(() => parseArtworkIndex(unsorted)).toThrow(ArtworkContractError);
  });

  test("rejects cross-group part sharing, excess parts, and bad offset", () => {
    const g1 = loadFrozenGen("g1");

    // Cross-group part sharing: point sns artwork to character part
    const badIndex = structuredClone(g1.index);
    const charPreviewPart = g1.manifest.parts.find((p) => p.group === "character" && p.variant === "preview")!;
    const snsArt = badIndex.artworks.find((a) => a.group === "sns")!;
    snsArt.variants.preview.partSha256 = charPreviewPart.sha256;
    expect(() => validateArtworkPackage(g1.manifest, badIndex, g1.coverage)).toThrow(
      ArtworkContractError,
    );

    // Offset below minimum (109 for WebP, must be >= 110)
    const badOffsetIndex = structuredClone(g1.index);
    badOffsetIndex.artworks[0]!.variants.preview.offset = 109;
    expect(() => parseArtworkIndex(badOffsetIndex)).toThrow(ArtworkContractError);

    // Mismatched liveMembers
    const badManifest = structuredClone(g1.manifest);
    badManifest.parts[0]!.liveMembers = 1;
    if (g1.manifest.parts[0]!.liveMembers === 1) {
      badManifest.parts[0]!.members = 2;
      badManifest.parts[0]!.liveMembers = 2;
    }
    expect(() => validateArtworkPackage(badManifest, g1.index, g1.coverage)).toThrow(
      ArtworkContractError,
    );
  });

  test("S6: enforces group-specific reference schemes and character subject/kind alignment", () => {
    const g1 = loadFrozenGen("g1");

    const badSnsRef = structuredClone(g1.index);
    const sns = badSnsRef.artworks.find((a) => a.group === "sns")!;
    sns.references = [{ scheme: "character_id", charId: "chr_0000_fixture", kind: "portrait" }];
    expect(() => parseArtworkIndex(badSnsRef)).toThrow(/scheme "sns_node"/);

    const badReadingRef = structuredClone(g1.index);
    const reading = badReadingRef.artworks.find((a) => a.group === "reading")!;
    reading.references = [{ scheme: "sns_node", scene: "s", at: "1", refIndex: 0, rawRef: "r" }];
    expect(() => parseArtworkIndex(badReadingRef)).toThrow(/scheme "reading_tag"/);

    const badCharRef = structuredClone(g1.index);
    const ch = badCharRef.artworks.find((a) => a.group === "character" && a.kind === "portrait")!;
    ch.references = [{ scheme: "character_id", charId: ch.subject!.charId!, kind: "potential" }];
    expect(() => parseArtworkIndex(badCharRef)).toThrow(/must match subject\.charId/);
  });
});
