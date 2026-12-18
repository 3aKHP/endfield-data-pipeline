/**
 * Decide whether the upstream still matches the newest published snapshot.
 *
 * The check is tiered so the scheduled job stays cheap. It downloads the six
 * catalogs; when all of them are unchanged and the resource version is the
 * same, nothing else is fetched. Otherwise it stages the two path maps, plans
 * the full selection and compares the selected-input fingerprint. Only a real
 * build ever downloads the bulk data.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrictFetcher, type FetchStats } from "../cdn/strictRange.js";
import { loadBaseline, type Baseline } from "./baseline.js";
import { CdnStager, resolveCdn, type CdnLayout } from "./cdn.js";
import {
  RULES,
  compareResVersion,
  selectedFingerprint,
  type ReadingVersions,
} from "./contract.js";
import type { ReadingConfig } from "./config.js";
import { requireFreeSpace } from "./fs.js";
import { GROUP_ORDER } from "./groups.js";
import { completePlan } from "./plan.js";
import { plannedEntries } from "./select.js";
import { VfsDirectorySource } from "./source.js";
import type { StageMetrics } from "./stage.js";

export type CheckStatus = "up_to_date" | "update_available" | "drift";

export interface Decision {
  status: CheckStatus;
  reason: string;
}

export interface CheckInput {
  /** Newest published snapshot, or `null` before the first publication. */
  baseline: { res: string; rules: number; selected: string } | null;
  upstream: { res: string };
  /**
   * Selected-input fingerprint of the upstream inputs. `null` when the
   * catalogs did not change and the fingerprint did not have to be computed.
   */
  selected: string | null;
  catalogsChanged: number;
}

/**
 * Pure decision table. A changed selection inside one resource version is a
 * drift: it needs a person to confirm a higher revision, never an automatic
 * republication. An older upstream never replaces a newer publication.
 */
export function decide(input: CheckInput): Decision {
  const { baseline } = input;
  if (!baseline) return { status: "update_available", reason: "no snapshot has been published yet" };
  // Positive when the upstream is newer than what was published.
  const order = compareResVersion(input.upstream.res, baseline.res);
  if (order === null) {
    throw new Error(`cannot order resource versions ${baseline.res} and ${input.upstream.res}`);
  }
  if (order < 0) {
    return { status: "up_to_date", reason: "the upstream is older than the published snapshot" };
  }
  if (order > 0) {
    return input.selected === baseline.selected
      ? { status: "up_to_date", reason: "the resource version changed but the selected inputs did not" }
      : { status: "update_available", reason: "a new resource version changed the selected inputs" };
  }
  const sameRules = baseline.rules === RULES;
  if (input.catalogsChanged === 0 && sameRules) {
    return { status: "up_to_date", reason: "the catalogs did not change" };
  }
  if (!sameRules) {
    return {
      status: "drift",
      reason: `the extraction rules are now ${RULES}; the published snapshot used ${baseline.rules}`,
    };
  }
  if (input.selected === null) {
    throw new Error("changed catalogs require the selected-input fingerprint");
  }
  return input.selected === baseline.selected
    ? { status: "up_to_date", reason: "only resources outside the selection changed" }
    : {
        status: "drift",
        reason: `the selected inputs changed inside resource version ${input.upstream.res}`,
      };
}

export interface CheckReport {
  schema: "efdp-reading-check/1";
  checkedAt: string;
  status: CheckStatus;
  reason: string;
  baseline: { tag: string; res: string; revision: number; rules: number; selected: string } | null;
  upstream: ReadingVersions;
  catalogsChanged: string[];
  selected: string | null;
  stage: StageMetrics;
  fetch: FetchStats;
  elapsedMs: number;
}

export interface CheckOptions {
  repo?: string;
  fetcher?: StrictFetcher;
  resolve?: () => Promise<CdnLayout>;
  baseline?: Baseline;
  /**
   * Directory to stage into. A later build can resume from it instead of
   * downloading the catalogs and path maps again. Left in place for the
   * caller; without it a private temporary directory is used and removed.
   */
  stageDir?: string;
}

export async function checkReading(
  config: ReadingConfig,
  options: CheckOptions = {},
): Promise<CheckReport> {
  const clock = performance.now();
  const baseline = options.baseline ?? (await loadBaseline(options.repo ?? config.repo));
  const layout = await (options.resolve ?? resolveCdn)();
  const fetcher = options.fetcher ?? new StrictFetcher();
  const own = options.stageDir === undefined;
  const work = options.stageDir ?? mkdtempSync(join(tmpdir(), "efdp-check-"));
  if (!own) mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    // Catalogs, the path maps and headroom for the string pool.
    requireFreeSpace(work, 512 * 2 ** 20, "the catalog check");
    const stager = new CdnStager(work, layout, fetcher, 1);
    for (const group of GROUP_ORDER) await stager.putCatalog(group);
    const source = new VfsDirectorySource(work, config.key);
    const indexes = source.indexDigests();
    const newest = baseline.newest;
    const catalogsChanged = GROUP_ORDER.filter(
      (group) => newest?.manifest.inputs.indexes[group] !== indexes[group],
    );
    const needsFingerprint =
      !newest ||
      catalogsChanged.length > 0 ||
      newest.manifest.rules !== RULES ||
      compareResVersion(newest.res, layout.versions.res) !== 0;
    const selected = needsFingerprint
      ? selectedFingerprint(
          plannedEntries(await completePlan(source, stager, { data: false })),
        )
      : null;
    const decision = decide({
      baseline: newest
        ? {
            res: newest.res,
            rules: newest.manifest.rules,
            selected: newest.manifest.inputs.selected,
          }
        : null,
      upstream: { res: layout.versions.res },
      selected,
      catalogsChanged: catalogsChanged.length,
    });
    return {
      schema: "efdp-reading-check/1",
      checkedAt: new Date().toISOString(),
      ...decision,
      baseline: newest
        ? {
            tag: newest.tag,
            res: newest.res,
            revision: newest.revision,
            rules: newest.manifest.rules,
            selected: newest.manifest.inputs.selected,
          }
        : null,
      upstream: layout.versions,
      catalogsChanged,
      selected,
      stage: { ...stager.metrics },
      fetch: { ...fetcher.stats },
      elapsedMs: Math.round(performance.now() - clock),
    };
  } finally {
    if (own) rmSync(work, { recursive: true, force: true });
  }
}
