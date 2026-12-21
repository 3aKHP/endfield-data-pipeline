/** Synthetic artwork catalog definitions for G1 / G2 / G3 contract fixtures. */
import {
  sha256Hex,
  type ArtworkEncoderMeta,
  type ArtworkReference,
  type ArtworkSequenceMeta,
  type ArtworkSubject,
} from "./contract.js";

/**
 * Simulated encoder metadata for zero-Python contract fixtures.
 * Note: Synthetic fixtures encode solid test PNG/WebP blobs via pure-TS helpers
 * (`syntheticImage.ts`) so contract tests stay zero-dependency and deterministic;
 * production encoder determinism is verified separately via `tools/tex-adapter/check_env.py`.
 */
export const FIXTURE_ENCODER: ArtworkEncoderMeta = {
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

export const FIXTURE_ELIGIBILITY = {
  rulesVersion: 1,
  allowlistSha256: sha256Hex("efdp-artwork-fixture-allowlist-v1\n"),
};

export interface SyntheticArtworkSpec {
  id: string;
  group: "character" | "sns" | "reading";
  kind: string;
  title: string;
  subject: ArtworkSubject | null;
  variantHint: "m" | "f" | null;
  sequence: ArtworkSequenceMeta | null;
  references: ArtworkReference[];
  assetPath: string;
  sourceMd5Tag: string;
  width: number;
  height: number;
  hasAlpha: boolean;
  rgba: readonly [number, number, number, number];
}


export function fixtureIndexDigests(seed: string): Record<string, string> {
  return {
    "42A8FCA6": sha256Hex(`${seed}:42A8FCA6`),
    "775A31D1": sha256Hex(`${seed}:775A31D1`),
    D6E622F7: sha256Hex(`${seed}:D6E622F7`),
    "1CDDBF1F": sha256Hex(`${seed}:1CDDBF1F`),
    "7064D8E2": sha256Hex(`${seed}:7064D8E2`),
    "0CE8FA57": sha256Hex(`${seed}:0CE8FA57`),
  };
}

export function g1Specs(): SyntheticArtworkSpec[] {
  return [
    {
      id: "art:character:portrait:chr_0000_fixture",
      group: "character",
      kind: "portrait",
      title: "合成干员 · 全身立绘",
      subject: { charId: "chr_0000_fixture", names: { CN: "合成干员", EN: "Fixture Operator" } },
      variantHint: null,
      sequence: null,
      references: [{ scheme: "character_id", charId: "chr_0000_fixture", kind: "portrait" }],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/CharacterPortrait/chr_0000_fixture.png",
      sourceMd5Tag: "g1:portrait:chr_0000_fixture",
      width: 1536,
      height: 1536,
      hasAlpha: true,
      rgba: [40, 120, 220, 180],
    },
    {
      id: "art:character:potential:chr_0000_fixture:pic_1",
      group: "character",
      kind: "potential",
      title: "合成干员 · 潜能插画 pic_1",
      subject: { charId: "chr_0000_fixture", names: { CN: "合成干员", EN: "Fixture Operator" } },
      variantHint: null,
      sequence: null,
      references: [{ scheme: "character_id", charId: "chr_0000_fixture", kind: "potential" }],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Textures/SpaceShip/ImagePoster/LargeSize/chr_0000_fixture_pic_1.png",
      sourceMd5Tag: "g1:potential:pic_1",
      width: 1600,
      height: 800,
      hasAlpha: false,
      rgba: [220, 90, 40, 255],
    },
    {
      id: "art:character:potential:chr_0000_fixture:pic_3",
      group: "character",
      kind: "potential",
      title: "合成干员 · 潜能插画 pic_3",
      subject: { charId: "chr_0000_fixture", names: { CN: "合成干员", EN: "Fixture Operator" } },
      variantHint: null,
      sequence: null,
      references: [{ scheme: "character_id", charId: "chr_0000_fixture", kind: "potential" }],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Textures/SpaceShip/ImagePoster/LargeSize/chr_0000_fixture_pic_3.png",
      sourceMd5Tag: "g1:potential:pic_3",
      width: 1600,
      height: 800,
      hasAlpha: false,
      rgba: [50, 190, 110, 255],
    },
    {
      id: "art:sns:message_image:sns_fixture_img_1",
      group: "sns",
      kind: "message_image",
      title: "合成通讯配图 1",
      subject: null,
      variantHint: null,
      sequence: null,
      references: [
        { scheme: "sns_node", scene: "sns_fixture", at: "1", refIndex: 0, rawRef: "sns_fixture_img_1" },
      ],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/SNS/Picture/sns_fixture_img_1.png",
      sourceMd5Tag: "g1:sns:img_1",
      width: 1200,
      height: 800,
      hasAlpha: false,
      rgba: [180, 140, 60, 255],
    },
    {
      id: "art:reading:illustration:reading_fixture_plain",
      group: "reading",
      kind: "illustration",
      title: "合成阅读插图",
      subject: null,
      variantHint: null,
      sequence: null,
      references: [
        {
          scheme: "reading_tag",
          richContentId: "rc_fixture_1",
          segIndex: 0,
          textKey: "t_fixture_read_1",
          rawTag: "Reading/reading_fixture_plain",
        },
      ],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/Reading/reading_fixture_plain.png",
      sourceMd5Tag: "g1:reading:plain",
      width: 1200,
      height: 900,
      hasAlpha: false,
      rgba: [90, 80, 170, 255],
    },
    {
      id: "art:reading:illustration:reading_fixture_dual_m",
      group: "reading",
      kind: "illustration",
      title: "合成阅读插图（男主版）",
      subject: null,
      variantHint: "m",
      sequence: null,
      references: [
        {
          scheme: "reading_tag",
          richContentId: "rc_fixture_2",
          segIndex: 0,
          textKey: "t_fixture_read_2",
          rawTag: "fm//Reading/reading_fixture_dual",
        },
      ],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/Reading/reading_fixture_dual_m.png",
      sourceMd5Tag: "g1:reading:dual_m",
      width: 1200,
      height: 900,
      hasAlpha: true,
      rgba: [30, 150, 200, 200],
    },
    {
      id: "art:reading:illustration:reading_fixture_dual_f",
      group: "reading",
      kind: "illustration",
      title: "合成阅读插图（女主版）",
      subject: null,
      variantHint: "f",
      sequence: null,
      references: [
        {
          scheme: "reading_tag",
          richContentId: "rc_fixture_2",
          segIndex: 0,
          textKey: "t_fixture_read_2",
          rawTag: "fm//Reading/reading_fixture_dual",
        },
      ],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/Reading/reading_fixture_dual_f.png",
      sourceMd5Tag: "g1:reading:dual_f",
      width: 1200,
      height: 900,
      hasAlpha: true,
      rgba: [210, 80, 150, 200],
    },
    {
      id: "art:reading:illustration:reading_fixture_seq",
      group: "reading",
      kind: "illustration",
      title: "合成序列插图（代表帧）",
      subject: null,
      variantHint: null,
      sequence: { frameCount: 3, frameRate: 12, representativeFrame: 1, verifiedFrames: 3 },
      references: [
        {
          scheme: "reading_tag",
          richContentId: "rc_fixture_3",
          segIndex: 0,
          textKey: "t_fixture_read_3",
          rawTag: "Reading/reading_fixture_seq",
        },
      ],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/Reading/reading_fixture_seq_001.png",
      sourceMd5Tag: "g1:reading:seq",
      width: 1280,
      height: 1280,
      hasAlpha: true,
      rgba: [120, 210, 190, 220],
    },
  ];
}

export function g2Specs(): SyntheticArtworkSpec[] {
  const base = g1Specs().filter(
    (s) => s.id !== "art:character:potential:chr_0000_fixture:pic_3",
  );
  // Modify sns_fixture_img_1 color/image
  const modified = base.map((s) =>
    s.id === "art:sns:message_image:sns_fixture_img_1"
      ? {
          ...s,
          sourceMd5Tag: "g2:sns:img_1_v2",
          rgba: [240, 170, 30, 255] as const,
        }
      : s,
  );
  // Add a new potential artwork + a second SNS artwork with identical bytes to img_1 (dedup test)
  modified.push(
    {
      id: "art:character:potential:chr_0000_fixture:pic_5",
      group: "character",
      kind: "potential",
      title: "合成干员 · 潜能插画 pic_5",
      subject: { charId: "chr_0000_fixture", names: { CN: "合成干员", EN: "Fixture Operator" } },
      variantHint: null,
      sequence: null,
      references: [{ scheme: "character_id", charId: "chr_0000_fixture", kind: "potential" }],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Textures/SpaceShip/ImagePoster/LargeSize/chr_0000_fixture_pic_5.png",
      sourceMd5Tag: "g2:potential:pic_5",
      width: 1600,
      height: 800,
      hasAlpha: false,
      rgba: [160, 60, 220, 255],
    },
    {
      id: "art:sns:message_image:sns_fixture_img_2",
      group: "sns",
      kind: "message_image",
      title: "合成通讯配图 2（同图去重）",
      subject: null,
      variantHint: null,
      sequence: null,
      references: [
        { scheme: "sns_node", scene: "sns_fixture", at: "2", refIndex: 0, rawRef: "sns_fixture_img_2" },
      ],
      assetPath: "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/SNS/Picture/sns_fixture_img_2.png",
      sourceMd5Tag: "g2:sns:img_2_same_bytes",
      width: 1200,
      height: 800,
      hasAlpha: false,
      rgba: [240, 170, 30, 255],
    },
  );
  return modified;
}
