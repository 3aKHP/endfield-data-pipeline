import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactArtworkPackage } from "../../src/artwork/build.js";
import {
  ARTWORK_INITIAL_GROUPS,
  artworkTag,
  sha256Hex,
  type ArtworkEncoderMeta,
  type ArtworkReadingPairing,
} from "../../src/artwork/contract.js";
import {
  DEFAULT_ELIGIBILITY_PATH,
  classifyCharacterEligibility,
  loadEligibilityConfig,
  parseEligibilityConfig,
} from "../../src/artwork/eligibility.js";
import { ARTWORK_ASSET_PREFIXES, type ArtworkAssetIndex, type LocatedAsset } from "../../src/artwork/locator.js";
import {
  packArtworkRelease,
  writePackedArtworkRelease,
  type PackArtworkItem,
} from "../../src/artwork/pack.js";
import { buildArtworkPlan, extractPairedImageTags } from "../../src/artwork/plan.js";
import { encodeSolidPng, encodeSolidWebp } from "../../src/artwork/syntheticImage.js";
import { verifyLocalArtworkDir } from "../../src/artwork/publish.js";

function makeMemoryAssetIndex(entries: ReadonlyArray<[string, string]>): ArtworkAssetIndex {
  const byPath = new Map<string, string>(entries);
  const byLowerPath = new Map<string, LocatedAsset>();
  for (const [assetPath, bundleFile] of entries) {
    byLowerPath.set(assetPath.toLowerCase(), { assetPath, bundleFile });
  }
  return {
    byPath,
    byLowerPath,
    listByPrefix(prefix: string) {
      const lp = prefix.toLowerCase();
      return [...byLowerPath.values()]
        .filter((e) => e.assetPath.toLowerCase().startsWith(lp))
        .sort((a, b) => (a.assetPath < b.assetPath ? -1 : a.assetPath > b.assetPath ? 1 : 0));
    },
    resolve(assetPath: string) {
      return byLowerPath.get(assetPath.toLowerCase()) ?? null;
    },
  };
}

const TEST_ENCODER: ArtworkEncoderMeta = {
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

describe("artwork eligibility & reading tag parser", () => {
  test("real config/artwork-eligibility.json loads 36 released characters and excludes placeholder", () => {
    const cfg = loadEligibilityConfig(DEFAULT_ELIGIBILITY_PATH);
    expect(cfg.releasedCharacters.size).toBe(36);
    expect(classifyCharacterEligibility(cfg, "chr_0034_typhoea", false)).toBe("released");
    expect(classifyCharacterEligibility(cfg, "chr_9000_endmin", false)).toBe("excluded_placeholder");
    expect(classifyCharacterEligibility(cfg, "chr_9999_future", true)).toBe("preload");
    expect(classifyCharacterEligibility(cfg, "chr_9999_future", false)).toBe("unknown");
  });

  test("extractPairedImageTags matches paired tags only and ignores inline <image=...> emoji markers", () => {
    const text =
      'Hello <image=emoji_happy> world <image>Reading/doc_a</image> ' +
      '<image=icon_star> <image frameCount="12" frameRate="3">Reading/seq_b</image> ' +
      '<image>fm//Reading/dual_c</image>';
    const tags = extractPairedImageTags(text);
    expect(tags).toEqual([
      { rawInner: "Reading/doc_a", frameCount: null, frameRate: null },
      { rawInner: "Reading/seq_b", frameCount: 12, frameRate: 3 },
      { rawInner: "fm//Reading/dual_c", frameCount: null, frameRate: null },
    ]);
  });
});

describe("artwork plan: 3 groups + eligibility + sequences + fm// dual", () => {
  test("plans character, sns, and reading accurately while isolating preloaded encrypted characters", () => {
    const elig = parseEligibilityConfig(
      new TextEncoder().encode(
        JSON.stringify({
          schema: "efdp-artwork-eligibility/v1",
          rulesVersion: 1,
          region: "CN",
          releasedCharacters: ["chr_0001_alpha"],
          excludedCharacterIds: ["chr_9000_endmin"],
          excludedPosterFiles: ["image_picture_temp.png"],
        }),
      ),
    );

    const P = ARTWORK_ASSET_PREFIXES;
    const assetIndex = makeMemoryAssetIndex([
      [`${P.portrait}chr_0001_alpha.png`, "main/aaaaaaaaaaaaaaaaaaaaaaaa.ab"],
      [`${P.portrait}chr_0099_locked.png`, "main/bbbbbbbbbbbbbbbbbbbbbbbb.ab"],
      [`${P.poster}pic_1_chr_0001_alpha.png`, "main/cccccccccccccccccccccccc.ab"],
      [`${P.poster}pic_1_chr_0099_locked.png`, "main/bbbbbbbbbbbbbbbbbbbbbbbb.ab"],
      [`${P.poster}image_picture_temp.png`, "main/dddddddddddddddddddddddd.ab"],
      [`${P.sns}sns_img_1.png`, "main/eeeeeeeeeeeeeeeeeeeeeeee.ab"],
      [`${P.sns}sns_orphan.png`, "main/ffffffffffffffffffffffff.ab"],
      [`${P.reading}doc_plain.png`, "initial/111111111111111111111111.ab"],
      [`${P.reading}doc_dual_m.png`, "initial/222222222222222222222222.ab"],
      [`${P.reading}doc_dual_f.png`, "initial/333333333333333333333333.ab"],
      [`${P.reading}doc_seq_001.png`, "initial/444444444444444444444444.ab"],
      [`${P.reading}doc_seq_002.png`, "initial/555555555555555555555555.ab"],
      [`${P.reading}doc_seq_003.png`, "initial/666666666666666666666666.ab"],
    ]);

    const plan = buildArtworkPlan({
      characterTable: {
        chr_0001_alpha: { name: { id: "k_alpha" } },
        chr_0099_locked: { name: { id: "k_locked" } },
        chr_9000_endmin: { name: { id: "k_placeholder" } },
      },
      i18nCN: {
        k_alpha: "阿尔法",
        k_read_1: "正文 <image=emoji_1> <image>Reading/doc_plain</image>",
        k_read_2: "<image>fm//Reading/doc_dual</image>",
        k_read_3: '<image frameCount="3" frameRate="6">Reading/doc_seq</image>',
      },
      i18nEN: { k_alpha: "Alpha" },
      snsDialogTable: {
        sns_t1: {
          dialogContentData: {
            "1": { contentType: 2, contentParam: ["sns_img_1", "sns_stale_missing"] },
          },
        },
      },
      richContentTable: {
        rc_1: { contentList: [{ content: { id: "k_read_1" } }] },
        rc_2: { contentList: [{ content: { id: "k_read_2" } }] },
        rc_3: { contentList: [{ content: { id: "k_read_3" } }] },
      },
      assetIndex,
      eligibility: elig,
      isBundleLocked: (bundle) => bundle === "main/bbbbbbbbbbbbbbbbbbbbbbbb.ab",
    });

    expect(plan.preloadExcluded).toBe(2); // portrait + poster of chr_0099_locked
    expect(plan.unknownEligibility).toBe(0);
    expect(plan.snsStats).toEqual({
      expectedRefs: 2,
      boundRefs: 1,
      unboundTextRefs: 1,
      orphanAssetsExcluded: 1,
    });
    expect(plan.readingStats).toEqual({
      expectedTags: 3,
      boundTags: 3,
      expandedCandidates: 4,
    });

    const ids = plan.artworks.map((a) => a.id);
    expect(ids).toEqual([
      "art:character:portrait:chr_0001_alpha",
      "art:character:potential:chr_0001_alpha:pic_1",
      "art:reading:illustration:doc_dual_f",
      "art:reading:illustration:doc_dual_m",
      "art:reading:illustration:doc_plain",
      "art:reading:illustration:doc_seq",
      "art:sns:message_image:sns_img_1",
    ]);
    const seq = plan.artworks.find((a) => a.id === "art:reading:illustration:doc_seq")!;
    expect(seq.sequence).toEqual({
      frameCount: 3,
      frameRate: 6,
      representativeFrame: 1,
      verifiedFrames: 3,
    });
  });
});

describe("artwork pack & pure compaction", () => {
  function mkItem(id: string, group: "character" | "sns" | "reading", rgba: [number, number, number, number]): PackArtworkItem {
    const prev = encodeSolidWebp(256, 256, rgba, true);
    const large = encodeSolidWebp(1024, 1024, rgba, true);
    const orig = encodeSolidPng(512, 512, rgba, true);
    return {
      id,
      group,
      kind: group === "character" ? "portrait" : group === "sns" ? "message_image" : "illustration",
      title: id,
      subject: group === "character" ? { charId: "chr_1" } : null,
      variantHint: null,
      sequence: null,
      references:
        group === "character"
          ? [{ scheme: "character_id", charId: "chr_1", kind: "portrait" }]
          : group === "sns"
            ? [{ scheme: "sns_node", scene: "s1", at: "1", refIndex: 0, rawRef: "r1" }]
            : [{ scheme: "reading_tag", richContentId: "rc1", segIndex: 0, textKey: "k1", rawTag: "Reading/x" }],
      source: {
        assetPath: `Assets/${id}.png`,
        sourceAssetMd5: sha256Hex(id).slice(0, 32).toUpperCase(),
        width: 512,
        height: 512,
        hasAlpha: true,
        textureFormat: "BC7",
      },
      variants: {
        preview: { mime: "image/webp", width: 256, height: 256, bytes: prev.length, sha256: sha256Hex(prev), hasAlpha: true, data: prev },
        large: { mime: "image/webp", width: 1024, height: 1024, bytes: large.length, sha256: sha256Hex(large), hasAlpha: true, data: large },
        original: { mime: "image/png", width: 512, height: 512, bytes: orig.length, sha256: sha256Hex(orig), hasAlpha: true, data: orig },
      },
    };
  }

  test("reuses historical parts on incremental build and preserves generation identically on compaction", () => {
    const dir = mkdtempSync(join(tmpdir(), "efdp-art-pack-"));
    try {
      const idxDigests = {
        "42A8FCA6": sha256Hex("t"),
        D6E622F7: sha256Hex("p"),
        "1CDDBF1F": sha256Hex("m"),
        "7064D8E2": sha256Hex("b"),
        "0CE8FA57": sha256Hex("i"),
      };
      const pairing: ArtworkReadingPairing = {
        readingSchema: "efdp-reading/v1",
        readingRules: 2,
        readingSnapshot: sha256Hex("rsnap"),
        matchedIndexGroups: Object.keys(idxDigests),
        indexDigests: idxDigests,
      };
      const elig = { rulesVersion: 1, allowlistSha256: sha256Hex("allow") };

      const items1 = [
        mkItem("art:character:portrait:chr_1", "character", [10, 20, 30, 200]),
        mkItem("art:character:potential:chr_1:pic_1", "character", [40, 50, 60, 200]),
        mkItem("art:sns:message_image:s1", "sns", [70, 80, 90, 200]),
        mkItem("art:reading:illustration:r1", "reading", [100, 110, 120, 200]),
      ];

      const g1 = packArtworkRelease({
        publishKind: "new_version",
        versions: { launcher: "1.0", game: "1.0", res: "initial_10-1_main_10-1", main: "10-1", initial: "10-1" },
        revision: 1,
        selected: sha256Hex("sel1"),
        indexDigests: idxDigests,
        readingPairing: pairing,
        eligibility: elig,
        encoder: TEST_ENCODER,
        producer: { name: "endfield-data-pipeline", version: "0.6.0", commit: "a".repeat(40) },
        groups: [...ARTWORK_INITIAL_GROUPS],
        items: items1,
        baseline: null,
        characterStats: { expectedEligible: 2, located: 2, decoded: 2 },
        snsStats: { expectedRefs: 1, boundRefs: 1, unboundTextRefs: 0, orphanAssetsExcluded: 0 },
        readingStats: { expectedTags: 1, boundTags: 1, expandedCandidates: 1 },
        skippedSummary: { preloadExcluded: 0, unknownEligibility: 0, lockedEncryptedReleased: 0, decodeErrors: 0 },
      });
      const g1Dir = join(dir, "g1");
      writePackedArtworkRelease(g1Dir, g1);
      verifyLocalArtworkDir(g1Dir);

      // G2: drop pic_1, modify sns -> character reuses G1 parts partially (liveMembers=1 < members=2), reading reuses 100%
      const items2 = [
        items1[0]!,
        mkItem("art:sns:message_image:s1", "sns", [200, 10, 10, 200]),
        items1[3]!,
      ];
      const g2 = packArtworkRelease({
        publishKind: "new_version",
        versions: { launcher: "1.0", game: "1.0", res: "initial_10-2_main_10-2", main: "10-2", initial: "10-2" },
        revision: 1,
        selected: sha256Hex("sel2"),
        indexDigests: idxDigests,
        readingPairing: pairing,
        eligibility: elig,
        encoder: TEST_ENCODER,
        producer: { name: "endfield-data-pipeline", version: "0.6.0", commit: "a".repeat(40) },
        groups: [...ARTWORK_INITIAL_GROUPS],
        items: items2,
        baseline: { tag: g1.tag, manifestSha256: g1.manifestSha256, manifest: g1.manifest, index: g1.index },
        characterStats: { expectedEligible: 1, located: 1, decoded: 1 },
        snsStats: { expectedRefs: 1, boundRefs: 1, unboundTextRefs: 0, orphanAssetsExcluded: 0 },
        readingStats: { expectedTags: 1, boundTags: 1, expandedCandidates: 1 },
        skippedSummary: { preloadExcluded: 0, unknownEligibility: 0, lockedEncryptedReleased: 0, decodeErrors: 0 },
      });
      const g2Dir = join(dir, "g2");
      writePackedArtworkRelease(g2Dir, g2);
      verifyLocalArtworkDir(g2Dir);
      expect(g2.coverage.totals.reusedParts).toBe(6);
      expect(g2.coverage.totals.newParts).toBe(3);
      const reusedChar = g2.manifest.parts.find((p) => p.group === "character" && p.variant === "large")!;
      expect(reusedChar.members).toBe(2);
      expect(reusedChar.liveMembers).toBe(1);

      // G3 compaction from G2 (searching g2Dir and g1Dir for reused historical parts)
      const g3Dir = join(dir, "g3");
      const g3 = compactArtworkPackage({
        baselineDir: g2Dir,
        partSearchDirs: [g2Dir, g1Dir],
        outDir: g3Dir,
        revision: 2,
      });
      verifyLocalArtworkDir(g3Dir);
      expect(g3.tag).toBe(artworkTag("initial_10-2_main_10-2", 2));
      expect(g3.manifest.publishKind).toBe("compaction");
      expect(g3.manifest.generation).toBe(g2.manifest.generation);
      expect(g3.coverage.totals.reusedParts).toBe(0);
      expect(g3.coverage.totals.newParts).toBe(9);
      expect(g3.manifest.parts.every((p) => p.liveMembers === p.members)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
