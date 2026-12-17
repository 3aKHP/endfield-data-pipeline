import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { WorkdirPaths } from "../config.js";
import { fetchBytesWithRetry } from "../cdn/rangeFetch.js";
import {
  decryptVfsFileInPlace,
  parseVfsCatalog,
} from "../formats/vfsCatalog.js";
import {
  parseSparkTable,
  sparkTableToRecord,
} from "../formats/sparkBuffer.js";
import type { CheckState, DatasetsConfig } from "./types.js";

export interface FetchExtractResult {
  filesExtracted: number;
  bytesDownloaded: number;
  recordCounts: Record<string, number>;
}

export async function runFetchAndExtract(
  paths: WorkdirPaths,
  state: CheckState,
  datasets: DatasetsConfig,
  vfsKey: Uint8Array,
): Promise<FetchExtractResult> {
  await rm(paths.extractDir, { recursive: true, force: true });
  await mkdir(paths.extractDir, { recursive: true });

  const tableGroup = datasets.vfsGroup.table;
  const blcUrl = `${state.mainResourcePath}/${state.tableBlcPath}`;
  console.log(`[fetch] Downloading Table BLC: ${state.tableBlcPath}`);
  const blcRaw = await fetchBytesWithRetry(blcUrl);
  const blcMd5 = createHash("md5").update(blcRaw).digest("hex").toUpperCase();
  if (blcMd5 !== state.tableBlcMd5) {
    throw new Error(
      `BLC MD5 mismatch: expected ${state.tableBlcMd5}, got ${blcMd5}`,
    );
  }

  const catalog = parseVfsCatalog(blcRaw, vfsKey);
  console.log(
    `[fetch] Decrypted BLC (${catalog.groupName}, v${catalog.version}/code${catalog.codeVersion}, ${catalog.fileCount} logical files)`,
  );

  const targets = [
    ...datasets.tables.map((t) => ({
      vfsPath: t.vfsPath,
      outPath: t.outPath,
      required: t.required,
    })),
    ...datasets.i18n.map((i) => ({
      vfsPath: i.vfsPath,
      outPath: i.outPath,
      required: i.required,
    })),
    ...(datasets.worldview ?? []).map((w) => ({
      vfsPath: w.vfsPath,
      outPath: w.outPath,
      required: w.required,
    })),
    ...(datasets.storySources ?? []).map((s) => ({
      vfsPath: s.vfsPath,
      outPath: s.outPath,
      required: s.required,
    })),
  ];

  let bytesDownloaded = blcRaw.length;
  const recordCounts: Record<string, number> = {};

  // Concurrency-bounded selective Range extraction (4 in flight)
  const concurrency = 4;
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;
      const target = targets[idx];
      if (!target) return;

      const entry = catalog.files.get(target.vfsPath);
      if (!entry) {
        if (target.required) {
          throw new Error(
            `Required VFS entry missing from Table catalog: ${target.vfsPath}`,
          );
        }
        console.warn(`[fetch] Optional VFS entry absent: ${target.vfsPath}`);
        continue;
      }

      const chkUrl = `${state.mainResourcePath}/VFS/${tableGroup}/${entry.chunkMd5}.chk`;
      const rawSlice = await fetchBytesWithRetry(chkUrl, {
        range: { start: entry.offset, length: entry.length },
      });
      bytesDownloaded += rawSlice.length;

      decryptVfsFileInPlace(rawSlice, catalog.version, entry, vfsKey);

      const actualMd5 = createHash("md5")
        .update(rawSlice)
        .digest("hex")
        .toUpperCase();
      if (actualMd5 !== entry.dataMd5) {
        throw new Error(
          `MD5 mismatch for ${target.vfsPath}: expected ${entry.dataMd5}, got ${actualMd5}`,
        );
      }

      const table = parseSparkTable(rawSlice);
      const record = sparkTableToRecord(table);
      const outFile = join(paths.extractDir, target.outPath);
      await mkdir(dirname(outFile), { recursive: true });
      await writeFile(outFile, `${JSON.stringify(record)}\n`, "utf-8");

      const count = Object.keys(record).length;
      recordCounts[target.outPath] = count;
      console.log(
        `[extract] ${target.outPath} (${count} entries, ${(rawSlice.length / 1024).toFixed(1)} KiB)`,
      );
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  return {
    filesExtracted: Object.keys(recordCounts).length,
    bytesDownloaded,
    recordCounts,
  };
}
