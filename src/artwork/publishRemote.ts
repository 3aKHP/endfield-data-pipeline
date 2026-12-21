/**
 * Remote baseline verification, authenticated historical part verification,
 * and 4-way build/acceptance report digest binding for `publishArtworkRelease`.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ARTWORK_COVERAGE_MAX_BYTES,
  ARTWORK_FILES,
  ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_INDEX_MAX_BYTES,
  ARTWORK_MANIFEST_MAX_BYTES,
  ARTWORK_PART_MAX_BYTES,
  artworkTag,
  parseArtworkIndex,
  parseArtworkManifest,
  sha256Hex,
  type ArtworkIndex,
  type ArtworkManifest,
  type ArtworkPartRecord,
} from "./contract.js";
import type { ArtworkPublishDeps, PublishedArtworkRelease } from "./publishGh.js";
import { verifyLocalArtworkDir } from "./verify.js";

const REPORT_MAX_BYTES = 32 * 1024 * 1024;

export interface VerifiedBaseline {
  tag: string;
  res: string;
  revision: number;
  manifest: ArtworkManifest;
  manifestSha256: string;
  index: ArtworkIndex;
}

export async function downloadAndParseManifest(
  deps: ArtworkPublishDeps,
  rel: PublishedArtworkRelease,
  scratchDir: string,
  filePrefix: string,
): Promise<{ manifest: ArtworkManifest; manifestSha256: string }> {
  const mAsset = rel.assets.find((a) => a.name === ARTWORK_FILES.manifest);
  if (!mAsset) {
    throw new Error(`release ${rel.tag} is missing ${ARTWORK_FILES.manifest}`);
  }
  const dst = join(scratchDir, `${filePrefix}-${ARTWORK_FILES.manifest}`);
  await deps.downloadUrl(mAsset.url, ARTWORK_MANIFEST_MAX_BYTES, dst);
  const stat = statSync(dst);
  if (stat.size > ARTWORK_MANIFEST_MAX_BYTES) {
    throw new Error(`release ${rel.tag} manifest exceeds ${ARTWORK_MANIFEST_MAX_BYTES} bytes`);
  }
  const raw = readFileSync(dst);
  const manifest = parseArtworkManifest(JSON.parse(raw.toString("utf8")));
  const parsedTag = artworkTag(manifest.versions.res, manifest.revision);
  if (parsedTag !== rel.tag) {
    throw new Error(`release ${rel.tag} manifest declares mismatched tag ${parsedTag}`);
  }
  return { manifest, manifestSha256: sha256Hex(raw) };
}

export async function loadVerifiedBaseline(
  deps: ArtworkPublishDeps,
  newestRel: PublishedArtworkRelease,
): Promise<VerifiedBaseline> {
  const scratch = mkdtempSync(join(tmpdir(), "efdp-art-base-"));
  try {
    const { manifest, manifestSha256 } = await downloadAndParseManifest(
      deps,
      newestRel,
      scratch,
      "baseline",
    );
    const idxAsset = newestRel.assets.find((a) => a.name === ARTWORK_FILES.indexGzip);
    if (!idxAsset) {
      throw new Error(`baseline release ${newestRel.tag} is missing ${ARTWORK_FILES.indexGzip}`);
    }
    const idxDst = join(scratch, ARTWORK_FILES.indexGzip);
    await deps.downloadUrl(idxAsset.url, ARTWORK_INDEX_GZIP_MAX_BYTES, idxDst);
    const gzStat = statSync(idxDst);
    if (gzStat.size > ARTWORK_INDEX_GZIP_MAX_BYTES || gzStat.size !== manifest.index.gzipBytes) {
      throw new Error(`baseline ${newestRel.tag} index.json.gz size mismatch`);
    }
    const gzRaw = readFileSync(idxDst);
    if (gzRaw.length !== manifest.index.gzipBytes || sha256Hex(gzRaw) !== manifest.index.gzipSha256) {
      throw new Error(`baseline ${newestRel.tag} index.json.gz SHA-256 mismatch`);
    }
    const idxRaw = gunzipSync(gzRaw, { maxOutputLength: ARTWORK_INDEX_MAX_BYTES });
    if (idxRaw.length !== manifest.index.bytes || sha256Hex(idxRaw) !== manifest.index.sha256) {
      throw new Error(`baseline ${newestRel.tag} uncompressed index.json length or SHA-256 mismatch`);
    }
    const index = parseArtworkIndex(JSON.parse(idxRaw.toString("utf8")));
    if (index.generation !== manifest.generation) {
      throw new Error(`baseline ${newestRel.tag} index generation does not match manifest`);
    }
    return {
      tag: newestRel.tag,
      res: newestRel.res,
      revision: newestRel.revision,
      manifest,
      manifestSha256,
      index,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function verifyHistoricalParts(
  deps: ArtworkPublishDeps,
  localTag: string,
  parts: ReadonlyArray<ArtworkPartRecord>,
  regularByTag: ReadonlyMap<string, PublishedArtworkRelease>,
  baseline: VerifiedBaseline | null,
): Promise<{ error: string } | { error: null; refs: Array<{ part: ArtworkPartRecord; url: string }> }> {
  const manifestCache = new Map<string, ArtworkManifest>();
  if (baseline) manifestCache.set(baseline.tag, baseline.manifest);
  const refs: Array<{ part: ArtworkPartRecord; url: string }> = [];
  const scratch = mkdtempSync(join(tmpdir(), "efdp-art-hist-"));
  let idx = 0;
  try {
    for (const part of parts) {
      if (part.releaseTag === localTag) continue;
      const hist = regularByTag.get(part.releaseTag);
      if (!hist) {
        return {
          error: `reused historical part ${part.asset} references non-regular/missing release ${part.releaseTag}`,
        };
      }
      let histManifest = manifestCache.get(part.releaseTag);
      if (!histManifest) {
        try {
          const loaded = await downloadAndParseManifest(deps, hist, scratch, `hist-${idx++}`);
          histManifest = loaded.manifest;
          manifestCache.set(part.releaseTag, histManifest);
        } catch (err) {
          return {
            error: `historical release ${part.releaseTag} manifest verification failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          };
        }
      }
      const declared = histManifest.parts.find(
        (hp) =>
          hp.releaseTag === part.releaseTag &&
          hp.group === part.group &&
          hp.variant === part.variant &&
          hp.sha256 === part.sha256 &&
          hp.bytes === part.bytes &&
          hp.asset === part.asset &&
          hp.members === part.members,
      );
      if (!declared) {
        return {
          error: `reused historical part ${part.asset} does not match manifest declared on release ${part.releaseTag}`,
        };
      }
      const asset = hist.assets.find((a) => a.name === part.asset);
      if (!asset) {
        return { error: `reused historical part ${part.asset} not found on release ${part.releaseTag}` };
      }
      if (asset.size !== undefined && asset.size !== part.bytes) {
        return {
          error: `reused historical part ${part.asset} on ${part.releaseTag} has size ${asset.size} != expected ${part.bytes}`,
        };
      }
      refs.push({ part, url: asset.url });
    }
    return { error: null, refs };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function verifyHistoricalAnonymousDownloads(
  deps: ArtworkPublishDeps,
  refs: ReadonlyArray<{ part: ArtworkPartRecord; url: string }>,
): Promise<void> {
  if (refs.length === 0) return;
  const scratch = mkdtempSync(join(tmpdir(), "efdp-art-hist-dl-"));
  try {
    for (let i = 0; i < refs.length; i++) {
      const { part, url } = refs[i]!;
      const dst = join(scratch, `${i}-${part.asset}`);
      await deps.downloadUrl(url, ARTWORK_PART_MAX_BYTES, dst);
      const stat = statSync(dst);
      if (stat.size !== part.bytes) {
        throw new Error(
          `historical part ${part.asset} anonymous download size ${stat.size} != ${part.bytes}`,
        );
      }
      const raw = readFileSync(dst);
      if (sha256Hex(raw) !== part.sha256) {
        throw new Error(`historical part ${part.asset} anonymous download SHA-256 mismatch`);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Verify prerelease asset set and perform anonymous read-back of every new asset. */
export async function verifyPrereleaseReadback(
  deps: ArtworkPublishDeps,
  pre: PublishedArtworkRelease,
  expectedAssets: ReadonlySet<string>,
  expectedManifestSha256: string,
): Promise<void> {
  for (const asset of pre.assets) {
    if (!expectedAssets.has(asset.name)) {
      throw new Error(`prerelease ${pre.tag} carries unexpected extra asset ${asset.name}`);
    }
  }
  if (pre.assets.length !== expectedAssets.size) {
    throw new Error(`prerelease ${pre.tag} asset count ${pre.assets.length} != ${expectedAssets.size}`);
  }
  const readbackDir = mkdtempSync(join(tmpdir(), "efdp-art-verify-"));
  try {
    for (const name of expectedAssets) {
      const asset = pre.assets.find((a) => a.name === name);
      if (!asset) throw new Error(`prerelease ${pre.tag} missing asset ${name}`);
      const maxBytes =
        name === ARTWORK_FILES.manifest
          ? ARTWORK_MANIFEST_MAX_BYTES
          : name === ARTWORK_FILES.coverage
            ? ARTWORK_COVERAGE_MAX_BYTES
            : name === ARTWORK_FILES.indexGzip
              ? ARTWORK_INDEX_GZIP_MAX_BYTES
              : ARTWORK_PART_MAX_BYTES;
      await deps.downloadUrl(asset.url, maxBytes, join(readbackDir, name));
    }
    const verified = verifyLocalArtworkDir(readbackDir);
    if (verified.manifestSha256 !== expectedManifestSha256) {
      throw new Error("anonymous read-back manifest SHA-256 mismatch");
    }
  } finally {
    rmSync(readbackDir, { recursive: true, force: true });
  }
}

function readJsonReport(filePath: string, label: string): Record<string, unknown> {
  const stat = statSync(filePath);
  if (stat.size > REPORT_MAX_BYTES) {
    throw new Error(`${label} exceeds ${REPORT_MAX_BYTES} bytes`);
  }
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** Verify 4-way digest binding on a private build report before execution. */
export function verifyBuildReportBinding(
  reportPath: string,
  expected: {
    tag: string;
    generation: string;
    manifestSha256: string;
    publishKind: string;
    buildFingerprint: string;
    baselineTag: string | null;
    baselineManifestSha256: string | null;
  },
): string | null {
  let report: Record<string, unknown>;
  try {
    report = readJsonReport(reportPath, "build report");
  } catch (err) {
    return `invalid build report: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (report.manifestSha256 !== expected.manifestSha256) {
    return "build report manifestSha256 does not match candidate manifest";
  }
  if (report.generation !== expected.generation) {
    return "build report generation does not match candidate manifest";
  }
  if (report.tag !== expected.tag) {
    return `build report tag (${String(report.tag)}) does not match candidate (${expected.tag})`;
  }
  if (report.publishKind !== undefined && report.publishKind !== expected.publishKind) {
    return "build report publishKind does not match candidate manifest";
  }
  if (
    report.buildFingerprint !== undefined &&
    report.buildFingerprint !== expected.buildFingerprint
  ) {
    return "build report buildFingerprint does not match candidate manifest";
  }
  const diffObj =
    report.diff && typeof report.diff === "object" && !Array.isArray(report.diff)
      ? (report.diff as Record<string, unknown>)
      : null;
  const reportBaselineSha = diffObj ? diffObj.baselineManifestSha256 : report.baselineManifestSha256;
  const reportBaselineTag = diffObj ? diffObj.baselineTag : report.baselineTag;
  if (expected.baselineManifestSha256 !== null) {
    if (reportBaselineSha !== expected.baselineManifestSha256) {
      return "build report baselineManifestSha256 does not match published baseline";
    }
    if (reportBaselineTag !== undefined && reportBaselineTag !== expected.baselineTag) {
      return "build report baselineTag does not match published baseline";
    }
  } else if (reportBaselineSha !== null && reportBaselineSha !== undefined) {
    return "build report declares a baselineManifestSha256 when no baseline is published";
  }
  return null;
}

/** Verify an optional acceptance report is bound to this exact candidate and passed. */
export function verifyAcceptanceReportBinding(
  reportPath: string,
  expected: {
    tag: string;
    generation: string;
    manifestSha256: string;
    baselineTag: string | null;
    baselineManifestSha256: string | null;
  },
): string | null {
  let acc: Record<string, unknown>;
  try {
    acc = readJsonReport(reportPath, "acceptance report");
  } catch (err) {
    return `invalid acceptance report: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (acc.ok !== true) {
    return "acceptance report ok is not true";
  }
  if (acc.manifestSha256 !== expected.manifestSha256) {
    return "acceptance report manifestSha256 does not match candidate manifest";
  }
  if (acc.generation !== expected.generation) {
    return "acceptance report generation does not match candidate manifest";
  }
  if (acc.tag !== undefined && acc.tag !== expected.tag) {
    return "acceptance report tag does not match candidate tag";
  }
  if (
    expected.baselineManifestSha256 !== null &&
    acc.baselineManifestSha256 !== undefined &&
    acc.baselineManifestSha256 !== expected.baselineManifestSha256
  ) {
    return "acceptance report baselineManifestSha256 does not match published baseline";
  }
  if (
    expected.baselineTag !== null &&
    acc.baselineTag !== undefined &&
    acc.baselineTag !== expected.baselineTag
  ) {
    return "acceptance report baselineTag does not match published baseline";
  }
  return null;
}
