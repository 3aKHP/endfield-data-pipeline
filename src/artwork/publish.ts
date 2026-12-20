/**
 * Three-stage artwork release publisher (`efdp-artwork/v1` §1.2, §2, §7.5):
 *   1. Verify candidate package + judge against published baseline;
 *   2. Upload new parts & metadata as a draft release (never clobbering);
 *   3. Flip to prerelease -> anonymous read-back verification (also confirming
 *      every reused historical part lives on a regular published release) ->
 *      promote to regular release (NEVER marked Latest).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGh } from "../github.js";
import { downloadAnonymous } from "../reading/download.js";
import {
  ARTWORK_COVERAGE_MAX_BYTES,
  ARTWORK_FILES,
  ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_MANIFEST_MAX_BYTES,
  ARTWORK_PART_MAX_BYTES,
  artworkTag,
  compareArtworkResVersion,
  parseArtworkManifest,
  parseArtworkTag,
  sha256Hex,
  type ArtworkManifest,
} from "./contract.js";
import { evaluateArtworkGate } from "./gate.js";
import { verifyLocalArtworkDir } from "./verify.js";

export interface PublishedArtworkRelease {
  tag: string;
  res: string;
  revision: number;
  isDraft: boolean;
  isPrerelease: boolean;
  isLatest?: boolean;
  assets: Array<{ name: string; url: string; size?: number }>;
  manifest?: ArtworkManifest;
  manifestSha256?: string;
}

export type ArtworkPublishVerdict =
  | { ok: true; tag: string; kind: "first" | "new_version" | "content_revision" | "compaction" }
  | { ok: false; reason: string; shortCircuit?: boolean };

export interface ArtworkPublishDeps {
  listReleases: (repo: string) => Promise<PublishedArtworkRelease[]>;
  downloadUrl: (url: string, maxBytes: number, destPath: string) => Promise<void>;
  createDraft: (repo: string, tag: string, commit: string, notes: string, files: string[]) => Promise<void>;
  setPrerelease: (repo: string, tag: string) => Promise<void>;
  promoteRegular: (repo: string, tag: string) => Promise<void>;
  deleteDraft: (repo: string, tag: string) => Promise<void>;
  fetchRelease: (repo: string, tag: string) => Promise<PublishedArtworkRelease | null>;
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
    if (manifest.generation !== newest.manifest.generation) {
      return {
        ok: false,
        reason: `compaction generation ${manifest.generation} must match baseline ${newest.manifest.generation}`,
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

export { verifyLocalArtworkDir } from "./verify.js";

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

export function defaultArtworkPublishDeps(): ArtworkPublishDeps {
  return {
    async listReleases(repo) {
      const out = await runGh([
        "api",
        "--paginate",
        `repos/${repo}/releases?per_page=100`,
      ]);
      const pages = JSON.parse(out) as Array<{
        tag_name: string;
        draft: boolean;
        prerelease: boolean;
        assets: Array<{ name: string; browser_download_url: string; size?: number }>;
      }>;
      const results: PublishedArtworkRelease[] = [];
      for (const r of pages) {
        const parsed = parseArtworkTag(r.tag_name);
        if (!parsed) continue;
        results.push({
          tag: r.tag_name,
          res: parsed.res,
          revision: parsed.revision,
          isDraft: Boolean(r.draft),
          isPrerelease: Boolean(r.prerelease),
          assets: (r.assets ?? []).map((a) => ({
            name: a.name,
            url: a.browser_download_url,
            size: a.size,
          })),
        });
      }
      return results;
    },
    async downloadUrl(url, maxBytes, destPath) {
      await downloadAnonymous(url, destPath, maxBytes);
    },
    async createDraft(repo, tag, commit, notes, files) {
      await runGh([
        "release",
        "create",
        tag,
        "--repo",
        repo,
        "--target",
        commit,
        "--title",
        tag,
        "--notes",
        notes,
        "--draft",
        ...files,
      ]);
    },
    async setPrerelease(repo, tag) {
      await runGh(["release", "edit", tag, "--repo", repo, "--draft=false", "--prerelease"]);
    },
    async promoteRegular(repo, tag) {
      await runGh([
        "release",
        "edit",
        tag,
        "--repo",
        repo,
        "--draft=false",
        "--prerelease=false",
        "--latest=false",
      ]);
    },
    async deleteDraft(repo, tag) {
      await runGh(["release", "delete", tag, "--repo", repo, "--yes", "--cleanup-tag"]);
    },
    async fetchRelease(repo, tag) {
      try {
        const out = await runGh([
          "release",
          "view",
          tag,
          "--repo",
          repo,
          "--json",
          "tagName,isDraft,isPrerelease,isLatest,assets",
        ]);
        const j = JSON.parse(out) as {
          tagName: string;
          isDraft: boolean;
          isPrerelease: boolean;
          isLatest?: boolean;
          assets: Array<{ name: string; url: string; size?: number }>;
        };
        const parsed = parseArtworkTag(j.tagName);
        if (!parsed) return null;
        return {
          tag: j.tagName,
          res: parsed.res,
          revision: parsed.revision,
          isDraft: Boolean(j.isDraft),
          isPrerelease: Boolean(j.isPrerelease),
          isLatest: Boolean(j.isLatest),
          assets: j.assets ?? [],
        };
      } catch {
        return null;
      }
    },
  };
}

export interface PublishArtworkOptions {
  dir: string;
  repo: string;
  execute?: boolean;
  revision?: number;
  registerBaseline?: boolean;
  approvedRemovedIds?: ReadonlySet<string>;
  deps?: ArtworkPublishDeps;
}

export interface PublishArtworkResult {
  status: "dry_run" | "published" | "short_circuit" | "refused";
  tag: string;
  manifestSha256: string;
  reason?: string;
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

  const releases = await deps.listReleases(options.repo);
  const existingSameTag = releases.find((r) => r.tag === local.tag);
  if (existingSameTag) {
    return {
      status: "refused",
      tag: local.tag,
      manifestSha256: local.manifestSha256,
      reason: `release ${local.tag} already exists (clobbering forbidden)`,
    };
  }

  // Verify every historical reused part belongs to a regular published release (never draft/prerelease)
  const regularByTag = new Map(
    releases.filter((r) => !r.isDraft && !r.isPrerelease).map((r) => [r.tag, r]),
  );
  for (const part of local.manifest.parts) {
    if (part.releaseTag === local.tag) continue;
    const hist = regularByTag.get(part.releaseTag);
    if (!hist) {
      return {
        status: "refused",
        tag: local.tag,
        manifestSha256: local.manifestSha256,
        reason: `reused historical part ${part.asset} references non-regular/missing release ${part.releaseTag}`,
      };
    }
    if (!hist.assets.some((a) => a.name === part.asset)) {
      return {
        status: "refused",
        tag: local.tag,
        manifestSha256: local.manifestSha256,
        reason: `reused historical part ${part.asset} not found on release ${part.releaseTag}`,
      };
    }
  }

  // Load newest baseline manifest if present
  const newestRel = selectNewestArtworkRelease(releases);
  let baseline: { tag: string; res: string; revision: number; manifest: ArtworkManifest; manifestSha256: string } | null = null;
  if (newestRel) {
    if (newestRel.manifest && newestRel.manifestSha256) {
      baseline = {
        tag: newestRel.tag,
        res: newestRel.res,
        revision: newestRel.revision,
        manifest: newestRel.manifest,
        manifestSha256: newestRel.manifestSha256,
      };
    } else {
      const mAsset = newestRel.assets.find((a) => a.name === ARTWORK_FILES.manifest);
      if (!mAsset) {
        return {
          status: "refused",
          tag: local.tag,
          manifestSha256: local.manifestSha256,
          reason: `baseline release ${newestRel.tag} is missing ${ARTWORK_FILES.manifest}`,
        };
      }
      const scratch = mkdtempSync(join(tmpdir(), "efdp-art-base-"));
      try {
        const dst = join(scratch, ARTWORK_FILES.manifest);
        await deps.downloadUrl(mAsset.url, ARTWORK_MANIFEST_MAX_BYTES, dst);
        const raw = readFileSync(dst);
        baseline = {
          tag: newestRel.tag,
          res: newestRel.res,
          revision: newestRel.revision,
          manifest: parseArtworkManifest(JSON.parse(raw.toString("utf8"))),
          manifestSha256: sha256Hex(raw),
        };
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  }

  const gate = evaluateArtworkGate(local.manifest, local.coverage, {
    baseline,
    approvedRemovedIds: options.approvedRemovedIds,
  });
  if (!gate.ok) {
    return {
      status: "refused",
      tag: local.tag,
      manifestSha256: local.manifestSha256,
      reason: [...gate.hardFailures, ...gate.reviewRequired].join("; "),
    };
  }

  const verdict = judgeArtworkPublication(local.manifest, baseline, {
    explicitRevision: options.revision,
    registerBaseline: options.registerBaseline,
  });
  if (!verdict.ok) {
    return {
      status: verdict.shortCircuit ? "short_circuit" : "refused",
      tag: local.tag,
      manifestSha256: local.manifestSha256,
      reason: verdict.reason,
    };
  }

  if (!options.execute) {
    return { status: "dry_run", tag: local.tag, manifestSha256: local.manifestSha256 };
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

  let createdDraft = false;
  let becamePublic = false;
  try {
    await deps.createDraft(
      options.repo,
      local.tag,
      local.manifest.producer.commit!,
      notes,
      local.uploadFiles,
    );
    createdDraft = true;
    await deps.setPrerelease(options.repo, local.tag);
    becamePublic = true;

    // Anonymous read-back verification in prerelease state
    const pre = await deps.fetchRelease(options.repo, local.tag);
    if (!pre || pre.isDraft || !pre.isPrerelease) {
      throw new Error(`release ${local.tag} did not transition to prerelease`);
    }
    const readbackDir = mkdtempSync(join(tmpdir(), "efdp-art-verify-"));
    try {
      const expectedAssets = new Set([
        ARTWORK_FILES.manifest,
        ARTWORK_FILES.indexGzip,
        ARTWORK_FILES.coverage,
        ...local.manifest.parts
          .filter((p) => p.releaseTag === local.tag)
          .map((p) => p.asset),
      ]);
      for (const name of expectedAssets) {
        const asset = pre.assets.find((a) => a.name === name);
        if (!asset) throw new Error(`prerelease ${local.tag} missing asset ${name}`);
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
      if (verified.manifestSha256 !== local.manifestSha256) {
        throw new Error("anonymous read-back manifest SHA-256 mismatch");
      }
    } finally {
      rmSync(readbackDir, { recursive: true, force: true });
    }

    await deps.promoteRegular(options.repo, local.tag);
    const finalRel = await deps.fetchRelease(options.repo, local.tag);
    if (!finalRel || finalRel.isDraft || finalRel.isPrerelease || finalRel.isLatest) {
      throw new Error(`final confirmation failed for ${local.tag} (must be regular and never Latest)`);
    }
    return { status: "published", tag: local.tag, manifestSha256: local.manifestSha256 };
  } catch (err) {
    if (createdDraft && !becamePublic) {
      await deps.deleteDraft(options.repo, local.tag).catch(() => undefined);
    }
    throw err;
  }
}
