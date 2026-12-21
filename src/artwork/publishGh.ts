/**
 * GitHub CLI transport and safe draft-cleanup helpers for `publishArtworkRelease`.
 */
import { runGh } from "../github.js";
import { downloadAnonymous } from "../reading/download.js";
import { parseArtworkTag, type ArtworkIndex, type ArtworkManifest } from "./contract.js";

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
  index?: ArtworkIndex;
}

export interface ArtworkPublishDeps {
  listReleases: (repo: string) => Promise<PublishedArtworkRelease[]>;
  downloadUrl: (url: string, maxBytes: number, destPath: string) => Promise<void>;
  createDraft: (
    repo: string,
    tag: string,
    commit: string,
    notes: string,
    files: string[],
  ) => Promise<void>;
  setPrerelease: (repo: string, tag: string) => Promise<void>;
  promoteRegular: (repo: string, tag: string) => Promise<void>;
  deleteDraft: (repo: string, tag: string) => Promise<void>;
  fetchRelease: (repo: string, tag: string) => Promise<PublishedArtworkRelease | null>;
  tagExists: (repo: string, tag: string) => Promise<boolean>;
}

export interface GhCommandRunner {
  run: (args: string[]) => Promise<string>;
}

/** Whether a `gh` failure explicitly reports a missing release/tag (HTTP 404). */
export function isGhNotFound(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  if (/command not found|executable file not found|ENOENT/i.test(msg)) return false;
  return /not found|HTTP 404/i.test(msg);
}

/** Exact CLI command to manually remove a leftover draft/prerelease and tag. */
export function deleteReleaseCommand(repo: string, tag: string): string {
  return `gh release delete ${tag} --repo ${repo} --yes --cleanup-tag`;
}

/** Human-readable recovery guidance based on a fresh release probe after failure. */
export function describeArtworkLeftover(
  repo: string,
  tag: string,
  createdDraft: boolean,
  fresh: PublishedArtworkRelease | null | undefined,
): string {
  const remove = deleteReleaseCommand(repo, tag);
  if (fresh === undefined) {
    return createdDraft
      ? `state of ${tag} could not be probed after failure; inspect it and remove manually if still a draft with "${remove}"`
      : `state of ${tag} could not be probed; check whether a release exists and remove manually with "${remove}"`;
  }
  if (fresh === null) {
    return `no release or draft ${tag} is visible; nothing left behind`;
  }
  const kind = fresh.isDraft ? "draft release" : fresh.isPrerelease ? "prerelease" : "regular release";
  if (createdDraft && fresh.isPrerelease) {
    return `prerelease ${tag} is already exposed and was not deleted; inspect it and remove manually with "${remove}" before retrying`;
  }
  if (!createdDraft && fresh.isDraft) {
    return `draft ${tag} exists but ownership was not confirmed; remove manually with "${remove}"`;
  }
  return `${kind} ${tag} stays untouched; only a draft confirmed to belong to this run is auto-deleted`;
}

interface RawReleaseItem {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets?: Array<{ name: string; browser_download_url: string; size?: number }>;
}

/** Default `ArtworkPublishDeps` backed by `gh` CLI and anonymous HTTPS downloads. */
export function defaultArtworkPublishDeps(
  gh: GhCommandRunner = { run: runGh },
  download: (url: string, destPath: string, maxBytes: number) => Promise<number> = downloadAnonymous,
): ArtworkPublishDeps {
  return {
    async listReleases(repo) {
      const out = await gh.run([
        "api",
        "--paginate",
        "--slurp",
        `repos/${repo}/releases?per_page=100`,
      ]);
      const raw = JSON.parse(out) as RawReleaseItem[][] | RawReleaseItem[];
      const pages = Array.isArray(raw)
        ? raw.flatMap((page) => (Array.isArray(page) ? page : [page]))
        : [];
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
      await download(url, destPath, maxBytes);
    },
    async createDraft(repo, tag, commit, notes, files) {
      await gh.run([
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
      await gh.run(["release", "edit", tag, "--repo", repo, "--draft=false", "--prerelease"]);
    },
    async promoteRegular(repo, tag) {
      await gh.run([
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
      await gh.run(["release", "delete", tag, "--repo", repo, "--yes", "--cleanup-tag"]);
    },
    async tagExists(repo, tag) {
      try {
        await gh.run(["api", `repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`]);
        return true;
      } catch (err) {
        if (isGhNotFound(err)) return false;
        throw err;
      }
    },
    async fetchRelease(repo, tag) {
      let out: string;
      try {
        out = await gh.run([
          "release",
          "view",
          tag,
          "--repo",
          repo,
          "--json",
          "tagName,isDraft,isPrerelease,assets",
        ]);
      } catch (err) {
        if (isGhNotFound(err)) return null;
        throw err;
      }
      const j = JSON.parse(out) as {
        tagName: string;
        isDraft: boolean;
        isPrerelease: boolean;
        assets?: Array<{ name: string; url: string; size?: number }>;
      };
      const parsed = parseArtworkTag(j.tagName);
      if (!parsed) return null;

      let isLatest = false;
      if (!j.isDraft && !j.isPrerelease) {
        try {
          const latestTag = (
            await gh.run(["api", `repos/${repo}/releases/latest`, "--jq", ".tag_name"])
          ).trim();
          isLatest = latestTag === j.tagName;
        } catch (err) {
          if (!isGhNotFound(err)) throw err;
          isLatest = false;
        }
      }

      return {
        tag: j.tagName,
        res: parsed.res,
        revision: parsed.revision,
        isDraft: Boolean(j.isDraft),
        isPrerelease: Boolean(j.isPrerelease),
        isLatest,
        assets: j.assets ?? [],
      };
    },
  };
}
