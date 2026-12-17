import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import AdmZip from "adm-zip";
import {
  MANIFEST_ASSET_NAME,
  MANIFEST_SCHEMA_VERSION,
  PIPELINE_NAME,
  PIPELINE_VERSION,
  STORY_CN_ASSET_NAME,
  TABLE_ASSET_NAME,
  WORLDVIEW_ASSET_NAME,
  type WorkdirPaths,
} from "../config.js";
import type {
  CheckState,
  DatasetsConfig,
  ManifestAsset,
  MergeStats,
  PipelineManifest,
  StoryBuildStats,
} from "./types.js";

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function buildAssetMeta(
  filePath: string,
  name: string,
): Promise<ManifestAsset> {
  const bytes = new Uint8Array(await readFile(filePath));
  const st = await stat(filePath);
  return { name, size: st.size, sha256: sha256Bytes(bytes) };
}

export async function runPackage(
  paths: WorkdirPaths,
  state: CheckState,
  datasets: DatasetsConfig,
  mergeStats: MergeStats,
  recordCounts: Record<string, number>,
  options: { revision?: number; storyStats?: StoryBuildStats } = {},
): Promise<{
  assetPaths: string[];
  manifestPath: string;
  manifest: PipelineManifest;
}> {
  const revision = options.revision ?? 1;
  await rm(paths.distDir, { recursive: true, force: true });
  await mkdir(paths.distDir, { recursive: true });

  const assets: ManifestAsset[] = [];
  const assetPaths: string[] = [];

  // 1. endfield-tables.zip (tables/* + i18n/*)
  {
    const zip = new AdmZip();
    const relPaths = [
      ...datasets.tables.map((t) => t.outPath),
      ...datasets.i18n.map((i) => i.outPath),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const relPath of relPaths) {
      const abs = join(paths.candidateDir, relPath);
      if (!existsSync(abs)) {
        throw new Error(`Cannot package missing candidate file: ${relPath}`);
      }
      zip.addFile(relPath, await readFile(abs));
    }

    const zipPath = join(paths.distDir, TABLE_ASSET_NAME);
    zip.writeZip(zipPath);
    assetPaths.push(zipPath);
    assets.push(await buildAssetMeta(zipPath, TABLE_ASSET_NAME));
  }

  // 2. endfield-worldview.zip (prts/* + wiki/* + RichContentTable.json at root)
  if ((datasets.worldview ?? []).length > 0) {
    const zip = new AdmZip();
    const relPaths = datasets.worldview
      .map((w) => w.outPath)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const relPath of relPaths) {
      const abs = join(paths.candidateDir, relPath);
      if (!existsSync(abs)) {
        throw new Error(`Cannot package missing worldview file: ${relPath}`);
      }
      const zipEntryName = relPath.replace(/^worldview\//, "");
      zip.addFile(zipEntryName, await readFile(abs));
    }

    const zipPath = join(paths.distDir, WORLDVIEW_ASSET_NAME);
    zip.writeZip(zipPath);
    assetPaths.push(zipPath);
    assets.push(await buildAssetMeta(zipPath, WORLDVIEW_ASSET_NAME));
  }

  // 3. endfield-story-CN.zip (index/missions/actors/search + conv/*.json at root)
  if ((datasets.storySources ?? []).length > 0 && existsSync(paths.storyDir)) {
    const zip = new AdmZip();
    for (const top of ["index.json", "missions.json", "actors.json", "search.json"]) {
      const abs = join(paths.storyDir, top);
      if (!existsSync(abs)) {
        throw new Error(`Cannot package missing story catalog file: ${top}`);
      }
      zip.addFile(top, await readFile(abs));
    }

    const convDir = join(paths.storyDir, "conv");
    if (existsSync(convDir)) {
      const convFiles = (await readdir(convDir))
        .filter((f) => f.endsWith(".json"))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const file of convFiles) {
        zip.addFile(`conv/${file}`, await readFile(join(convDir, file)));
      }
    }

    const zipPath = join(paths.distDir, STORY_CN_ASSET_NAME);
    zip.writeZip(zipPath);
    assetPaths.push(zipPath);
    assets.push(await buildAssetMeta(zipPath, STORY_CN_ASSET_NAME));
  }

  const manifest: PipelineManifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    pipeline: {
      name: PIPELINE_NAME,
      version: PIPELINE_VERSION,
    },
    builtAt: new Date().toISOString(),
    source: {
      region: "CN",
      platform: "Windows",
      gameVersion: state.gameVersion,
      clientVersion: state.clientVersion,
      resVersion: state.resVersion,
      mainResourceVersion: state.mainResourceVersion,
      fingerprintAlgorithm: state.fingerprintAlgorithm,
      contentFingerprint: state.contentFingerprint,
    },
    publicationRevision: revision,
    tag: revision === 1 ? state.tag : `datarev-${state.resVersion}-r${revision}`,
    merge: mergeStats,
    story: options.storyStats,
    recordCounts,
    assets,
  };

  const manifestPath = join(paths.distDir, MANIFEST_ASSET_NAME);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");

  return { assetPaths, manifestPath, manifest };
}
