/**
 * Tiered upstream check for `efdp-artwork/v1`: compares the 5 shared VFS
 * catalogs, resource version, extraction rules, eligibility allowlist, and
 * controlled encoder stack against the newest published `artwork-*` Release.
 *
 * When `versions.res` advances and any of the 5 `readingPairing` VFS catalog
 * digests changed, reports `update_available` even if no artwork `.ab` changed
 * so a zero-new-ZIP metadata release keeps consumer `pairingStatus=verified`.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrictFetcher, type FetchStats } from "../cdn/strictRange.js";
import { DEFAULT_REPO, loadVfsKeyFromEnv } from "../config.js";
import { CdnStager, resolveCdn, type CdnLayout } from "../reading/cdn.js";
import { requireFreeSpace } from "../reading/fs.js";
import { VfsDirectorySource } from "../reading/source.js";
import type { StageMetrics } from "../reading/stage.js";
import { probeTexAdapterEncoder, type TexAdapterOptions } from "./adapter.js";
import { ARTWORK_INDEX_GROUPS } from "./build.js";
import { stageArtworkCatalogs } from "./cdn.js";
import {
  ARTWORK_RULES,
  canonicalJson,
  compareArtworkResVersion,
  type ArtworkEligibilityMeta,
  type ArtworkEncoderMeta,
  type ArtworkVersions,
} from "./contract.js";
import {
  DEFAULT_ELIGIBILITY_PATH,
  loadEligibilityConfig,
  type ArtworkEligibilityConfig,
} from "./eligibility.js";
import {
  defaultArtworkPublishDeps,
  type ArtworkPublishDeps,
  type PublishedArtworkRelease,
} from "./publishGh.js";
import { selectNewestArtworkRelease } from "./publishJudge.js";
import { loadVerifiedBaseline, type VerifiedBaseline } from "./publishRemote.js";

export type ArtworkCheckStatus = "up_to_date" | "update_available" | "drift";

export interface ArtworkDecision {
  status: ArtworkCheckStatus;
  reason: string;
  catalogsChanged: string[];
  rulesChanged: boolean;
  eligibilityChanged: boolean;
  encoderChanged: boolean;
}

export interface ArtworkCheckDecisionInput {
  baseline: {
    res: string;
    rules: number;
    indexes: Record<string, string>;
    eligibility: ArtworkEligibilityMeta;
    encoder: ArtworkEncoderMeta;
  } | null;
  upstream: {
    res: string;
    indexes: Record<string, string>;
  };
  rules: number;
  eligibility: ArtworkEligibilityMeta;
  encoder: ArtworkEncoderMeta;
}

/** Pure decision table for automated vs review-required artwork publication. */
export function decideArtwork(input: ArtworkCheckDecisionInput): ArtworkDecision {
  const { baseline } = input;
  if (!baseline) {
    return {
      status: "update_available",
      reason: "no artwork release has been published yet",
      catalogsChanged: [...ARTWORK_INDEX_GROUPS],
      rulesChanged: false,
      eligibilityChanged: false,
      encoderChanged: false,
    };
  }

  const catalogsChanged = ARTWORK_INDEX_GROUPS.filter(
    (group) => baseline.indexes[group] !== input.upstream.indexes[group],
  );
  const rulesChanged = baseline.rules !== input.rules;
  const eligibilityChanged =
    canonicalJson(baseline.eligibility) !== canonicalJson(input.eligibility);
  const encoderChanged = canonicalJson(baseline.encoder) !== canonicalJson(input.encoder);

  const order = compareArtworkResVersion(input.upstream.res, baseline.res);
  if (order === null) {
    throw new Error(`cannot order resource versions ${baseline.res} and ${input.upstream.res}`);
  }
  if (order < 0) {
    return {
      status: "up_to_date",
      reason: "the upstream is older than the published artwork release",
      catalogsChanged,
      rulesChanged,
      eligibilityChanged,
      encoderChanged,
    };
  }

  const changedReasons: string[] = [];
  if (catalogsChanged.length > 0) changedReasons.push(`${catalogsChanged.length} VFS catalog(s)`);
  if (rulesChanged) changedReasons.push(`rules (${baseline.rules} -> ${input.rules})`);
  if (eligibilityChanged) changedReasons.push("eligibility allowlist");
  if (encoderChanged) changedReasons.push("controlled encoder stack");

  if (order > 0) {
    if (changedReasons.length === 0) {
      return {
        status: "up_to_date",
        reason: "the resource version changed but artwork VFS catalogs, rules, eligibility, and encoder did not",
        catalogsChanged,
        rulesChanged,
        eligibilityChanged,
        encoderChanged,
      };
    }
    return {
      status: "update_available",
      reason: `a new resource version changed ${changedReasons.join(", ")}`,
      catalogsChanged,
      rulesChanged,
      eligibilityChanged,
      encoderChanged,
    };
  }

  // Same resource version
  if (changedReasons.length === 0) {
    return {
      status: "up_to_date",
      reason: "artwork VFS catalogs, rules, eligibility, and encoder did not change",
      catalogsChanged,
      rulesChanged,
      eligibilityChanged,
      encoderChanged,
    };
  }
  return {
    status: "drift",
    reason: `same-version change in ${input.upstream.res}: ${changedReasons.join(", ")}`,
    catalogsChanged,
    rulesChanged,
    eligibilityChanged,
    encoderChanged,
  };
}

export interface ArtworkCheckReport {
  schema: "efdp-artwork-check/1";
  checkedAt: string;
  status: ArtworkCheckStatus;
  reason: string;
  baseline: {
    tag: string;
    res: string;
    revision: number;
    rules: number;
    generation: string;
    manifestSha256: string;
    buildFingerprint: string;
  } | null;
  upstream: ArtworkVersions;
  catalogsChanged: string[];
  rulesChanged: boolean;
  eligibilityChanged: boolean;
  encoderChanged: boolean;
  stage: StageMetrics;
  fetch: FetchStats;
  elapsedMs: number;
}

export interface CheckArtworkOptions {
  repo?: string;
  vfsKey?: Uint8Array;
  eligibilityPath?: string;
  adapter?: TexAdapterOptions;
  fetcher?: StrictFetcher;
  resolve?: () => Promise<CdnLayout>;
  deps?: ArtworkPublishDeps;
  stageDir?: string;
}

export interface CheckArtworkResult {
  report: ArtworkCheckReport;
  baseline: VerifiedBaseline | null;
  baselineRelease: PublishedArtworkRelease | null;
  layout: CdnLayout;
  encoder: ArtworkEncoderMeta;
  eligibility: ArtworkEligibilityConfig;
  fetcher: StrictFetcher;
}

export async function checkArtwork(
  options: CheckArtworkOptions = {},
): Promise<CheckArtworkResult> {
  const t0 = performance.now();
  const repo = options.repo ?? DEFAULT_REPO;
  const vfsKey = options.vfsKey ?? loadVfsKeyFromEnv();
  const eligibility = loadEligibilityConfig(options.eligibilityPath ?? DEFAULT_ELIGIBILITY_PATH);
  const encoder = await probeTexAdapterEncoder(options.adapter);
  const deps = options.deps ?? defaultArtworkPublishDeps();

  const releases = await deps.listReleases(repo);
  const newestRel = selectNewestArtworkRelease(releases);
  const baseline = newestRel ? await loadVerifiedBaseline(deps, newestRel) : null;

  const layout = await (options.resolve ?? resolveCdn)();
  const fetcher = options.fetcher ?? new StrictFetcher();
  const ownStage = options.stageDir === undefined;
  const stageDir = options.stageDir ?? mkdtempSync(join(tmpdir(), "efdp-art-check-"));
  if (!ownStage) mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  try {
    requireFreeSpace(stageDir, 512 * 2 ** 20, "the artwork catalog check");
    const stager = new CdnStager(stageDir, layout, fetcher, 1);
    try {
      await stageArtworkCatalogs(stager);
    } finally {
      stager.close();
    }

    const source = new VfsDirectorySource(stageDir, vfsKey);
    const upstreamIndexes = source.indexDigests(ARTWORK_INDEX_GROUPS);
    const decision = decideArtwork({
      baseline: baseline
        ? {
            res: baseline.res,
            rules: baseline.manifest.rules,
            indexes: baseline.manifest.inputs.indexes,
            eligibility: baseline.manifest.eligibility,
            encoder: baseline.manifest.encoder,
          }
        : null,
      upstream: {
        res: layout.versions.res,
        indexes: upstreamIndexes,
      },
      rules: ARTWORK_RULES,
      eligibility: eligibility.meta,
      encoder,
    });

    const report: ArtworkCheckReport = {
      schema: "efdp-artwork-check/1",
      checkedAt: new Date().toISOString(),
      status: decision.status,
      reason: decision.reason,
      baseline: baseline
        ? {
            tag: baseline.tag,
            res: baseline.res,
            revision: baseline.revision,
            rules: baseline.manifest.rules,
            generation: baseline.manifest.generation,
            manifestSha256: baseline.manifestSha256,
            buildFingerprint: baseline.manifest.buildFingerprint,
          }
        : null,
      upstream: layout.versions,
      catalogsChanged: decision.catalogsChanged,
      rulesChanged: decision.rulesChanged,
      eligibilityChanged: decision.eligibilityChanged,
      encoderChanged: decision.encoderChanged,
      stage: { ...stager.metrics },
      fetch: { ...fetcher.stats },
      elapsedMs: Math.round(performance.now() - t0),
    };

    return {
      report,
      baseline,
      baselineRelease: newestRel,
      layout,
      encoder,
      eligibility,
      fetcher,
    };
  } finally {
    if (ownStage) rmSync(stageDir, { recursive: true, force: true });
  }
}
