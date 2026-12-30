/**
 * Publication eligibility judgment and regular release ranking for
 * `efdp-artwork/v1` (`judgeArtworkPublication` and `selectNewestArtworkRelease`).
 */
import {
  artworkTag,
  canonicalJson,
  compareArtworkResVersion,
  parseArtworkTag,
  rankArtworkResVersion,
  type ArtworkManifest,
} from "./contract.js";
import { compactionMetadataMismatches } from "./gate.js";
import type { PublishedArtworkRelease } from "./publishGh.js";

export type ArtworkPublishVerdict =
  | { ok: true; tag: string; kind: "first" | "new_version" | "content_revision" | "compaction" }
  | { ok: false; reason: string; shortCircuit?: boolean };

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
  if (rankArtworkResVersion(manifest.versions.res) === null) {
    return {
      ok: false,
      reason: `candidate resource version "${manifest.versions.res}" is unrankable and cannot be published`,
    };
  }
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
    manifest.generation === newest.manifest.generation &&
    canonicalJson(manifest.inputs.indexes) === canonicalJson(newest.manifest.inputs.indexes)
  ) {
    return {
      ok: false,
      shortCircuit: true,
      reason: `no-op: identical buildFingerprint, generation, and VFS indexes already published as ${newest.tag}`,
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
  for (const rel of regular) {
    if (rankArtworkResVersion(rel.res) === null) {
      throw new Error(`artwork release ${rel.tag} has unrankable resource version "${rel.res}"`);
    }
  }
  regular.sort((a, b) => {
    const cmp = compareArtworkResVersion(a.res, b.res);
    if (cmp === null) {
      throw new Error(
        `cannot order artwork releases ${a.tag} and ${b.tag}: incomparable resource versions "${a.res}" vs "${b.res}"`,
      );
    }
    if (cmp !== 0) return cmp;
    return a.revision - b.revision;
  });
  return regular[regular.length - 1] ?? null;
}
