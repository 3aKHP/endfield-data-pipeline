import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import AdmZip from "adm-zip";
import {
  MANIFEST_ASSET_NAME,
  MANIFEST_SCHEMA_VERSION,
  PIPELINE_NAME,
  PIPELINE_VERSION,
  TABLE_ASSET_NAME,
  type WorkdirPaths,
} from "../config.js";
import type {
  CheckState,
  DatasetsConfig,
  MergeStats,
  PipelineManifest,
} from "./types.js";

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function runPackage(
  paths: WorkdirPaths,
  state: CheckState,
  datasets: DatasetsConfig,
  mergeStats: MergeStats,
  recordCounts: Record<string, number>,
  revision = 1,
): Promise<{ zipPath: string; manifestPath: string; manifest: PipelineManifest }> {
  await rm(paths.distDir, { recursive: true, force: true });
  await mkdir(paths.distDir, { recursive: true });

  const zip = new AdmZip();
  const relPaths = [
    ...datasets.tables.map((t) => t.outPath),
    ...datasets.i18n.map((i) => i.outPath),
  ].sort((a, b) => a.localeCompare(b));

  for (const relPath of relPaths) {
    const abs = join(paths.candidateDir, relPath);
    if (!existsSync(abs)) {
      throw new Error(`Cannot package missing candidate file: ${relPath}`);
    }
    const content = await readFile(abs);
    zip.addFile(relPath, content);
  }

  const zipPath = join(paths.distDir, TABLE_ASSET_NAME);
  zip.writeZip(zipPath);

  const zipBytes = new Uint8Array(await readFile(zipPath));
  const zipStat = await stat(zipPath);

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
    recordCounts,
    assets: [
      {
        name: TABLE_ASSET_NAME,
        size: zipStat.size,
        sha256: sha256Bytes(zipBytes),
      },
    ],
  };

  const manifestPath = join(paths.distDir, MANIFEST_ASSET_NAME);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");

  return { zipPath, manifestPath, manifest };
}
