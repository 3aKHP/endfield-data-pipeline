/**
 * Zero-network unit tests for EFDP artwork CDN check decision matrix,
 * unclassified character lock-probe collection, and `recordSelected`
 * fingerprint equivalence.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decideArtwork } from "../../src/artwork/check.js";
import {
  ARTWORK_FILES,
  selectedArtworkFingerprint,
  type ArtworkEligibilityMeta,
  type ArtworkEncoderMeta,
  type ArtworkManifest,
} from "../../src/artwork/contract.js";
import { ARTWORK_INDEX_GROUPS } from "../../src/artwork/build.js";
import type { ArtworkEligibilityConfig } from "../../src/artwork/eligibility.js";
import type { ArtworkAssetIndex, LocatedAsset } from "../../src/artwork/locator.js";
import { collectUnclassifiedCharacterBundles } from "../../src/artwork/plan.js";
import { judgeArtworkPublication } from "../../src/artwork/publishJudge.js";
import { matchesReadingPairing } from "../../src/artwork/run.js";
import { VfsDirectorySource } from "../../src/reading/source.js";

const BASE_ELIGIBILITY: ArtworkEligibilityMeta = {
  rulesVersion: 1,
  allowlistSha256: "a".repeat(64),
};

const BASE_ENCODER: ArtworkEncoderMeta = {
  adapter: "efdp-tex-adapter/1",
  runtime: "linux-x64",
  unitypy: "1.25.3",
  texture2ddecoder: "1.0.6",
  pillow: "12.3.0",
  libwebp: "1.6.0",
  colorSpace: "sRGB",
  stripMetadata: true,
  resample: "lanczos",
  rounding: "round-half-to-even",
  variants: {
    preview: { maxEdge: 256, format: "webp", quality: 85, method: 4, alphaQuality: 100 },
    large: { maxEdge: 1024, format: "webp", quality: 85, method: 4, alphaQuality: 100 },
    original: { maxEdge: null, format: "png", compressLevel: 6, optimize: false },
  },
};

function makeIndexes(seed: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const g of ARTWORK_INDEX_GROUPS) {
    out[g] = seed.repeat(64).slice(0, 64);
  }
  return out;
}

describe("decideArtwork decision table", () => {
  const baseIndexes = makeIndexes("1");

  test("returns update_available on cold start when no baseline exists", () => {
    const d = decideArtwork({
      baseline: null,
      upstream: { res: "initial_13078852-8_main_13078852-8", indexes: baseIndexes },
      rules: 1,
      eligibility: BASE_ELIGIBILITY,
      encoder: BASE_ENCODER,
    });
    expect(d.status).toBe("update_available");
    expect(d.catalogsChanged.length).toBe(ARTWORK_INDEX_GROUPS.length);
  });

  test("returns up_to_date when upstream is older than baseline", () => {
    const d = decideArtwork({
      baseline: {
        res: "initial_13078852-8_main_13078852-8",
        rules: 1,
        indexes: baseIndexes,
        eligibility: BASE_ELIGIBILITY,
        encoder: BASE_ENCODER,
      },
      upstream: { res: "initial_12641590-7_main_12641590-7", indexes: makeIndexes("2") },
      rules: 1,
      eligibility: BASE_ELIGIBILITY,
      encoder: BASE_ENCODER,
    });
    expect(d.status).toBe("up_to_date");
  });

  test("returns update_available on new res_version when VFS catalogs changed (keeps readingPairing verified)", () => {
    const newIndexes = { ...baseIndexes, [ARTWORK_INDEX_GROUPS[0]!]: "2".repeat(64) };
    const d = decideArtwork({
      baseline: {
        res: "initial_12641590-7_main_12641590-7",
        rules: 1,
        indexes: baseIndexes,
        eligibility: BASE_ELIGIBILITY,
        encoder: BASE_ENCODER,
      },
      upstream: { res: "initial_13078852-8_main_13078852-8", indexes: newIndexes },
      rules: 1,
      eligibility: BASE_ELIGIBILITY,
      encoder: BASE_ENCODER,
    });
    expect(d.status).toBe("update_available");
    expect(d.catalogsChanged).toEqual([ARTWORK_INDEX_GROUPS[0]!]);
  });

  test("returns up_to_date on new res_version when catalogs, rules, eligibility, and encoder are all identical", () => {
    const d = decideArtwork({
      baseline: {
        res: "initial_12641590-7_main_12641590-7",
        rules: 1,
        indexes: baseIndexes,
        eligibility: BASE_ELIGIBILITY,
        encoder: BASE_ENCODER,
      },
      upstream: { res: "initial_13078852-8_main_13078852-8", indexes: baseIndexes },
      rules: 1,
      eligibility: BASE_ELIGIBILITY,
      encoder: BASE_ENCODER,
    });
    expect(d.status).toBe("up_to_date");
  });

  test("returns up_to_date on same res_version when nothing changed", () => {
    const d = decideArtwork({
      baseline: {
        res: "initial_13078852-8_main_13078852-8",
        rules: 1,
        indexes: baseIndexes,
        eligibility: BASE_ELIGIBILITY,
        encoder: BASE_ENCODER,
      },
      upstream: { res: "initial_13078852-8_main_13078852-8", indexes: baseIndexes },
      rules: 1,
      eligibility: BASE_ELIGIBILITY,
      encoder: BASE_ENCODER,
    });
    expect(d.status).toBe("up_to_date");
  });

  test("returns drift on same res_version when eligibility allowlist, encoder, rules, or catalog changes", () => {
    const base = {
      res: "initial_13078852-8_main_13078852-8",
      rules: 1,
      indexes: baseIndexes,
      eligibility: BASE_ELIGIBILITY,
      encoder: BASE_ENCODER,
    };

    const dElig = decideArtwork({
      baseline: base,
      upstream: { res: base.res, indexes: baseIndexes },
      rules: 1,
      eligibility: { rulesVersion: 1, allowlistSha256: "b".repeat(64) },
      encoder: BASE_ENCODER,
    });
    expect(dElig.status).toBe("drift");
    expect(dElig.eligibilityChanged).toBe(true);

    const dEnc = decideArtwork({
      baseline: base,
      upstream: { res: base.res, indexes: baseIndexes },
      rules: 1,
      eligibility: BASE_ELIGIBILITY,
      encoder: { ...BASE_ENCODER, libwebp: "1.6.1" },
    });
    expect(dEnc.status).toBe("drift");
    expect(dEnc.encoderChanged).toBe(true);

    const dCat = decideArtwork({
      baseline: base,
      upstream: {
        res: base.res,
        indexes: { ...baseIndexes, [ARTWORK_INDEX_GROUPS[2]!]: "9".repeat(64) },
      },
      rules: 1,
      eligibility: BASE_ELIGIBILITY,
      encoder: BASE_ENCODER,
    });
    expect(dCat.status).toBe("drift");
    expect(dCat.catalogsChanged).toEqual([ARTWORK_INDEX_GROUPS[2]!]);
  });
});

describe("collectUnclassifiedCharacterBundles", () => {
  test("collects bundles ONLY for non-allowlisted, non-excluded characters", () => {
    const located: LocatedAsset[] = [
      {
        assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/CharacterPortrait/chr_0001_rel.png",
        bundleFile: "initial/aaaaaaaaaaaaaaaaaaaaaaaa.ab",
      },
      {
        assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/CharacterPortrait/chr_9000_endmin.png",
        bundleFile: "initial/bbbbbbbbbbbbbbbbbbbbbbbb.ab",
      },
      {
        assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/CharacterPortrait/chr_0099_new.png",
        bundleFile: "main/cccccccccccccccccccccccc.ab",
      },
      {
        assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Textures/SpaceShip/ImagePoster/LargeSize/chr_0099_new_pic_1.png",
        bundleFile: "main/dddddddddddddddddddddddd.ab",
      },
    ];
    const assetIndex: ArtworkAssetIndex = {
      byPath: new Map(located.map((l) => [l.assetPath, l.bundleFile])),
      byLowerPath: new Map(located.map((l) => [l.assetPath.toLowerCase(), l])),
      listByPrefix(prefix: string) {
        const lower = prefix.toLowerCase();
        return located.filter((l) => l.assetPath.toLowerCase().startsWith(lower));
      },
      resolve(p: string) {
        return located.find((l) => l.assetPath.toLowerCase() === p.toLowerCase()) ?? null;
      },
    };
    const eligibility: ArtworkEligibilityConfig = {
      schema: "efdp-artwork-eligibility/v1",
      rulesVersion: 1,
      region: "CN",
      releasedCharacters: new Set(["chr_0001_rel"]),
      excludedCharacterIds: new Set(["chr_9000_endmin"]),
      excludedPosterFiles: new Set(),
      meta: BASE_ELIGIBILITY,
    };

    const bundles = collectUnclassifiedCharacterBundles({
      characterTable: { chr_0001_rel: {}, chr_0099_new: {} },
      assetIndex,
      eligibility,
    });
    expect(bundles).toEqual([
      "main/cccccccccccccccccccccccc.ab",
      "main/dddddddddddddddddddddddd.ab",
    ]);
  });
});

describe("matchesReadingPairing & same-version catalog drift unblocking", () => {
  const baseIndexes = makeIndexes("3");

  test("matchesReadingPairing requires exact res, schema/rules, and all 5 VFS catalog digests", () => {
    const reading = {
      res: "initial_13078852-8_main_13078852-8",
      manifest: {
        schema: "efdp-reading/v1",
        rules: 2,
        inputs: { indexes: { ...baseIndexes, "775A31D1": "f".repeat(64) } },
      },
    };
    expect(matchesReadingPairing(reading, "initial_13078852-8_main_13078852-8", baseIndexes)).toBe(true);
    // Different res version -> false
    expect(matchesReadingPairing(reading, "initial_12641590-7_main_12641590-7", baseIndexes)).toBe(false);
    // Same res version, one of the 5 shared catalogs differs -> false (prevents conflict pairing)
    expect(
      matchesReadingPairing(reading, "initial_13078852-8_main_13078852-8", {
        ...baseIndexes,
        [ARTWORK_INDEX_GROUPS[0]!]: "9".repeat(64),
      }),
    ).toBe(false);
    // Wrong reading rules -> false
    expect(
      matchesReadingPairing(
        { ...reading, manifest: { ...reading.manifest, rules: 1 } },
        "initial_13078852-8_main_13078852-8",
        baseIndexes,
      ),
    ).toBe(false);
  });

  test("judgeArtworkPublication allows explicit higher-revision content_revision when same-version VFS indexes changed", () => {
    const g1Manifest = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "fixtures", "artwork", "g1", ARTWORK_FILES.manifest),
        "utf8",
      ),
    ) as ArtworkManifest;
    const baselineManifest: ArtworkManifest = {
      ...g1Manifest,
      producer: { ...g1Manifest.producer, commit: "a".repeat(40) },
    };
    const newest = {
      tag: `artwork-${baselineManifest.versions.res}-r${baselineManifest.revision}`,
      res: baselineManifest.versions.res,
      revision: baselineManifest.revision,
      manifest: baselineManifest,
    };

    // Identical buildFingerprint + generation + indexes -> shortCircuit no-op
    const sameNoop = judgeArtworkPublication(
      { ...baselineManifest, publishKind: "content_revision", revision: 2 },
      newest,
      { explicitRevision: 2 },
    );
    expect(sameNoop.ok).toBe(false);
    expect("shortCircuit" in sameNoop && sameNoop.shortCircuit).toBe(true);

    // Identical buildFingerprint + generation, but changed inputs.indexes -> allowed with explicit higher revision
    const driftedIndexes = {
      ...baselineManifest.inputs.indexes,
      [ARTWORK_INDEX_GROUPS[0]!]: "e".repeat(64),
    };
    const catalogDriftCand: ArtworkManifest = {
      ...baselineManifest,
      publishKind: "content_revision",
      revision: 2,
      inputs: { ...baselineManifest.inputs, indexes: driftedIndexes },
    };
    const allowed = judgeArtworkPublication(catalogDriftCand, newest, { explicitRevision: 2 });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.kind).toBe("content_revision");
  });

  test("VfsDirectorySource.recordSelected produces identical selectedArtworkFingerprint entry shape", () => {
    const fakeCatalog = {
      version: 1,
      files: new Map([
        [
          "Data/Bundles/Windows/main/aaaaaaaaaaaaaaaaaaaaaaaa.ab",
          {
            name: "Data/Bundles/Windows/main/aaaaaaaaaaaaaaaaaaaaaaaa.ab",
            chunkMd5: "1".repeat(32),
            offset: 0,
            length: 4096,
            dataMd5: "ABCD".repeat(8),
          },
        ],
      ]),
    };
    const src = new VfsDirectorySource("/nonexistent", new Uint8Array(32));
    // Inject catalog state to verify recordSelected without disk I/O
    (src as unknown as { catalogs: Map<string, unknown> }).catalogs.set("7064D8E2", {
      catalog: fakeCatalog,
      sha256: "1".repeat(64),
      md5: "2".repeat(32),
    });
    const entry = src.recordSelected(
      "7064D8E2",
      "Data/Bundles/Windows/main/aaaaaaaaaaaaaaaaaaaaaaaa.ab",
    );
    expect(entry.length).toBe(4096);
    expect(selectedArtworkFingerprint(src.selection())).toBe(
      selectedArtworkFingerprint([
        {
          group: "7064D8E2",
          name: "Data/Bundles/Windows/main/aaaaaaaaaaaaaaaaaaaaaaaa.ab",
          md5: "ABCD".repeat(8),
          length: 4096,
        },
      ]),
    );
  });
});
