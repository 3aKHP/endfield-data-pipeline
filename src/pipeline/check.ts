import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  FINGERPRINT_ALGORITHM,
  MANIFEST_ASSET_NAME,
  releaseTagForVersion,
  type WorkdirPaths,
} from "../config.js";
import { fetchLatestCnGame, fetchLatestCnResources } from "../cdn/launcher.js";
import {
  computeVfsContentFingerprint,
  fetchResIndex,
} from "../cdn/resIndex.js";
import type { CheckState, DatasetsConfig, PipelineManifest } from "./types.js";

export interface LatestReleaseInfo {
  tag: string;
  contentFingerprint: string | null;
}

export async function queryLatestPublishedRelease(
  repo: string,
): Promise<LatestReleaseInfo | null> {
  const listProc = Bun.spawn(
    [
      "gh",
      "release",
      "list",
      "--repo",
      repo,
      "--limit",
      "20",
      "--json",
      "tagName,isDraft,isPrerelease",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const exit = await listProc.exited;
  if (exit !== 0) {
    // Repo may not exist yet or have no releases
    return null;
  }
  const stdout = await new Response(listProc.stdout).text();
  const releases = JSON.parse(stdout) as Array<{
    tagName: string;
    isDraft: boolean;
    isPrerelease: boolean;
  }>;
  const latest = releases.find(
    (r) => !r.isDraft && !r.isPrerelease && r.tagName.startsWith("data-"),
  );
  if (!latest) return null;

  let contentFingerprint: string | null = null;
  try {
    const viewProc = Bun.spawn(
      [
        "gh",
        "release",
        "view",
        latest.tagName,
        "--repo",
        repo,
        "--json",
        "assets",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if ((await viewProc.exited) === 0) {
      const viewJson = JSON.parse(
        await new Response(viewProc.stdout).text(),
      ) as { assets?: Array<{ name: string; url: string }> };
      const manifestAsset = viewJson.assets?.find(
        (a) => a.name === MANIFEST_ASSET_NAME,
      );
      if (manifestAsset?.url) {
        const resp = await fetch(manifestAsset.url, {
          signal: AbortSignal.timeout(15_000),
        });
        if (resp.ok) {
          const manifest = (await resp.json()) as Partial<PipelineManifest>;
          contentFingerprint = manifest.source?.contentFingerprint ?? null;
        }
      }
    }
  } catch {
    contentFingerprint = null;
  }

  return { tag: latest.tagName, contentFingerprint };
}

export async function runCheck(
  paths: WorkdirPaths,
  datasets: DatasetsConfig,
  options: { repo?: string; offlineLatest?: LatestReleaseInfo | null } = {},
): Promise<CheckState> {
  const game = await fetchLatestCnGame();
  const resources = await fetchLatestCnResources(game);
  const mainRes = resources.resources.find((r) => r.name === "main");
  if (!mainRes) {
    throw new Error("Upstream resources did not include a 'main' entry");
  }

  const indexMain = await fetchResIndex(mainRes.path, "index_main.json");
  const tableGroup = datasets.vfsGroup.table;
  const tableEntries = indexMain.files.filter((f) =>
    f.name.includes(`/${tableGroup}/`) || f.name.startsWith(`${tableGroup}/`),
  );
  const blcEntry = tableEntries.find((f) => f.name.endsWith(`${tableGroup}.blc`));
  if (!blcEntry) {
    throw new Error(
      `Could not locate Table BLC (${tableGroup}.blc) in index_main.json`,
    );
  }

  const contentFingerprint = computeVfsContentFingerprint(tableEntries);
  const tag = releaseTagForVersion(resources.resVersion);

  const latest =
    options.offlineLatest !== undefined
      ? options.offlineLatest
      : options.repo
        ? await queryLatestPublishedRelease(options.repo)
        : null;

  let status: CheckState["status"] = "update_available";
  if (latest && latest.tag === tag) {
    if (
      latest.contentFingerprint &&
      latest.contentFingerprint !== contentFingerprint
    ) {
      status = "content_drift";
    } else {
      status = "up_to_date";
    }
  }

  const state: CheckState = {
    checkedAt: new Date().toISOString(),
    gameVersion: game.gameVersion,
    clientVersion: game.version,
    resVersion: resources.resVersion,
    tag,
    mainResourcePath: mainRes.path,
    mainResourceVersion: mainRes.version,
    tableBlcPath: blcEntry.name,
    tableBlcMd5: blcEntry.md5,
    tableBlcSize: blcEntry.size,
    fingerprintAlgorithm: FINGERPRINT_ALGORITHM,
    contentFingerprint,
    latestPublishedTag: latest?.tag ?? null,
    latestPublishedFingerprint: latest?.contentFingerprint ?? null,
    status,
  };

  await mkdir(dirname(paths.stateFile), { recursive: true });
  await writeFile(paths.stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
  return state;
}
