/**
 * Three-stage artwork release publisher (`efdp-artwork/v1` §1.2, §2, §7.5):
 *   1. Verify candidate package + independently verify baseline & historical parts;
 *   2. Upload new parts & metadata as a draft release (never clobbering);
 *   3. Flip to prerelease -> anonymous read-back verification (checking exact
 *      asset set and reused historical parts) -> promote to regular release
 *      (NEVER marked Latest).
 */
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from "../reading/exit.js";
import {
  ARTWORK_FILES,
  artworkTag,
  compareArtworkResVersion,
  parseArtworkTag,
  type ArtworkManifest,
} from "./contract.js";
import {
  compactionMetadataMismatches,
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
  loadVerifiedBaseline,
  verifyAcceptanceReportBinding,
  verifyBuildReportBinding,
  verifyHistoricalAnonymousDownloads,
  verifyHistoricalParts,
  verifyPrereleaseReadback,
  type VerifiedBaseline,
} from "./publishRemote.js";
import { verifyLocalArtworkDir } from "./verify.js";

export { defaultArtworkPublishDeps, type ArtworkPublishDeps, type PublishedArtworkRelease } from "./publishGh.js";
export { verifyLocalArtworkDir } from "./verify.js";

export type ArtworkPublishVerdict =
  | { ok: true; tag: string; kind: "first" | "new_version" | "content_revision" | "compaction" }
  | { ok: false; reason: string; shortCircuit?: boolean };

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
  /** Verify reused historical parts via anonymous download on prerelease read-back (default true). */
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

/** Decide whether a candidate artwork manifest may be published against `newest` baseline. */
export function judgeArtworkPublication(
  manifest: ArtworkManifest,
  newest: { tag: string; res: string; revision: number; manifest: ArtworkManifest } | null,
  options: {
    explicitRevision?: number;
    registerBaseline?: boolean;
  } = {},
): ArtworkPublishVerdict {
  if (!manifest.producer.commit) {
    return {
      ok: false,
      reason: "package records no producer commit (dirty tree); rebuild from a clean commit",
    };
  }
  const tag = artworkTag(manifest.versions.res, manifest.revision);
  if (!newest) {
    if (!options.registerBaseline) {
      return {
        ok: false,
        reason: "no artwork release exists yet; pass --register-baseline for the initial r1 release",
      };
    }
    if (manifest.revision !== 1 || manifest.publishKind !== "new_version") {
      return {
        ok: false,
        reason: "initial baseline release must have publishKind='new_version' and revision=1",
      };
    }
    return { ok: true, tag, kind: "first" };
  }

  if (options.registerBaseline) {
    return {
      ok: false,
      reason: `cannot pass --register-baseline once ${newest.tag} is already published`,
    };
  }

  const order = compareArtworkResVersion(manifest.versions.res, newest.res);
  if (order === null) {
    return {
      ok: false,
      reason: `cannot order versions ${newest.res} and ${manifest.versions.res}`,
    };
  }
  if (order < 0) {
    return {
      ok: false,
      reason: `candidate version ${manifest.versions.res} is older than published ${newest.res}`,
    };
  }
  if (order > 0) {
    if (manifest.publishKind !== "new_version" || manifest.revision !== 1) {
      return {
        ok: false,
        reason: "a newer resource version must use publishKind='new_version' and revision=1",
      };
    }
    return { ok: true, tag, kind: "new_version" };
  }

  // Same resource version
  if (manifest.publishKind === "compaction") {
    const mismatches = compactionMetadataMismatches(manifest, newest.manifest);
    if (mismatches.length > 0) {
      return {
        ok: false,
        reason: `compaction metadata mismatch: ${mismatches.join("; ")}`,
      };
    }
    if (options.explicitRevision !== manifest.revision || manifest.revision <= newest.revision) {
      return {
        ok: false,
        reason: `compaction requires explicit --revision > ${newest.revision} matching manifest r${manifest.revision}`,
      };
    }
    return { ok: true, tag, kind: "compaction" };
  }

  if (
    manifest.buildFingerprint === newest.manifest.buildFingerprint &&
    manifest.generation === newest.manifest.generation
  ) {
    return {
      ok: false,
      shortCircuit: true,
      reason: `no-op: identical buildFingerprint and generation already published as ${newest.tag}`,
    };
  }

  if (manifest.publishKind !== "content_revision") {
    return {
      ok: false,
      reason: `same-version change requires publishKind='content_revision' (got ${manifest.publishKind})`,
    };
  }
  if (options.explicitRevision !== manifest.revision || manifest.revision <= newest.revision) {
    return {
      ok: false,
      reason: `content_revision requires explicit --revision > ${newest.revision} matching manifest r${manifest.revision}`,
    };
  }
  return { ok: true, tag, kind: "content_revision" };
}

/** Pick the newest regular (non-draft, non-prerelease) `artwork-*` release. */
export function selectNewestArtworkRelease(
  releases: ReadonlyArray<PublishedArtworkRelease>,
): PublishedArtworkRelease | null {
  const regular = releases.filter((r) => !r.isDraft && !r.isPrerelease && parseArtworkTag(r.tag));
  if (regular.length === 0) return null;
  regular.sort((a, b) => {
    const cmp = compareArtworkResVersion(a.res, b.res) ?? 0;
    if (cmp !== 0) return cmp;
    return a.revision - b.revision;
  });
  return regular[regular.length - 1] ?? null;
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

  // S6: Identical version & zero content change short-circuits BEFORE refusing existing tag.
  if (
    baseline &&
    local.manifest.publishKind !== "compaction" &&
    local.manifest.generation === baseline.manifest.generation &&
    local.tag === baseline.tag
  ) {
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
  const regularByTag = new Map(
    releases.filter((r) => !r.isDraft && !r.isPrerelease).map((r) => [r.tag, r]),
  );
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
  if (!verdict.ok) {
    if (verdict.shortCircuit) {
      return {
        status: "up_to_date",
        exitCode: EXIT_OK,
        tag: local.tag,
        manifestSha256: local.manifestSha256,
        reason: verdict.reason,
      };
    }
    return refused(local.tag, local.manifestSha256, verdict.reason);
  }

  // B1 / §7.3: 4-way digest binding on build report and optional acceptance report.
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
  } else if (options.execute && options.requireAcceptance) {
    return refused(
      local.tag,
      local.manifestSha256,
      "--acceptance is required when requireAcceptance is enabled",
    );
  }

  if (!options.execute) {
    if (options.verifyHistoricalAnonymous === true) {
      await verifyHistoricalAnonymousDownloads(deps, histCheck.refs);
    }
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
  let becamePublic = false;
  try {
    await deps.createDraft(
      options.repo,
      local.tag,
      local.manifest.producer.commit,
      notes,
      local.uploadFiles,
    );
    createdDraft = true;
    await deps.setPrerelease(options.repo, local.tag);
    becamePublic = true;

    const pre = await deps.fetchRelease(options.repo, local.tag);
    if (!pre || pre.isDraft || !pre.isPrerelease) {
      throw new Error(`release ${local.tag} did not transition to prerelease`);
    }
    await verifyPrereleaseReadback(deps, pre, expectedAssets, local.manifestSha256);

    if (options.verifyHistoricalAnonymous !== false) {
      await verifyHistoricalAnonymousDownloads(deps, histCheck.refs);
    }

    await deps.promoteRegular(options.repo, local.tag);
    const finalRel = await deps.fetchRelease(options.repo, local.tag);
    if (!finalRel || finalRel.isDraft || finalRel.isPrerelease || finalRel.isLatest) {
      throw new Error(`final confirmation failed for ${local.tag} (must be regular and never Latest)`);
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
      if (createdDraft && fresh !== null && fresh !== undefined && fresh.isDraft && !fresh.isPrerelease) {
        try {
          await deps.deleteDraft(options.repo, local.tag);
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
