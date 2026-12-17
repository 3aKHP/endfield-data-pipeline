import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import AdmZip from "adm-zip";
import { TABLE_ASSET_NAME, type WorkdirPaths } from "../config.js";
import type { DatasetsConfig, MergeStats } from "./types.js";

/**
 * Download the baseline `endfield-tables.zip` from the latest published Release
 * and unpack it into `paths.baselineDir`. Returns `true` when restored.
 */
export async function restoreBaselineFromRelease(
  paths: WorkdirPaths,
  repo: string,
  tag: string,
): Promise<boolean> {
  await rm(paths.baselineDir, { recursive: true, force: true });
  await mkdir(paths.baselineDir, { recursive: true });

  const zipPath = join(paths.root, `baseline-${TABLE_ASSET_NAME}`);
  await rm(zipPath, { force: true });

  const proc = Bun.spawn(
    [
      "gh",
      "release",
      "download",
      tag,
      "--repo",
      repo,
      "--pattern",
      TABLE_ASSET_NAME,
      "--output",
      zipPath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if ((await proc.exited) !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(
      `Failed to download baseline ${TABLE_ASSET_NAME} from ${repo}@${tag}: ${stderr.trim()}`,
    );
  }

  const zip = new AdmZip(zipPath);
  zip.extractAllTo(paths.baselineDir, true);
  await rm(zipPath, { force: true });
  return true;
}

/**
 * Cumulative merge: `candidate = baseline ⊕ extract`.
 *
 * For every JSON dictionary table, keys present in `baseline` but absent in
 * `extract` are retained (monotonic history), while keys present in `extract`
 * overwrite or extend `baseline`. Keys are written in deterministic sorted order.
 */
export async function runMerge(
  paths: WorkdirPaths,
  datasets: DatasetsConfig,
  baselineTag: string | null,
): Promise<MergeStats> {
  await rm(paths.candidateDir, { recursive: true, force: true });
  await mkdir(paths.candidateDir, { recursive: true });

  const allOutPaths = [
    ...datasets.tables.map((t) => t.outPath),
    ...datasets.i18n.map((i) => i.outPath),
    ...(datasets.worldview ?? []).map((w) => w.outPath),
    ...(datasets.storySources ?? []).map((s) => s.outPath),
  ];

  let entriesAdded = 0;
  let entriesUpdated = 0;
  let entriesRetainedFromBaseline = 0;

  for (const relPath of allOutPaths) {
    const extractPath = join(paths.extractDir, relPath);
    const baselinePath = join(paths.baselineDir, relPath);

    const hasExtract = existsSync(extractPath);
    const hasBaseline = existsSync(baselinePath);

    if (!hasExtract && !hasBaseline) {
      continue;
    }

    const baseObj: Record<string, unknown> = hasBaseline
      ? (JSON.parse(await readFile(baselinePath, "utf-8")) as Record<
          string,
          unknown
        >)
      : {};
    const newObj: Record<string, unknown> = hasExtract
      ? (JSON.parse(await readFile(extractPath, "utf-8")) as Record<
          string,
          unknown
        >)
      : {};

    const merged: Record<string, unknown> = {};
    const allKeys = new Set([...Object.keys(baseObj), ...Object.keys(newObj)]);
    const sortedKeys = [...allKeys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const k of sortedKeys) {
      const inBase = Object.prototype.hasOwnProperty.call(baseObj, k);
      const inNew = Object.prototype.hasOwnProperty.call(newObj, k);
      if (inNew) {
        merged[k] = newObj[k];
        if (!inBase) {
          entriesAdded++;
        } else if (JSON.stringify(baseObj[k]) !== JSON.stringify(newObj[k])) {
          entriesUpdated++;
        }
      } else if (inBase) {
        merged[k] = baseObj[k];
        entriesRetainedFromBaseline++;
      }
    }

    const outFile = join(paths.candidateDir, relPath);
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(outFile, `${JSON.stringify(merged)}\n`, "utf-8");
  }

  return {
    baselineTag,
    filesMerged: allOutPaths.length,
    entriesAdded,
    entriesUpdated,
    entriesRetainedFromBaseline,
  };
}
