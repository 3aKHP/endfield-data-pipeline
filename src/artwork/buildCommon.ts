/**
 * Shared local-baseline loader, report types, and atomic 0600 private report
 * writer for `buildArtworkPackage` and `compactArtworkPackage`.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ARTWORK_COVERAGE_MAX_BYTES,
  ARTWORK_FILES,
  ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_INDEX_MAX_BYTES,
  ARTWORK_MANIFEST_MAX_BYTES,
  ArtworkContractError,
  artworkTag,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  sha256Hex,
  validateArtworkPackage,
  type ArtworkCoverage,
  type ArtworkPublishKind,
} from "./contract.js";
import type { ArtworkGateVerdict } from "./gate.js";
import type { BaselineReuseSource, PackedArtworkRelease } from "./pack.js";
import type { InternalPlanDiagnostic } from "./plan.js";
import { parseJsonNoDuplicateKeys } from "./strictJson.js";

export interface BuildArtworkReport {
  tag: string;
  publishKind: ArtworkPublishKind;
  generation: string;
  buildFingerprint: string;
  manifestSha256: string;
  baselineTag: string | null;
  baselineManifestSha256: string | null;
  gate: ArtworkGateVerdict;
  elapsedSec: number;
  totals: PackedArtworkRelease["coverage"]["totals"];
  groups: PackedArtworkRelease["coverage"]["groups"];
  skippedSummary: PackedArtworkRelease["coverage"]["skippedSummary"];
  sizeStats: PackedArtworkRelease["coverage"]["sizeStats"];
  diff: PackedArtworkRelease["diff"];
  reusedFromBaseline?: number;
  decodedFresh?: number;
  diagnostics: InternalPlanDiagnostic[];
  decodeFailures: Array<{ id: string; errorCode: string; error: string }>;
  lockedReleased: Array<{ id: string; bundleFile: string; bflags: number; keyId: number }>;
}

export interface LoadedLocalBaseline extends BaselineReuseSource {
  coverage: ArtworkCoverage;
}

export function readBoundedFile(filePath: string, maxBytes: number, label: string): Buffer {
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new ArtworkContractError(`${label} is not a regular file: ${filePath}`);
  }
  if (st.size > maxBytes) {
    throw new ArtworkContractError(`${label} exceeds size cap (${st.size} > ${maxBytes})`);
  }
  const raw = readFileSync(filePath);
  if (raw.length > maxBytes) {
    throw new ArtworkContractError(`${label} exceeds size cap (${raw.length} > ${maxBytes})`);
  }
  return raw;
}

function assertDigest(raw: Uint8Array, bytes: number, sha256: string, label: string): void {
  if (raw.length !== bytes || sha256Hex(raw) !== sha256) {
    throw new ArtworkContractError(`baseline ${label} digest or size mismatch`);
  }
}

/** Load and strictly validate an existing local artwork release directory as a baseline source. */
export function loadLocalBaseline(baselineDir: string): LoadedLocalBaseline {
  const manifestRaw = readBoundedFile(
    join(baselineDir, ARTWORK_FILES.manifest),
    ARTWORK_MANIFEST_MAX_BYTES,
    ARTWORK_FILES.manifest,
  );
  const manifest = parseArtworkManifest(
    parseJsonNoDuplicateKeys(manifestRaw.toString("utf8"), ARTWORK_FILES.manifest),
  );
  const tag = artworkTag(manifest.versions.res, manifest.revision);

  const indexGzRaw = readBoundedFile(
    join(baselineDir, ARTWORK_FILES.indexGzip),
    ARTWORK_INDEX_GZIP_MAX_BYTES,
    ARTWORK_FILES.indexGzip,
  );
  assertDigest(indexGzRaw, manifest.index.gzipBytes, manifest.index.gzipSha256, ARTWORK_FILES.indexGzip);
  const indexRaw = gunzipSync(indexGzRaw, { maxOutputLength: ARTWORK_INDEX_MAX_BYTES });
  assertDigest(indexRaw, manifest.index.bytes, manifest.index.sha256, ARTWORK_FILES.index);
  const index = parseArtworkIndex(
    parseJsonNoDuplicateKeys(indexRaw.toString("utf8"), ARTWORK_FILES.index),
  );

  const coverageRaw = readBoundedFile(
    join(baselineDir, ARTWORK_FILES.coverage),
    ARTWORK_COVERAGE_MAX_BYTES,
    ARTWORK_FILES.coverage,
  );
  assertDigest(coverageRaw, manifest.coverage.bytes, manifest.coverage.sha256, ARTWORK_FILES.coverage);
  const coverage = parseArtworkCoverage(
    parseJsonNoDuplicateKeys(coverageRaw.toString("utf8"), ARTWORK_FILES.coverage),
  );

  validateArtworkPackage(manifest, index, coverage);
  return { tag, manifest, manifestSha256: sha256Hex(manifestRaw), index, coverage };
}

/**
 * Write a private JSON report atomically with strict 0600 permissions so
 * overwriting an existing permissive file cannot retain loose mode bits.
 */
export function writePrivateJsonReport(reportPath: string, payload: unknown): void {
  const dir = dirname(reportPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${basename(reportPath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, reportPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}
