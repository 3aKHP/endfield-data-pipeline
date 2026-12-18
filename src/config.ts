import { join, resolve } from "node:path";

export const PIPELINE_NAME = "efdp";
/**
 * Producer version recorded in the tables channel's `manifest.json`
 * (`pipeline.version`), intentionally independent of package.json: it moves
 * only with a deliberate tables-channel manifest change, so bumping the
 * package for the reading snapshots does not rewrite every future tables
 * manifest.
 */
export const PIPELINE_VERSION = "0.2.0";
export const MANIFEST_SCHEMA_VERSION = 2;
export const FINGERPRINT_ALGORITHM = "efdp-vfs-index-fingerprint/v1";

export const HG_CN_LAUNCHER_API = "https://launcher.hypergryph.com/api";
export const HG_CN_GAME_APP_CODE = "6LL0KJuqHBVz33WK";
export const HG_CN_LAUNCHER_APP_CODE = "abYeZZ16BPluCFyT";
export const HG_CN_CHANNEL = 1;
export const HG_CN_SUB_CHANNEL = 1;
export const HG_RES_INDEX_KEY =
  "Assets/Beyond/DynamicAssets/Gameplay/UI/Fonts/";

export const DEFAULT_REPO = "3aKHP/endfield-data-pipeline";
export const TABLE_ASSET_NAME = "endfield-tables.zip";
export const WORLDVIEW_ASSET_NAME = "endfield-worldview.zip";
export const STORY_CN_ASSET_NAME = "endfield-story-CN.zip";
export const MANIFEST_ASSET_NAME = "manifest.json";

export interface WorkdirPaths {
  root: string;
  stateFile: string;
  baselineDir: string;
  extractDir: string;
  candidateDir: string;
  storyDir: string;
  distDir: string;
}

export function resolveWorkdir(workdir: string): WorkdirPaths {
  const root = resolve(workdir);
  return {
    root,
    stateFile: join(root, "check-state.json"),
    baselineDir: join(root, "baseline"),
    extractDir: join(root, "extract"),
    candidateDir: join(root, "candidate"),
    storyDir: join(root, "story"),
    distDir: join(root, "dist"),
  };
}

/**
 * Parse and validate the 32-byte VFS ChaCha20 key from `EFDP_VFS_KEY`.
 * Never logs key material.
 */
export function loadVfsKeyFromEnv(
  env: Record<string, string | undefined> = process.env,
): Uint8Array {
  const raw = env.EFDP_VFS_KEY?.trim();
  if (!raw) {
    throw new Error(
      "Missing EFDP_VFS_KEY environment variable (expected 64-char hex string).",
    );
  }
  const compact = raw.replace(/[\s-]/g, "");
  if (!/^[0-9a-fA-F]{64}$/.test(compact)) {
    throw new Error(
      "Invalid EFDP_VFS_KEY format (expected 64 hexadecimal characters / 32 bytes).",
    );
  }
  return new Uint8Array(Buffer.from(compact, "hex"));
}

export function sanitizeTagSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function releaseTagForVersion(resVersion: string): string {
  return `data-${sanitizeTagSegment(resVersion)}`;
}
