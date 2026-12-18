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

/** Read the manifest of a published release into a private temporary directory. */
export async function fetchManifest(repo: string, tag: string): Promise<ReadingManifest> {
  const dir = mkdtempSync(join(tmpdir(), "efdp-manifest-"));
  try {
    await runGh([
      "release",
      "download",
      tag,
      "--repo",
      repo,
      "--pattern",
      READING_MANIFEST_NAME,
      "--dir",
      dir,
    ]);
    return parseManifest(JSON.parse(readFileSync(join(dir, READING_MANIFEST_NAME), "utf8")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Newest release whose manifest is readable and agrees with its tag. */
export async function newestPublished(repo: string, tags: Baseline["tags"]): Promise<Published | null> {
  for (const { tag } of [...tags].reverse()) {
    let manifest: ReadingManifest;
    try {
      manifest = await fetchManifest(repo, tag);
    } catch {
      continue;
    }
    const parsed = parseReadingTag(tag)!;
    if (
      readingTagFor(manifest) === tag &&
      manifest.versions["res"] === parsed.res &&
      manifest.revision === parsed.revision
    ) {
      return { tag, res: parsed.res, revision: parsed.revision, manifest };
    }
  }
  return null;
}

export async function loadBaseline(repo: string): Promise<Baseline> {
  let rows: ReleaseRow[];
  try {
    const output = await runGh([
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
  return { newest: await newestPublished(repo, tags), tags, skipped };
}
