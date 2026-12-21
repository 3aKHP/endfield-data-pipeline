/**
 * GitHub CLI transport and safe draft-cleanup helpers for `publishArtworkRelease`.
 */
import { basename } from "node:path";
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
  databaseId?: number | string;
  url?: string;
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
  ) => Promise<number | string>;
  setPrerelease: (repo: string, tag: string, databaseId: number | string) => Promise<void>;
  promoteRegular: (repo: string, tag: string, databaseId: number | string) => Promise<void>;
  deleteDraft: (repo: string, tag: string, databaseId: number | string) => Promise<void>;
  fetchRelease: (repo: string, tag: string) => Promise<PublishedArtworkRelease | null>;
  tagExists: (repo: string, tag: string) => Promise<boolean>;
}

export interface GhCommandRunner {
  run: (args: string[]) => Promise<string>;
}

const GH_NOT_FOUND_PATTERNS = [
  /\bHTTP 404\b/i,
  /\brelease not found\b/i,
  /\bNot Found \(HTTP 404\)/i,
  /"status"\s*:\s*"404"/,
  /Reference does not exist/i,
] as const;

/** Whether a `gh` failure explicitly reports a missing GitHub release or Git tag (HTTP 404). */
export function isGhNotFound(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  if (/command not found|executable file not found|ENOENT/i.test(msg)) return false;
  return GH_NOT_FOUND_PATTERNS.some((re) => re.test(msg));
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
  const refSuffix =
    fresh.databaseId !== undefined || fresh.url
      ? ` (${[
          fresh.databaseId !== undefined ? `id=${String(fresh.databaseId)}` : null,
          fresh.url ?? null,
        ]
          .filter(Boolean)
          .join(", ")})`
      : "";
  const kind = fresh.isDraft ? "draft release" : fresh.isPrerelease ? "prerelease" : "regular release";
  if (createdDraft && fresh.isPrerelease) {
    return `prerelease ${tag}${refSuffix} is already exposed and was not deleted; inspect it and remove manually with "${remove}" before retrying`;
  }
  if (!createdDraft && fresh.isDraft) {
    return `draft ${tag}${refSuffix} exists but ownership was not confirmed; remove manually with "${remove}"`;
  }
  return `${kind} ${tag}${refSuffix} stays untouched; only a draft confirmed to belong to this run is auto-deleted`;
}

interface RawReleaseItem {
  id?: unknown;
  html_url?: unknown;
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

/** Parse GitHub CLI/API JSON preserving exact decimal digits for 64-bit `id`/`databaseId` fields. */
function parseGhJsonWithExactIds(raw: string): unknown {
  return JSON.parse(raw, (key: string, value: unknown, context?: { source?: string }) => {
    if ((key === "id" || key === "databaseId") && typeof value === "number") {
      if (context?.source && /^\d+$/.test(context.source)) {
        return context.source;
      }
      if (!Number.isSafeInteger(value)) {
        throw new Error(`unsafe non-string release ${key} cannot be compared losslessly`);
      }
      return String(value);
    }
    return value;
  });
}

function parseReleaseAssets(raw: unknown, label: string, urlKey: "url" | "browser_download_url"): Array<{ name: string; url: string; size?: number }> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`${label} assets field must be an array`);
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${label} assets[${idx}] must be an object`);
    }
    const rec = item as Record<string, unknown>;
    const name = rec.name;
    const url = rec[urlKey];
    if (typeof name !== "string" || typeof url !== "string") {
      throw new Error(`${label} assets[${idx}] missing string name or ${urlKey}`);
    }
    const size = rec.size;
    if (size !== undefined && (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)) {
      throw new Error(`${label} assets[${idx}] has invalid size`);
    }
    return { name, url, size };
  });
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
      const raw: unknown = parseGhJsonWithExactIds(out);
      if (!Array.isArray(raw)) {
        throw new Error("gh api releases response must be a JSON array");
      }
      const pages = raw.flatMap((page) => (Array.isArray(page) ? page : [page])) as RawReleaseItem[];
      const results: PublishedArtworkRelease[] = [];
      for (const r of pages) {
        if (!r || typeof r !== "object" || Array.isArray(r) || typeof r.tag_name !== "string") {
          continue;
        }
        const parsed = parseArtworkTag(r.tag_name);
        if (!parsed) continue;
        if (typeof r.draft !== "boolean" || typeof r.prerelease !== "boolean") {
          throw new Error(
            `gh api release ${r.tag_name} returned non-boolean draft/prerelease flags`,
          );
        }
        results.push({
          tag: r.tag_name,
          res: parsed.res,
          revision: parsed.revision,
          isDraft: r.draft,
          isPrerelease: r.prerelease,
          databaseId: typeof r.id === "number" || typeof r.id === "string" ? r.id : undefined,
          url: typeof r.html_url === "string" ? r.html_url : undefined,
          assets: parseReleaseAssets(r.assets, `release ${r.tag_name}`, "browser_download_url"),
        });
      }
      return results;
    },
    async downloadUrl(url, maxBytes, destPath) {
      await download(url, destPath, maxBytes);
    },
    async createDraft(repo, tag, commit, notes, files) {
      const idOut = (
        await gh.run([
          "api",
          "-X",
          "POST",
          `repos/${repo}/releases`,
          "-f",
          `tag_name=${tag}`,
          "-f",
          `target_commitish=${commit}`,
          "-f",
          `name=${tag}`,
          "-f",
          `body=${notes}`,
          "-F",
          "draft=true",
          "-F",
          "prerelease=false",
          "--jq",
          ".id",
        ])
      ).trim();
      if (!/^\d+$/.test(idOut)) {
        throw new Error(`gh api release create returned invalid release id: ${idOut || "(empty)"}`);
      }
      const releaseId = idOut;
      const encodedId = encodeURIComponent(releaseId);
      if (files.length > 0) {
        try {
          for (const file of files) {
            const name = encodeURIComponent(basename(file));
            await gh.run([
              "api",
              "-X",
              "POST",
              "-H",
              "Content-Type: application/octet-stream",
              `https://uploads.github.com/repos/${repo}/releases/${encodedId}/assets?name=${name}`,
              "--input",
              file,
            ]);
          }
        } catch (err) {
          // Only delete our exact created draft ID if response id matches and it is still confirmed draft.
          try {
            const checkOut = await gh.run(["api", `repos/${repo}/releases/${encodedId}`]);
            const checkJson = parseGhJsonWithExactIds(checkOut) as Record<string, unknown>;
            const checkId =
              typeof checkJson.id === "string" && /^\d+$/.test(checkJson.id) ? checkJson.id : "";
            if (checkId === releaseId && checkJson.draft === true && checkJson.prerelease === false) {
              await gh.run(["api", "-X", "DELETE", `repos/${repo}/releases/${encodedId}`]);
            }
          } catch {
            // Preserve indeterminate state on cleanup probe failure.
          }
          throw err;
        }
      }
      return releaseId;
    },
    async setPrerelease(repo, _tag, databaseId) {
      await gh.run([
        "api",
        "-X",
        "PATCH",
        `repos/${repo}/releases/${encodeURIComponent(String(databaseId))}`,
        "-F",
        "draft=false",
        "-F",
        "prerelease=true",
      ]);
    },
    async promoteRegular(repo, _tag, databaseId) {
      await gh.run([
        "api",
        "-X",
        "PATCH",
        `repos/${repo}/releases/${encodeURIComponent(String(databaseId))}`,
        "-F",
        "draft=false",
        "-F",
        "prerelease=false",
        "-f",
        "make_latest=false",
      ]);
    },
    async deleteDraft(repo, _tag, databaseId) {
      await gh.run([
        "api",
        "-X",
        "DELETE",
        `repos/${repo}/releases/${encodeURIComponent(String(databaseId))}`,
      ]);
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
    async fetchRelease(repo, requestedTag) {
      let out: string;
      try {
        out = await gh.run([
          "release",
          "view",
          requestedTag,
          "--repo",
          repo,
          "--json",
          "tagName,isDraft,isPrerelease,assets,databaseId,url",
        ]);
      } catch (err) {
        if (isGhNotFound(err)) return null;
        throw err;
      }
      const parsedJson: unknown = parseGhJsonWithExactIds(out);
      if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
        throw new Error(`gh release view ${requestedTag} returned non-object JSON`);
      }
      const j = parsedJson as Record<string, unknown>;
      if (typeof j.tagName !== "string" || j.tagName !== requestedTag) {
        throw new Error(
          `gh release view tag mismatch: requested ${requestedTag}, got ${String(j.tagName)}`,
        );
      }
      if (typeof j.isDraft !== "boolean" || typeof j.isPrerelease !== "boolean") {
        throw new Error(
          `gh release view ${requestedTag} missing strict boolean isDraft/isPrerelease flags`,
        );
      }
      const parsed = parseArtworkTag(j.tagName);
      if (!parsed) {
        throw new Error(`gh release view returned non-artwork tag ${j.tagName}`);
      }
      const assets = parseReleaseAssets(j.assets, `release ${j.tagName}`, "url");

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
        isDraft: j.isDraft,
        isPrerelease: j.isPrerelease,
        isLatest,
        databaseId:
          typeof j.databaseId === "number" || typeof j.databaseId === "string"
            ? j.databaseId
            : undefined,
        url: typeof j.url === "string" ? j.url : undefined,
        assets,
      };
    },
  };
}
