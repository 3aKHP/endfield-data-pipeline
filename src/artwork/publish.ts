/**
 * Three-stage artwork release publisher (`efdp-artwork/v1` §1.2, §2, §7.5):
 *   1. Verify candidate package + independently verify baseline & historical parts;
 *   2. Upload new parts & metadata as a draft release (never clobbering);
 *   3. Flip to prerelease -> anonymous read-back verification (checking exact
 *      asset set and reused historical parts) -> promote to regular release
 *      (NEVER marked Latest).
 */
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from "../reading/exit.js";
import { ARTWORK_FILES } from "./contract.js";
import {
  diffArtworkIndexes,
  evaluateArtworkGate,
  type ArtworkDiffReport,
} from "./gate.js";
import {
  defaultArtworkPublishDeps,
  deleteReleaseCommand,
  describeArtworkLeftover,
  type ArtworkPublishDeps,
  type PublishedArtworkRelease,
} from "./publishGh.js";
import {
  judgeArtworkPublication,
  selectNewestArtworkRelease,
  type ArtworkPublishVerdict,
} from "./publishJudge.js";
import {
  loadVerifiedBaseline,
  verifyAcceptanceReportBinding,
  verifyBaselineUnchanged,
  verifyBuildReportBinding,
  verifyHistoricalAnonymousDownloads,
  verifyHistoricalParts,
  verifyPrereleaseReadback,
  type VerifiedBaseline,
} from "./publishRemote.js";
import { verifyLocalArtworkDir } from "./verify.js";

export { defaultArtworkPublishDeps, type ArtworkPublishDeps, type PublishedArtworkRelease } from "./publishGh.js";
export {
  judgeArtworkPublication,
  selectNewestArtworkRelease,
  type ArtworkPublishVerdict,
} from "./publishJudge.js";
export { verifyLocalArtworkDir } from "./verify.js";

export interface PublishArtworkOptions {
  dir: string;
  repo: string;
  execute?: boolean;
  revision?: number;
  registerBaseline?: boolean;
  approvedRemovedIds?: ReadonlySet<string>;
  buildReportPath?: string;
  acceptanceReportPath?: string;
  requireAcceptance?: boolean;
  /** Verify reused historical parts via anonymous download & physical ZIP check (always enforced on --execute). */
  verifyHistoricalAnonymous?: boolean;
  deps?: ArtworkPublishDeps;
}

export interface PublishArtworkResult {
  status: "dry_run" | "published" | "up_to_date" | "refused";
  exitCode: number;
  tag: string;
  manifestSha256: string;
  reason?: string;
}

function refused(
  tag: string,
  manifestSha256: string,
  reason: string,
  exitCode = EXIT_ERROR,
): PublishArtworkResult {
  return { status: "refused", exitCode, tag, manifestSha256, reason };
}

/**
 * Publish an artwork package directory through the 3-stage pipeline:
 * draft -> prerelease anonymous read-back -> regular release (never Latest).
 */
export async function publishArtworkRelease(
  options: PublishArtworkOptions,
): Promise<PublishArtworkResult> {
  const deps = options.deps ?? defaultArtworkPublishDeps();
  const local = verifyLocalArtworkDir(options.dir);

  if (!local.manifest.producer.commit) {
    return refused(
      local.tag,
      local.manifestSha256,
      "package records no producer commit (dirty tree); rebuild from a clean commit",
    );
  }

  const releases = await deps.listReleases(options.repo);
  const newestRel = selectNewestArtworkRelease(releases);
  let baseline: VerifiedBaseline | null = null;
  if (newestRel) {
    try {
      baseline = await loadVerifiedBaseline(deps, newestRel);
    } catch (err) {
      return refused(
        local.tag,
        local.manifestSha256,
        `baseline verification failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // S1/S6: Identical version, generation, and buildFingerprint short-circuits ONLY if gate and
  // mandatory execution verification checks pass.
  const regularByTag = new Map(
    releases.filter((r) => !r.isDraft && !r.isPrerelease).map((r) => [r.tag, r]),
  );
  if (
    baseline &&
    local.manifest.publishKind !== "compaction" &&
    local.tag === baseline.tag &&
    local.manifest.generation === baseline.manifest.generation &&
    local.manifest.buildFingerprint === baseline.manifest.buildFingerprint
  ) {
    const noopDiff = diffArtworkIndexes(local.index, baseline);
    const noopCoverage = {
      ...local.coverage,
      diff: {
        ...local.coverage.diff,
        addedIds: noopDiff.addedIds.length,
        removedIds: noopDiff.removedIds.length,
        changedObjectIds: noopDiff.changedObjectIds.length,
        changedBindingIds: noopDiff.changedBindingIds.length,
      },
    };
    const noopGate = evaluateArtworkGate(local.manifest, noopCoverage, {
      baseline,
      approvedRemovedIds: options.approvedRemovedIds,
      removedIds: noopDiff.removedIds,
    });
    if (!noopGate.ok) {
      return refused(
        local.tag,
        local.manifestSha256,
        [...noopGate.hardFailures, ...noopGate.reviewRequired].join("; "),
        noopGate.exitCode,
      );
    }
    if (options.execute || options.verifyHistoricalAnonymous === true) {
      const histCheckNoop = await verifyHistoricalParts(
        deps,
        local.tag,
        local.manifest.parts,
        regularByTag,
        baseline,
      );
      if (histCheckNoop.error !== null) {
        return refused(local.tag, local.manifestSha256, histCheckNoop.error);
      }
      try {
        await verifyHistoricalAnonymousDownloads(deps, histCheckNoop.refs, local.index);
      } catch (err) {
        return refused(
          local.tag,
          local.manifestSha256,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    const rerunTarget = {
      tag: local.tag,
      generation: local.manifest.generation,
      manifestSha256: local.manifestSha256,
      publishKind: local.manifest.publishKind,
      buildFingerprint: local.manifest.buildFingerprint,
      baselineTag: local.coverage.diff.baselineTag,
      baselineManifestSha256: local.coverage.diff.baselineManifestSha256,
    };
    if (options.buildReportPath) {
      const err = verifyBuildReportBinding(options.buildReportPath, rerunTarget);
      if (err) return refused(local.tag, local.manifestSha256, err);
    } else if (options.execute) {
      return refused(
        local.tag,
        local.manifestSha256,
        "--build-report is required when publishing with --execute",
      );
    }
    if (options.acceptanceReportPath) {
      const err = verifyAcceptanceReportBinding(options.acceptanceReportPath, rerunTarget);
      if (err) return refused(local.tag, local.manifestSha256, err);
    } else if (options.execute || options.requireAcceptance) {
      return refused(
        local.tag,
        local.manifestSha256,
        "--acceptance is required when publishing with --execute",
      );
    }
    return {
      status: "up_to_date",
      exitCode: EXIT_OK,
      tag: local.tag,
      manifestSha256: local.manifestSha256,
      reason: `up-to-date: generation ${local.manifest.generation} already published as ${baseline.tag}`,
    };
  }

  // Refuse existing release or orphan Git tag (never clobber).
  if (releases.some((r) => r.tag === local.tag) || (await deps.fetchRelease(options.repo, local.tag))) {
    return refused(local.tag, local.manifestSha256, `release ${local.tag} already exists (clobbering forbidden)`);
  }
  if (await deps.tagExists(options.repo, local.tag)) {
    return refused(local.tag, local.manifestSha256, `git tag ${local.tag} already exists (clobbering forbidden)`);
  }

  // B5: Authenticate every reused historical part against its published release & manifest.
  const histCheck = await verifyHistoricalParts(
    deps,
    local.tag,
    local.manifest.parts,
    regularByTag,
    baseline,
  );
  if (histCheck.error !== null) {
    return refused(local.tag, local.manifestSha256, histCheck.error);
  }

  // B1: Independently recompute diff against published baseline and verify candidate coverage.diff.
  let recomputedDiff: ArtworkDiffReport | null = null;
  if (baseline) {
    recomputedDiff = diffArtworkIndexes(local.index, {
      tag: baseline.tag,
      manifestSha256: baseline.manifestSha256,
      index: baseline.index,
    });
    const covDiff = local.coverage.diff;
    if (
      covDiff.baselineTag !== baseline.tag ||
      covDiff.baselineManifestSha256 !== baseline.manifestSha256
    ) {
      return refused(
        local.tag,
        local.manifestSha256,
        `candidate coverage.diff baseline (${covDiff.baselineTag ?? "none"} / ${covDiff.baselineManifestSha256 ?? "none"}) ` +
          `does not match published baseline ${baseline.tag} (${baseline.manifestSha256}); ` +
          `rebuild with --baseline-dir (recomputed removedIds=${recomputedDiff.removedIds.length})`,
        EXIT_DRIFT,
      );
    }
    if (
      covDiff.addedIds !== recomputedDiff.addedIds.length ||
      covDiff.removedIds !== recomputedDiff.removedIds.length ||
      covDiff.changedObjectIds !== recomputedDiff.changedObjectIds.length ||
      covDiff.changedBindingIds !== recomputedDiff.changedBindingIds.length
    ) {
      return refused(
        local.tag,
        local.manifestSha256,
        `candidate coverage.diff counts do not match independently recomputed diff against ${baseline.tag}`,
        EXIT_DRIFT,
      );
    }
  } else if (
    local.coverage.diff.baselineTag !== null ||
    local.coverage.diff.baselineManifestSha256 !== null
  ) {
    return refused(
      local.tag,
      local.manifestSha256,
      `candidate coverage.diff references baseline ${local.coverage.diff.baselineTag ?? "unknown"} but no baseline release is published`,
      EXIT_DRIFT,
    );
  }

  const gate = evaluateArtworkGate(local.manifest, local.coverage, {
    baseline,
    approvedRemovedIds: options.approvedRemovedIds,
    removedIds: recomputedDiff?.removedIds,
  });
  if (!gate.ok) {
    return refused(
      local.tag,
      local.manifestSha256,
      [...gate.hardFailures, ...gate.reviewRequired].join("; "),
      gate.exitCode,
    );
  }

  const verdict = judgeArtworkPublication(local.manifest, baseline, {
    explicitRevision: options.revision,
    registerBaseline: options.registerBaseline,
  });
  if (!verdict.ok && !verdict.shortCircuit) {
    return refused(local.tag, local.manifestSha256, verdict.reason);
  }

  // B1 / §7.3: Mandatory 4-way digest binding on build report and acceptance report.
  const bindingTarget = {
    tag: local.tag,
    generation: local.manifest.generation,
    manifestSha256: local.manifestSha256,
    publishKind: local.manifest.publishKind,
    buildFingerprint: local.manifest.buildFingerprint,
    baselineTag: baseline?.tag ?? null,
    baselineManifestSha256: baseline?.manifestSha256 ?? null,
  };
  if (options.buildReportPath) {
    const err = verifyBuildReportBinding(options.buildReportPath, bindingTarget);
    if (err) return refused(local.tag, local.manifestSha256, err);
  } else if (options.execute) {
    return refused(
      local.tag,
      local.manifestSha256,
      "--build-report is required when publishing with --execute",
    );
  }

  if (options.acceptanceReportPath) {
    const err = verifyAcceptanceReportBinding(options.acceptanceReportPath, bindingTarget);
    if (err) return refused(local.tag, local.manifestSha256, err);
  } else if (options.execute || options.requireAcceptance) {
    return refused(
      local.tag,
      local.manifestSha256,
      "--acceptance is required when publishing with --execute",
    );
  }

  // B4/B5: Unconditionally verify reused historical ZIPs & physical member offsets on execute.
  if (options.execute || options.verifyHistoricalAnonymous === true) {
    try {
      await verifyHistoricalAnonymousDownloads(deps, histCheck.refs, local.index);
    } catch (err) {
      return refused(
        local.tag,
        local.manifestSha256,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (!verdict.ok && verdict.shortCircuit) {
    return {
      status: "up_to_date",
      exitCode: EXIT_OK,
      tag: local.tag,
      manifestSha256: local.manifestSha256,
      reason: verdict.reason,
    };
  }

  if (!options.execute) {
    return { status: "dry_run", exitCode: EXIT_OK, tag: local.tag, manifestSha256: local.manifestSha256 };
  }

  const notes = [
    `Artwork release \`${local.tag}\` (\`efdp-artwork/v1\`, \`${local.manifest.publishKind}\`).`,
    "",
    `- Resource version: \`${local.manifest.versions.res}\` (r${local.manifest.revision})`,
    `- Generation: \`${local.manifest.generation}\``,
    `- Build fingerprint: \`${local.manifest.buildFingerprint}\``,
    `- Manifest SHA-256: \`${local.manifestSha256}\``,
    `- Artworks: ${local.coverage.totals.artworks} (new parts: ${local.coverage.totals.newParts}, reused parts: ${local.coverage.totals.reusedParts})`,
  ].join("\n");

  const expectedAssets = new Set([
    ARTWORK_FILES.manifest,
    ARTWORK_FILES.indexGzip,
    ARTWORK_FILES.coverage,
    ...local.manifest.parts.filter((p) => p.releaseTag === local.tag).map((p) => p.asset),
  ]);

  let createdDraft = false;
  let createdDraftId: number | string | undefined;
  let becamePublic = false;
  try {
    createdDraftId = await deps.createDraft(
      options.repo,
      local.tag,
      local.manifest.producer.commit,
      notes,
      local.uploadFiles,
    );
    createdDraft = true;
    await deps.setPrerelease(options.repo, local.tag, createdDraftId);
    becamePublic = true;

    const pre = await deps.fetchRelease(options.repo, local.tag);
    if (
      !pre ||
      pre.isDraft ||
      !pre.isPrerelease ||
      pre.databaseId === undefined ||
      String(pre.databaseId) !== String(createdDraftId)
    ) {
      throw new Error(`release ${local.tag} did not transition to owned prerelease ${String(createdDraftId)}`);
    }
    await verifyPrereleaseReadback(deps, pre, expectedAssets, local.manifestSha256);

    // B4/B5: Revalidate reused historical release status and anonymous assets during prerelease read-back.
    if (histCheck.refs.length > 0) {
      const prereleaseList = await deps.listReleases(options.repo);
      const prereleaseRegularByTag = new Map(
        prereleaseList.filter((r) => !r.isDraft && !r.isPrerelease).map((r) => [r.tag, r]),
      );
      const prereleaseHist = await verifyHistoricalParts(
        deps,
        local.tag,
        local.manifest.parts,
        prereleaseRegularByTag,
        baseline,
      );
      if (prereleaseHist.error !== null) {
        throw new Error(`prerelease historical part recheck failed: ${prereleaseHist.error}`);
      }
      await verifyHistoricalAnonymousDownloads(deps, prereleaseHist.refs, local.index);
    }

    // S3: Re-check newest regular release right before promoting to catch concurrent baseline drift.
    const driftErr = await verifyBaselineUnchanged(
      deps,
      options.repo,
      baseline,
      selectNewestArtworkRelease,
    );
    if (driftErr) {
      return refused(
        local.tag,
        local.manifestSha256,
        `${driftErr} (prerelease ${local.tag} left unpromoted)`,
        EXIT_DRIFT,
      );
    }

    await deps.promoteRegular(options.repo, local.tag, createdDraftId);
    const finalRel = await deps.fetchRelease(options.repo, local.tag);
    if (
      !finalRel ||
      finalRel.isDraft ||
      finalRel.isPrerelease ||
      finalRel.isLatest ||
      finalRel.databaseId === undefined ||
      String(finalRel.databaseId) !== String(createdDraftId)
    ) {
      throw new Error(
        `final confirmation failed for ${local.tag} (must be owned regular release ${String(createdDraftId)} and never Latest)`,
      );
    }
    if (
      finalRel.assets.length !== expectedAssets.size ||
      finalRel.assets.some((a) => !expectedAssets.has(a.name))
    ) {
      throw new Error(`final confirmation failed for ${local.tag}: asset set mismatch`);
    }
    return { status: "published", exitCode: EXIT_OK, tag: local.tag, manifestSha256: local.manifestSha256 };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (!becamePublic) {
      let fresh: PublishedArtworkRelease | null | undefined;
      try {
        fresh = await deps.fetchRelease(options.repo, local.tag);
      } catch {
        fresh = undefined;
      }
      if (
        createdDraft &&
        createdDraftId !== undefined &&
        fresh !== null &&
        fresh !== undefined &&
        fresh.isDraft &&
        !fresh.isPrerelease &&
        fresh.databaseId !== undefined &&
        String(fresh.databaseId) === String(createdDraftId)
      ) {
        try {
          await deps.deleteDraft(options.repo, local.tag, createdDraftId);
        } catch (cleanupErr) {
          const cleanupReason = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          throw new Error(
            `publication failed (${reason}); draft cleanup failed (${cleanupReason}); ` +
              `remove manually with "${deleteReleaseCommand(options.repo, local.tag)}"`,
          );
        }
        throw err;
      }
      if (createdDraft || (fresh !== null && fresh !== undefined)) {
        throw new Error(
          `publication failed (${reason}); nothing was removed: ${describeArtworkLeftover(
            options.repo,
            local.tag,
            createdDraft,
            fresh,
          )}`,
        );
      }
    }
    throw err;
  }
}
