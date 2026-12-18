/**
 * The published baseline: which `reading-*` releases exist and which one is
 * newest. Order comes from the resource version and the numeric revision,
 * never from the Latest flag, the creation date or the way the API lists them.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGh } from "../github.js";
import {
  READING_MANIFEST_NAME,
  ReadingContractError,
  compareResVersion,
  parseManifest,
  parseReadingTag,
  rankResVersion,
  readingTagFor,
  type ReadingManifest,
} from "./contract.js";

interface ReleaseRow {
  tagName: string;
  isDraft: boolean;
  isPrerelease: boolean;
}

/** A published snapshot whose manifest was read and found consistent with its tag. */
export interface Published {
  tag: string;
  res: string;
  revision: number;
  manifest: ReadingManifest;
}

export interface Baseline {
  /** Newest by resource version order and numeric revision. */
  newest: Published | null;
  /** Every ordered `reading-*` tag, oldest first. */
  tags: Array<{ tag: string; res: string; revision: number }>;
  /** Releases left out of the ordering, with the reason. */
  skipped: Array<{ tag: string; reason: string }>;
}

export const EMPTY_BASELINE: Baseline = { newest: null, tags: [], skipped: [] };

/** The gh runner the release reads go through; injectable for tests. */
export interface GhRunner {
  run: typeof runGh;
}

const ghCli: GhRunner = { run: runGh };

/** Attempts allowed for one manifest download before the attempt fails. */
const MANIFEST_ATTEMPTS = 3;

/**
 * Download a release's manifest asset and return its text. A failed download
 * is retried a bounded number of times and then fails the whole attempt with
 * an error naming the release: the newest published release being unreadable
 * must never silently downgrade the baseline to an older one.
 */
async function downloadManifest(repo: string, tag: string, gh: GhRunner): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "efdp-manifest-"));
  try {
    const args = [
      "release",
      "download",
      tag,
      "--repo",
      repo,
      "--pattern",
      READING_MANIFEST_NAME,
      "--dir",
      dir,
    ];
    for (let attempt = 1; ; attempt++) {
      try {
        await gh.run(args);
        return readFileSync(join(dir, READING_MANIFEST_NAME), "utf8");
      } catch (error) {
        if (attempt >= MANIFEST_ATTEMPTS) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(
            `cannot download the manifest of ${tag} after ${MANIFEST_ATTEMPTS} attempts (${reason})`,
          );
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Read the manifest of a published release: downloaded with retries, then validated. */
export async function fetchManifest(
  repo: string,
  tag: string,
  gh: GhRunner = ghCli,
): Promise<ReadingManifest> {
  return parseManifest(JSON.parse(await downloadManifest(repo, tag, gh)));
}

/** Warn the operator, on the human stream only, about a release ignored for its content. */
function warnUnusableManifest(skip: { tag: string; reason: string }): void {
  process.stderr.write(`warning: release ${skip.tag} was ignored for the baseline: ${skip.reason}\n`);
}

/**
 * Newest release whose manifest is readable and agrees with its tag. A
 * release whose manifest cannot be trusted is skipped — never the failure —
 * and recorded in `skipped` and warned about on stderr, so an older release
 * is never silently presented as the newest baseline.
 */
export async function newestPublished(
  repo: string,
  tags: Baseline["tags"],
  gh: GhRunner = ghCli,
  skipped: Baseline["skipped"] = [],
): Promise<Published | null> {
  for (const { tag } of [...tags].reverse()) {
    let manifest: ReadingManifest;
    try {
      manifest = await fetchManifest(repo, tag, gh);
    } catch (error) {
      if (error instanceof ReadingContractError || error instanceof SyntaxError) {
        // The asset is there but is not a manifest this code can trust;
        // this release is skipped, not the failure.
        const reason = "unusable manifest";
        skipped.push({ tag, reason });
        warnUnusableManifest({ tag, reason });
        continue;
      }
      // A fetch that still fails after its retries fails the whole attempt:
      // it is never read as "no newer baseline exists".
      throw error;
    }
    const parsed = parseReadingTag(tag)!;
    if (
      readingTagFor(manifest) === tag &&
      manifest.versions["res"] === parsed.res &&
      manifest.revision === parsed.revision
    ) {
      return { tag, res: parsed.res, revision: parsed.revision, manifest };
    }
    const reason = "manifest disagrees with its tag";
    skipped.push({ tag, reason });
    warnUnusableManifest({ tag, reason });
  }
  return null;
}

export async function loadBaseline(repo: string, gh: GhRunner = ghCli): Promise<Baseline> {
  let rows: ReleaseRow[];
  try {
    const output = await gh.run([
      "release",
      "list",
      "--repo",
      repo,
      "--limit",
      "1000",
      "--json",
      "tagName,isDraft,isPrerelease",
    ]);
    rows = output.length === 0 ? [] : (JSON.parse(output) as ReleaseRow[]);
  } catch (error) {
    throw new Error(
      `cannot list releases of ${repo}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const skipped: Baseline["skipped"] = [];
  const tags: Baseline["tags"] = [];
  for (const row of rows) {
    const parsed = parseReadingTag(row.tagName);
    if (!parsed) continue;
    if (row.isDraft) skipped.push({ tag: row.tagName, reason: "draft" });
    else if (row.isPrerelease) skipped.push({ tag: row.tagName, reason: "prerelease" });
    else if (!rankResVersion(parsed.res)) {
      skipped.push({ tag: row.tagName, reason: "incomparable version" });
    } else {
      tags.push({ tag: row.tagName, res: parsed.res, revision: parsed.revision });
    }
  }
  tags.sort((a, b) => {
    const order = compareResVersion(a.res, b.res) ?? 0;
    return order !== 0 ? order : a.revision - b.revision;
  });
  return { newest: await newestPublished(repo, tags, gh, skipped), tags, skipped };
}
