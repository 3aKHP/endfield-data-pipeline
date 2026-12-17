import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MANIFEST_ASSET_NAME,
  TABLE_ASSET_NAME,
  type WorkdirPaths,
} from "../config.js";
import type { PipelineManifest } from "./types.js";

function formatBytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

export function renderReleaseNotes(manifest: PipelineManifest): string {
  const tableAsset = manifest.assets.find((a) => a.name === TABLE_ASSET_NAME);
  const charCount = manifest.recordCounts["tables/CharacterTable.json"] ?? 0;
  const itemCount = manifest.recordCounts["tables/ItemTable.json"] ?? 0;
  const enemyCount = manifest.recordCounts["tables/EnemyTable.json"] ?? 0;
  const cnI18n = manifest.recordCounts["i18n/CN.json"] ?? 0;

  return [
    `## 明日方舟：终末地 CN 数据包（${manifest.source.clientVersion} / \`${manifest.source.resVersion}\`）`,
    "",
    "### 收录内容",
    `- 核心数值表：10 张（干员 ${charCount} 条、物品 ${itemCount} 条、敌人 ${enemyCount} 条等）`,
    `- 多语言本地化：5 语种（CN ${cnI18n} 条、EN、JP、TC、KR）`,
    manifest.merge.baselineTag
      ? `- 累积合并基线：\`${manifest.merge.baselineTag}\`（新增 ${manifest.merge.entriesAdded}、更新 ${manifest.merge.entriesUpdated}、保留历史 ${manifest.merge.entriesRetainedFromBaseline}）`
      : "- 累积合并基线：首次全量基线构建",
    "",
    "### 附件说明",
    `- \`${TABLE_ASSET_NAME}\`（${tableAsset ? formatBytes(tableAsset.size) : "unknown"}）— 核心数值表与 5 语种本地化数据`,
    `- \`${MANIFEST_ASSET_NAME}\` — 源版本、内容指纹、校验指标与资产 SHA-256`,
    "",
    "> 本发布包含的游戏数据版权归上海鹰角网络科技有限公司（Hypergryph）及/或其关联方所有，仅供非商业同人创作与社区工具使用。",
  ].join("\n");
}

async function runGh(args: string[]): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const exit = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  if (exit !== 0) {
    throw new Error(`gh ${args.join(" ")} failed (exit ${exit}): ${stderr.trim()}`);
  }
  return stdout.trim();
}

export async function runPublish(
  paths: WorkdirPaths,
  repo: string,
  options: { execute: boolean },
): Promise<void> {
  const manifestPath = join(paths.distDir, MANIFEST_ASSET_NAME);
  const zipPath = join(paths.distDir, TABLE_ASSET_NAME);
  const manifest = JSON.parse(
    await readFile(manifestPath, "utf-8"),
  ) as PipelineManifest;
  const notes = renderReleaseNotes(manifest);
  const title = `Endfield CN Data ${manifest.source.clientVersion} (${manifest.source.resVersion})`;

  if (!options.execute) {
    console.log(`[publish:dry-run] repo=${repo} tag=${manifest.tag}`);
    console.log(`[publish:dry-run] title=${title}`);
    console.log("--- RELEASE NOTES PREVIEW ---");
    console.log(notes);
    console.log("-----------------------------");
    return;
  }

  // Create draft release first (fail-closed if upload fails)
  await runGh([
    "release",
    "create",
    manifest.tag,
    zipPath,
    manifestPath,
    "--repo",
    repo,
    "--title",
    title,
    "--notes",
    notes,
    "--draft",
  ]);

  // Publish draft once all assets uploaded cleanly
  const editArgs = [
    "release",
    "edit",
    manifest.tag,
    "--repo",
    repo,
    "--draft=false",
  ];
  if (manifest.publicationRevision === 1) {
    editArgs.push("--latest");
  }
  await runGh(editArgs);
  console.log(`[publish] Published ${repo} release ${manifest.tag}`);
}
