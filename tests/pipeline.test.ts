import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { resolveWorkdir } from "../src/config.js";
import { normalizeSparkValue } from "../src/formats/sparkBuffer.js";
import { runMerge } from "../src/pipeline/merge.js";
import { runPackage } from "../src/pipeline/package.js";
import type {
  CheckState,
  DatasetsConfig,
  ProbesConfig,
} from "../src/pipeline/types.js";
import { runValidate } from "../src/pipeline/validate.js";

const MINI_DATASETS: DatasetsConfig = {
  schemaVersion: 2,
  vfsGroup: { table: "42A8FCA6" },
  tables: [
    {
      vfsPath: "Data/TableCfg/CharacterTable.bytes",
      outPath: "tables/CharacterTable.json",
      required: true,
    },
  ],
  i18n: [
    {
      lang: "CN",
      vfsPath: "Data/TableCfg/I18nTextTable_CN.bytes",
      outPath: "i18n/CN.json",
      required: true,
    },
  ],
  worldview: [],
  storySources: [],
};

const MINI_PROBES: ProbesConfig = {
  schemaVersion: 1,
  minRecordCounts: {
    "tables/CharacterTable.json": 2,
    "i18n/CN.json": 2,
  },
  keyProbes: [
    {
      file: "tables/CharacterTable.json",
      keys: ["chr_0004_pelica"],
    },
  ],
};

describe("sparkBuffer int64 normalization", () => {
  test("preserves safe integers as number and large int64 hashes as exact strings", () => {
    expect(normalizeSparkValue(42n)).toBe(42);
    expect(normalizeSparkValue(-7078064683023630592n)).toBe(
      "-7078064683023630592",
    );
    expect(
      normalizeSparkValue({
        id: -7078064683023630592n,
        text: "",
        rarity: 6n,
      }),
    ).toEqual({
      id: "-7078064683023630592",
      text: "",
      rarity: 6,
    });
  });
});

describe("merge + validate + package pipeline", () => {
  test("retains baseline entries, passes probes, and produces valid zip + manifest", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "efdp-test-"));
    try {
      const paths = resolveWorkdir(tmp);
      await mkdir(join(paths.baselineDir, "tables"), { recursive: true });
      await mkdir(join(paths.baselineDir, "i18n"), { recursive: true });
      await mkdir(join(paths.extractDir, "tables"), { recursive: true });
      await mkdir(join(paths.extractDir, "i18n"), { recursive: true });

      await writeFile(
        join(paths.baselineDir, "tables/CharacterTable.json"),
        JSON.stringify({
          chr_old_event: { charId: "chr_old_event", name: { id: "100", text: "" } },
          chr_0004_pelica: { charId: "chr_0004_pelica", name: { id: "-7078064683023630592", text: "" } },
        }),
      );
      await writeFile(
        join(paths.baselineDir, "i18n/CN.json"),
        JSON.stringify({
          "100": "旧活动角色",
          "-7078064683023630592": "佩丽卡",
        }),
      );

      // Extract drops chr_old_event but adds chr_new_char
      await writeFile(
        join(paths.extractDir, "tables/CharacterTable.json"),
        JSON.stringify({
          chr_0004_pelica: { charId: "chr_0004_pelica", name: { id: "-7078064683023630592", text: "" } },
          chr_new_char: { charId: "chr_new_char", name: { id: "200", text: "" } },
        }),
      );
      await writeFile(
        join(paths.extractDir, "i18n/CN.json"),
        JSON.stringify({
          "-7078064683023630592": "佩丽卡",
          "200": "新干员",
        }),
      );

      const mergeStats = await runMerge(paths, MINI_DATASETS, "data-prev");
      expect(mergeStats.entriesAdded).toBe(2);
      expect(mergeStats.entriesRetainedFromBaseline).toBe(2);

      const mergedChars = JSON.parse(
        await readFile(join(paths.candidateDir, "tables/CharacterTable.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(Object.keys(mergedChars)).toEqual([
        "chr_0004_pelica",
        "chr_new_char",
        "chr_old_event",
      ]);

      const validation = await runValidate(paths, MINI_DATASETS, MINI_PROBES);
      expect(validation.ok).toBe(true);
      expect(validation.errors).toEqual([]);

      const state: CheckState = {
        checkedAt: "2026-12-17T00:00:00Z",
        gameVersion: "1.7",
        clientVersion: "1.7.2",
        resVersion: "initial_12641590-7_main_12641590-7",
        tag: "data-initial_12641590-7_main_12641590-7",
        mainResourcePath: "https://example.invalid/files",
        mainResourceVersion: "12641590-7",
        tableBlcPath: "VFS/42A8FCA6/42A8FCA6.blc",
        tableBlcMd5: "AAAA",
        tableBlcSize: 100,
        fingerprintAlgorithm: "efdp-vfs-index-fingerprint/v1",
        contentFingerprint: "0".repeat(64),
        latestPublishedTag: "data-prev",
        latestPublishedFingerprint: null,
        status: "update_available",
      };

      const pkg = await runPackage(
        paths,
        state,
        MINI_DATASETS,
        mergeStats,
        validation.recordCounts,
      );
      const zip = new AdmZip(pkg.assetPaths[0]!);
      const entryNames = zip.getEntries().map((e) => e.entryName).sort();
      expect(entryNames).toEqual([
        "i18n/CN.json",
        "tables/CharacterTable.json",
      ]);
      expect(pkg.manifest.assets[0]?.sha256).toHaveLength(64);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
