/**
 * End-to-end CDN artwork pipeline runner (`efdp artwork run`):
 *   check upstream -> download verified baseline metadata -> stage planning
 *   inputs -> incrementally build candidate (reusing unchanged `.ab` objects
 *   from baseline) -> emit `run.json` and `build-report.json`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrictFetcher } from "../cdn/strictRange.js";
import { DEFAULT_REPO, loadVfsKeyFromEnv } from "../config.js";
import { loadBaseline as loadReadingBaseline } from "../reading/baseline.js";
import { CdnStager, resolveCdn, type CdnLayout } from "../reading/cdn.js";
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from "../reading/exit.js";
import { VfsDirectorySource } from "../reading/source.js";
import { GuardedStager, type StageMetrics } from "../reading/stage.js";
import type { TexAdapterOptions } from "./adapter.js";
import { ARTWORK_INDEX_GROUPS, buildArtworkPackage } from "./build.js";
import {
  writePrivateJsonReport,
  type BuildArtworkReport,
  type LoadedLocalBaseline,
} from "./buildCommon.js";
import { stageArtworkBundles, stageArtworkPlanningInputs } from "./cdn.js";
import { checkArtwork, type ArtworkCheckReport } from "./check.js";
import {
  ARTWORK_COVERAGE_MAX_BYTES,
  ARTWORK_FILES,
  parseArtworkCoverage,
  sha256Hex,
  validateArtworkPackage,
  type ArtworkPublishKind,
} from "./contract.js";
import {
  defaultArtworkPublishDeps,
  type ArtworkPublishDeps,
  type PublishedArtworkRelease,
} from "./publishGh.js";
import type { VerifiedBaseline } from "./publishRemote.js";
import { parseJsonNoDuplicateKeys } from "./strictJson.js";

export interface RunArtworkOptions {
  outDir: string;
  repo?: string;
  stageDir?: string;
  keepStage?: boolean;
  revision?: number;
  eligibilityPath?: string;
  bundleFile?: string;
  vfsKey?: Uint8Array;
  adapter?: TexAdapterOptions;
  reportPath?: string;
  buildReportPath?: string;
  approvedRemovedIds?: ReadonlySet<string>;
  noReuseDecode?: boolean;
  concurrency?: number;
  deps?: ArtworkPublishDeps;
  fetcher?: StrictFetcher;
  resolve?: () => Promise<CdnLayout>;
}

export interface RunArtworkReport {
  schema: "efdp-artwork-run/1";
  status: "up_to_date" | "built" | "drift" | "review_required" | "failed";
  exitCode: number;
  confirmedDrift: boolean;
  check: ArtworkCheckReport;
  readingPairingTarget: { tag: string | null; snapshot: string | null };
  build: {
    tag: string;
    publishKind: ArtworkPublishKind;
    generation: string;
    buildFingerprint: string;
    manifestSha256: string;
    baselineTag: string | null;
    baselineManifestSha256: string | null;
    reusedFromBaseline: number;
    decodedFresh: number;
    totals: BuildArtworkReport["totals"];
    skippedSummary: BuildArtworkReport["skippedSummary"];
    diff: {
      addedIds: number;
      removedIds: number;
      changedObjectIds: number;
      changedBindingIds: number;
    };
    gate: BuildArtworkReport["gate"];
    elapsedSec: number;
    stage: StageMetrics;
  } | null;
}

async function hydrateLoadedBaseline(
  deps: ArtworkPublishDeps,
  baseline: VerifiedBaseline,
  release: PublishedArtworkRelease,
): Promise<LoadedLocalBaseline> {
  const covAsset = release.assets.find((a) => a.name === ARTWORK_FILES.coverage);
  if (!covAsset) {
    throw new Error(`baseline release ${release.tag} is missing ${ARTWORK_FILES.coverage}`);
  }
  const scratch = mkdtempSync(join(tmpdir(), "efdp-art-cov-"));
  try {
    const dst = join(scratch, ARTWORK_FILES.coverage);
    await deps.downloadUrl(covAsset.url, ARTWORK_COVERAGE_MAX_BYTES, dst);
    const st = statSync(dst);
    if (st.size !== baseline.manifest.coverage.bytes) {
      throw new Error(`baseline ${release.tag} coverage size mismatch`);
    }
    const raw = readFileSync(dst);
    if (sha256Hex(raw) !== baseline.manifest.coverage.sha256) {
      throw new Error(`baseline ${release.tag} coverage SHA-256 mismatch`);
    }
    const coverage = parseArtworkCoverage(
      parseJsonNoDuplicateKeys(raw.toString("utf8"), `${release.tag}/${ARTWORK_FILES.coverage}`),
    );
    validateArtworkPackage(baseline.manifest, baseline.index, coverage);
    return {
      tag: baseline.tag,
      manifest: baseline.manifest,
      manifestSha256: baseline.manifestSha256,
      index: baseline.index,
      coverage,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function matchesReadingPairing(
  reading: {
    res: string;
    manifest: { schema: string; rules: number; inputs: { indexes: Record<string, string> } };
  },
  resVersion: string,
  upstreamIndexes: Readonly<Record<string, string>>,
): boolean {
  if (reading.res !== resVersion) return false;
  if (reading.manifest.schema !== "efdp-reading/v1" || reading.manifest.rules !== 2) return false;
  return ARTWORK_INDEX_GROUPS.every(
    (g) =>
      typeof upstreamIndexes[g] === "string" &&
      upstreamIndexes[g].length > 0 &&
      reading.manifest.inputs.indexes[g] === upstreamIndexes[g],
  );
}

async function findMatchingReadingSnapshot(
  repo: string,
  resVersion: string,
  upstreamIndexes: Readonly<Record<string, string>>,
): Promise<{ tag: string | null; snapshot: string | null }> {
  try {
    const readingBase = await loadReadingBaseline(repo);
    if (readingBase.newest && matchesReadingPairing(readingBase.newest, resVersion, upstreamIndexes)) {
      return {
        tag: readingBase.newest.tag,
        snapshot: readingBase.newest.manifest.snapshot,
      };
    }
  } catch {
    // Non-fatal: readingPairing.indexDigests independently proves pairing even when readingSnapshot is null.
  }
  return { tag: null, snapshot: null };
}

export async function runArtworkPipeline(
  options: RunArtworkOptions,
): Promise<RunArtworkReport> {
  const repo = options.repo ?? DEFAULT_REPO;
  const vfsKey = options.vfsKey ?? loadVfsKeyFromEnv();
  const deps = options.deps ?? defaultArtworkPublishDeps();
  const stageDir = options.stageDir ?? `${options.outDir.replace(/\/+$/, "")}.stage`;
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  const checked = await checkArtwork({
    repo,
    vfsKey,
    eligibilityPath: options.eligibilityPath,
    adapter: options.adapter,
    fetcher: options.fetcher,
    resolve: options.resolve,
    deps,
    stageDir,
  });

  const explicitRevision = options.revision ?? null;
  if (
    checked.report.status === "update_available" &&
    explicitRevision !== null &&
    explicitRevision !== 1
  ) {
    throw new Error(
      `new resource version must start at revision 1 (got --revision ${explicitRevision})`,
    );
  }
  const confirmedDrift = checked.report.status === "drift" && explicitRevision !== null;
  if (confirmedDrift) {
    const baseRev = checked.baseline?.revision ?? 0;
    if (!checked.baseline || explicitRevision <= baseRev) {
      throw new Error(
        `same-version republication requires --revision greater than baseline revision ${baseRev} (got ${explicitRevision})`,
      );
    }
  }

  if (checked.report.status === "up_to_date") {
    const report: RunArtworkReport = {
      schema: "efdp-artwork-run/1",
      status: "up_to_date",
      exitCode: EXIT_OK,
      confirmedDrift: false,
      check: checked.report,
      readingPairingTarget: { tag: null, snapshot: null },
      build: null,
    };
    if (options.reportPath) writePrivateJsonReport(options.reportPath, report);
    if (!options.keepStage && existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true });
    }
    return report;
  }

  const publishKind: ArtworkPublishKind =
    checked.report.status === "drift" ? "content_revision" : "new_version";
  const revision =
    checked.report.status === "drift"
      ? (explicitRevision ?? (checked.baseline?.revision ?? 0) + 1)
      : 1;

  if (existsSync(options.outDir)) {
    throw new Error(`output directory already exists: ${options.outDir}`);
  }

  const loadedBaseline =
    checked.baseline && checked.baselineRelease
      ? await hydrateLoadedBaseline(deps, checked.baseline, checked.baselineRelease)
      : null;

  const source = new VfsDirectorySource(stageDir, vfsKey);
  const upstreamIndexes = source.indexDigests(ARTWORK_INDEX_GROUPS);
  const readingTarget = await findMatchingReadingSnapshot(
    repo,
    checked.layout.versions.res,
    upstreamIndexes,
  );

  const cdnStager = new CdnStager(
    stageDir,
    checked.layout,
    checked.fetcher,
    options.concurrency ?? 4,
  );
  const guardedStager = new GuardedStager(cdnStager, stageDir);

  let completed = false;
  try {
    await stageArtworkPlanningInputs(source, guardedStager);
    const buildReportPath =
      options.buildReportPath ?? `${options.outDir.replace(/\/+$/, "")}.build-report.json`;

    const built = await buildArtworkPackage({
      vfsRoot: stageDir,
      outDir: options.outDir,
      versions: checked.layout.versions,
      revision,
      publishKind,
      eligibilityPath: options.eligibilityPath,
      baseline: loadedBaseline,
      source,
      stageBundles: (bundles) => stageArtworkBundles(source, guardedStager, bundles),
      reuseDecodedFromBaseline: !options.noReuseDecode,
      currentEncoder: checked.encoder,
      readingSnapshot: readingTarget.snapshot,
      bundleFile: options.bundleFile,
      vfsKey,
      adapter: options.adapter,
      reportPath: buildReportPath,
      approvedRemovedIds: options.approvedRemovedIds,
    });

    let status: RunArtworkReport["status"];
    let exitCode: number;
    if (!built.report.gate.ok && built.report.gate.exitCode === EXIT_ERROR) {
      status = "failed";
      exitCode = EXIT_ERROR;
    } else if (checked.report.status === "drift" && !confirmedDrift) {
      status = "drift";
      exitCode = EXIT_DRIFT;
    } else if (!built.report.gate.ok) {
      status = "review_required";
      exitCode = built.report.gate.exitCode;
    } else {
      status = "built";
      exitCode = EXIT_OK;
    }

    const report: RunArtworkReport = {
      schema: "efdp-artwork-run/1",
      status,
      exitCode,
      confirmedDrift,
      check: checked.report,
      readingPairingTarget: readingTarget,
      build: {
        tag: built.report.tag,
        publishKind: built.report.publishKind,
        generation: built.report.generation,
        buildFingerprint: built.report.buildFingerprint,
        manifestSha256: built.report.manifestSha256,
        baselineTag: built.report.baselineTag,
        baselineManifestSha256: built.report.baselineManifestSha256,
        reusedFromBaseline: built.report.reusedFromBaseline ?? 0,
        decodedFresh: built.report.decodedFresh ?? 0,
        totals: built.report.totals,
        skippedSummary: built.report.skippedSummary,
        diff: {
          addedIds: built.report.diff.addedIds.length,
          removedIds: built.report.diff.removedIds.length,
          changedObjectIds: built.report.diff.changedObjectIds.length,
          changedBindingIds: built.report.diff.changedBindingIds.length,
        },
        gate: built.report.gate,
        elapsedSec: built.report.elapsedSec,
        stage: { ...cdnStager.metrics },
      },
    };
    if (options.reportPath) writePrivateJsonReport(options.reportPath, report);
    completed = true;
    return report;
  } finally {
    cdnStager.close();
    if (completed && !options.keepStage && existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}
