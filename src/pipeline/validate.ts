import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkdirPaths } from "../config.js";
import type { DatasetsConfig, ProbesConfig } from "./types.js";

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  recordCounts: Record<string, number>;
  storySceneCount: number;
}

export async function runValidate(
  paths: WorkdirPaths,
  datasets: DatasetsConfig,
  probes: ProbesConfig,
): Promise<ValidationResult> {
  const errors: string[] = [];
  const recordCounts: Record<string, number> = {};
  const loaded = new Map<string, Record<string, unknown>>();

  const requiredFiles = [
    ...datasets.tables.filter((t) => t.required).map((t) => t.outPath),
    ...datasets.i18n.filter((i) => i.required).map((i) => i.outPath),
    ...(datasets.worldview ?? []).filter((w) => w.required).map((w) => w.outPath),
  ];

  // 1. Contract presence + UTF-8 + JSON object parse + baseline non-regression
  for (const relPath of requiredFiles) {
    const candidatePath = join(paths.candidateDir, relPath);
    if (!existsSync(candidatePath)) {
      errors.push(`Missing required contract file: ${relPath}`);
      continue;
    }
    let parsed: unknown;
    try {
      const raw = await readFile(candidatePath, "utf-8");
      parsed = JSON.parse(raw);
    } catch (err) {
      errors.push(
        `Invalid JSON in ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push(`Expected JSON object map in ${relPath}`);
      continue;
    }
    const obj = parsed as Record<string, unknown>;
    const count = Object.keys(obj).length;
    recordCounts[relPath] = count;
    loaded.set(relPath, obj);

    const minCount = probes.minRecordCounts[relPath];
    if (minCount !== undefined && count < minCount) {
      errors.push(
        `Record count below floor in ${relPath}: got ${count}, expected >= ${minCount}`,
      );
    }

    const baselinePath = join(paths.baselineDir, relPath);
    if (existsSync(baselinePath)) {
      try {
        const baseObj = JSON.parse(
          await readFile(baselinePath, "utf-8"),
        ) as Record<string, unknown>;
        const baseCount = Object.keys(baseObj).length;
        if (count < baseCount) {
          errors.push(
            `Cumulative invariant violated in ${relPath}: candidate (${count}) < baseline (${baseCount})`,
          );
        }
      } catch {
        // Ignore unreadable baseline
      }
    }
  }

  // 2. Representative key probes
  for (const probe of probes.keyProbes) {
    const obj = loaded.get(probe.file);
    if (!obj) {
      errors.push(`Probe target file not loaded: ${probe.file}`);
      continue;
    }
    if (probe.minEntries !== undefined) {
      const count = Object.keys(obj).length;
      if (count < probe.minEntries) {
        errors.push(
          `Probe minEntries failed for ${probe.file}: ${count} < ${probe.minEntries}`,
        );
      }
    }
    for (const key of probe.keys ?? []) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        errors.push(`Probe key missing in ${probe.file}: ${key}`);
      }
    }
  }

  // 3. Cross-check: CharacterTable i18n name hash resolves in CN i18n
  const charTable = loaded.get("tables/CharacterTable.json");
  const cnI18n = loaded.get("i18n/CN.json");
  if (charTable && cnI18n) {
    const sample = charTable["chr_0004_pelica"] as
      | { name?: { id?: string | number } }
      | undefined;
    const hashKey = sample?.name?.id !== undefined ? String(sample.name.id) : "";
    if (!hashKey || typeof cnI18n[hashKey] !== "string" || !cnI18n[hashKey]) {
      errors.push(
        `Cross-table i18n probe failed: chr_0004_pelica name id "${hashKey}" did not resolve in i18n/CN.json`,
      );
    }
  }

  // 4. Story bundle validation (when storySources are configured)
  let storySceneCount = 0;
  if ((datasets.storySources ?? []).length > 0) {
    const storyRequired = [
      "index.json",
      "missions.json",
      "actors.json",
      "search.json",
    ];
    for (const file of storyRequired) {
      const abs = join(paths.storyDir, file);
      if (!existsSync(abs)) {
        errors.push(`Missing required story catalog file: ${file}`);
      }
    }
    const indexPath = join(paths.storyDir, "index.json");
    if (existsSync(indexPath)) {
      try {
        const idx = JSON.parse(await readFile(indexPath, "utf-8")) as {
          entries?: unknown[];
        };
        storySceneCount = Array.isArray(idx.entries) ? idx.entries.length : 0;
        const minScenes = probes.minStoryScenes ?? 0;
        if (storySceneCount < minScenes) {
          errors.push(
            `Story scene count below floor: got ${storySceneCount}, expected >= ${minScenes}`,
          );
        }
      } catch (err) {
        errors.push(
          `Invalid story index.json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    recordCounts,
    storySceneCount,
  };
}
