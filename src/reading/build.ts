/**
 * Build a text snapshot end to end: obtain the inputs for one mode, extract
 * everything into one database, prove that only the planned inputs were read,
 * stamp the identity, package the three assets and verify them.
 *
 * Nothing is left behind on failure. The output directory appears only once
 * its three files are complete and verified.
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { StrictFetcher } from "../cdn/strictRange.js";
import type { PayloadReader } from "./formats/bundle.js";
import {
  READING_DATABASE_NAME,
  READING_LANGUAGES,
  READING_REGION,
  RULES,
  selectedFingerprint,
  type ReadingVersions,
  type SelectedEntry,
} from "./contract.js";
import { CdnStager, resolveCdn, type CdnLayout } from "./cdn.js";
import {
  READING_INSERT,
  assertQuickCheck,
  coverageDocument,
  createReadingDatabase,
  createReadingIndexes,
  serializeCoverage,
  stampIdentity,
  tableCounts,
  tableLocales,
} from "./database.js";
import { indexCinema, type CinemaStats } from "./extract/cinema.js";
import { indexGraphs, type GraphStats } from "./extract/graphs.js";
import { indexLevels, type LevelsIndex } from "./extract/levels.js";
import { indexResources } from "./extract/resources.js";
import { indexText, type TextIndexStats } from "./extract/texts.js";
import { requireFreeSpace, restrictMode } from "./fs.js";
import { GROUP_ORDER } from "./groups.js";
import { packageDatabase, type ProducerInfo } from "./package.js";
import { METADATA_FILES, entryKey, plannedEntries, type Planned } from "./select.js";
import { completePlan, readMetadata } from "./plan.js";
import { VfsDirectorySource } from "./source.js";
import { GuardedStager, LocalStager, type StageMetrics } from "./stage.js";
import { BuildReader } from "./tables.js";
import { verifyPackage } from "./verify.js";

export type BuildMode = "installed" | "replay" | "cdn";

export interface BuildLimits {
  /** Concurrent range requests while staging. */
  concurrency: number;
}

export const DEFAULT_BUILD_LIMITS: BuildLimits = { concurrency: 4 };

/** Room for the database, its archive and the verification copy. */
const BUILD_HEADROOM = 2 ** 30;

export interface BuildOptions {
  mode: BuildMode;
  /** New directory for the three-piece set. Must not exist. */
  out: string;
  key: Uint8Array;
  payload: PayloadReader;
  producer: ProducerInfo;
  /** Publication revision the manifest records. Defaults to `1`. */
  revision?: number;
  /** Installed VFS root: the input of `installed`, the default source of `replay`. */
  installedRoot?: string;
  /** Where `replay` copies ranges from. Defaults to `installedRoot`. */
  replayFrom?: string;
  /**
   * Directory to stage the input into. Defaults to a private directory that
   * disappears with a failed build; a caller-provided one survives failures
   * so the next run resumes from what is already staged.
   */
  stageDir?: string;
  /** Keep the staged input in this new directory instead of deleting it. */
  keepStage?: string;
  limits?: Partial<BuildLimits>;
  fetcher?: StrictFetcher;
  resolve?: () => Promise<CdnLayout>;
}

export interface BuildReport {
  schema: "efdp-reading-build/1";
  mode: BuildMode;
  startedAt: string;
  elapsedMs: number;
  versions: ReadingVersions;
  manifest: {
    snapshot: string;
    rules: number;
    region: string;
    selected: string;
    revision: number;
    database: { sha256: string };
  };
  counts: Record<string, number>;
  locales: Array<{ lang: string; n: number }>;
  levels: Record<string, number>;
  stage: StageMetrics | null;
  fetch: { requests: number; retries: number; bytes: number } | null;
  /** Milliseconds per stage. */
  stages: Record<string, number>;
  /** Resident set size in bytes after each stage, for capacity planning. */
  rssAfter: Record<string, number>;
  extraction: {
    text: TextIndexStats;
    graphs: GraphStats;
    levels: {
      count: number;
      evidence: number;
      flows: number;
      /** Reference positions whose level-object version word is not recognized. */
      unknownLevelObjectVersion: number;
    };
    cinema: CinemaStats;
  };
  /** Sanitized input lineage: what was read, never how it was decrypted. */
  lineage: {
    rules: number;
    indexes: Record<string, string>;
    selection: SelectedEntry[];
  };
}

interface Prepared {
  source: VfsDirectorySource;
  plan: Planned[];
  versions: ReadingVersions;
  stage: StageMetrics | null;
  fetch: { requests: number; retries: number; bytes: number } | null;
  startedAt: string;
}

/**
 * Diagnostic modes read a local client, so they take their version labels
 * from the launcher API. Such packages are never published; the report
 * records the mode and publication refuses anything but `cdn`.
 */
async function upstreamVersions(options: BuildOptions): Promise<ReadingVersions> {
  return (await (options.resolve ?? resolveCdn)()).versions;
}

async function prepare(
  options: BuildOptions,
  stageRoot: string,
  startedAt: string,
): Promise<Prepared> {
  if (options.mode === "installed") {
    if (!options.installedRoot) throw new Error("installed mode needs the client root");
    const source = new VfsDirectorySource(options.installedRoot, options.key);
    return {
      source,
      plan: await completePlan(source, null),
      versions: await upstreamVersions(options),
      stage: null,
      fetch: null,
      startedAt,
    };
  }
  mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
  if (options.mode === "replay") {
    const from = options.replayFrom ?? options.installedRoot;
    if (!from) throw new Error("replay mode needs a directory to copy ranges from");
    const stager = new GuardedStager(new LocalStager(from, stageRoot), stageRoot);
    for (const group of GROUP_ORDER) await stager.putCatalog(group);
    const source = new VfsDirectorySource(stageRoot, options.key);
    const plan = await completePlan(source, stager);
    return {
      source,
      plan,
      versions: await upstreamVersions(options),
      stage: { ...stager.metrics },
      fetch: null,
      startedAt,
    };
  }
  const limits = { ...DEFAULT_BUILD_LIMITS, ...options.limits };
  const layout = await (options.resolve ?? resolveCdn)();
  const fetcher = options.fetcher ?? new StrictFetcher();
  const stager = new GuardedStager(
    new CdnStager(stageRoot, layout, fetcher, limits.concurrency),
    stageRoot,
  );
  for (const group of GROUP_ORDER) await stager.putCatalog(group);
  const source = new VfsDirectorySource(stageRoot, options.key);
  const plan = await completePlan(source, stager);
  return {
    source,
    plan,
    versions: layout.versions,
    stage: { ...stager.metrics },
    fetch: { ...fetcher.stats },
    startedAt,
  };
}

interface Progress {
  /** Milliseconds per stage. */
  stages: Record<string, number>;
  /** Resident set size in bytes after each stage. */
  rss: Record<string, number>;
}

/**
 * Time `run` and record its duration and the memory left behind. Each stage
 * works on different inputs, so the garbage of one is dead weight for the
 * next: collect it before moving on to keep the whole build under one
 * stage's working set.
 */
function timed<T>(progress: Progress, name: string, run: () => T): T {
  const started = performance.now();
  try {
    return run();
  } finally {
    progress.stages[name] = Math.round(performance.now() - started);
    Bun.gc(true);
    progress.rss[name] = process.memoryUsage.rss();
  }
}

interface Extracted {
  text: TextIndexStats;
  graphs: GraphStats;
  levels: LevelsIndex;
  cinema: CinemaStats;
}

/** Run the extraction stages, each writing one in its own transaction. */
function extract(
  db: Database,
  reader: BuildReader,
  source: VfsDirectorySource,
  plan: readonly Planned[],
  progress: Progress,
): Extracted {
  const metadata = plan.filter((p) => METADATA_FILES.some((m) => m.group === p.group));
  const [paths, manifest] = readMetadata(source, metadata);
  let text: TextIndexStats = { scanned: 0, count: 0, failed: [], direct: { count: 0, tables: {} } };
  timed(progress, "text", () => db.transaction(() => { text = indexText(db, reader); })());
  if (text.failed.length) {
    throw new Error(`table scan incomplete, ${text.failed.length} tables failed to decode`);
  }
  // Bulk loads are faster before the lookup indexes exist.
  createReadingIndexes(db);
  let graphs!: GraphStats;
  let levels!: LevelsIndex;
  let cinema!: CinemaStats;
  timed(progress, "graphs", () =>
    db.transaction(() => { graphs = indexGraphs(db, reader, paths, manifest); })(),
  );
  timed(progress, "levels", () => { levels = indexLevels(reader); });
  timed(progress, "cinema", () =>
    db.transaction(() => { cinema = indexCinema(db, reader, paths, manifest); })(),
  );
  return { text, graphs, levels, cinema };
}

interface Built {
  report: BuildReport;
  manifest: ReturnType<typeof packageDatabase>;
}

/** Extract, stamp, validate and package into the private work directory. */
function assemble(options: BuildOptions, work: string, prepared: Prepared): Built {
  const progress: Progress = { stages: {}, rss: {} };
  const databasePath = join(work, READING_DATABASE_NAME);
  const db = createReadingDatabase(databasePath);
  restrictMode(databasePath);
  try {
    const reader = new BuildReader(prepared.source, options.payload);
    const extracted = extract(db, reader, prepared.source, prepared.plan, progress);

    // Proof that the fingerprint stands for everything actually consumed.
    const read = prepared.source.selection();
    const readKeys = new Set(read.map(entryKey));
    const planKeys = new Set(plannedEntries(prepared.plan).map(entryKey));
    const unplanned = [...readKeys].filter((key) => !planKeys.has(key));
    const unread = [...planKeys].filter((key) => !readKeys.has(key));
    if (unplanned.length || unread.length) {
      throw new Error(
        `inputs read differ from the plan: ${unplanned.length} unplanned ` +
          `(${unplanned.slice(0, 3).join(", ")}), ${unread.length} planned but unread ` +
          `(${unread.slice(0, 3).join(", ")})`,
      );
    }
    const selected = selectedFingerprint(read);
    const indexes = prepared.source.indexDigests();
    const identity = { rules: RULES, region: READING_REGION, selected, indexes };
    const snapshot = stampIdentity(db, identity);
    // The level index carries the snapshot so a reader can tell it belongs to this database.
    const levels = JSON.stringify({
      snapshot,
      evidence: extracted.levels.evidence,
      flows: extracted.levels.flows,
    });
    timed(progress, "resources", () =>
      db.transaction(() => {
        db.prepare(READING_INSERT.resource).run("levels", levels);
        indexResources(db, reader);
      })(),
    );
    assertQuickCheck(db);
    const counts = tableCounts(db);
    for (const [table, count] of Object.entries(counts)) {
      if (count < 1) throw new Error(`table ${table} is empty; refusing to package`);
    }
    const locales = tableLocales(db);
    for (const lang of READING_LANGUAGES) {
      if (!locales.some((l) => l.lang === lang && l.n > 0)) {
        throw new Error(`no ${lang} text in this snapshot`);
      }
    }
    const coverage = serializeCoverage(
      coverageDocument({ ...identity, snapshot }, extracted.levels.stats, db),
    );
    db.close();
    const manifest = timed(progress, "package", () =>
      packageDatabase(work, coverage, {
        identity: { ...identity, snapshot },
        versions: prepared.versions,
        revision: options.revision ?? 1,
        producer: options.producer,
      }),
    );
    const report: BuildReport = {
      schema: "efdp-reading-build/1",
      mode: options.mode,
      startedAt: prepared.startedAt,
      elapsedMs: 0,
      versions: prepared.versions,
      manifest: {
        snapshot,
        rules: RULES,
        region: READING_REGION,
        selected,
        revision: manifest.revision,
        database: { sha256: manifest.database.sha256 },
      },
      counts,
      locales,
      levels: extracted.levels.stats,
      stage: prepared.stage,
      fetch: prepared.fetch,
      stages: progress.stages,
      rssAfter: progress.rss,
      extraction: {
        text: extracted.text,
        graphs: extracted.graphs,
        levels: {
          count: extracted.levels.count,
          evidence: extracted.levels.evidence.length,
          flows: Object.keys(extracted.levels.flows).length,
          unknownLevelObjectVersion: extracted.levels.skipped.unknownLevelObjectVersion,
        },
        cinema: extracted.cinema,
      },
      lineage: {
        rules: RULES,
        indexes,
        selection: [...read].sort((a, b) => (entryKey(a) < entryKey(b) ? -1 : 1)),
      },
    };
    return { report, manifest };
  } finally {
    try {
      db.close();
    } catch {
      // Closed on the success path once the coverage statistics were read.
    }
  }
}

export async function buildReading(options: BuildOptions): Promise<BuildReport> {
  const startedAt = new Date().toISOString();
  const clock = performance.now();
  const out = resolve(options.out);
  if (existsSync(out)) throw new Error(`output directory already exists: ${out}`);
  mkdirSync(dirname(out), { recursive: true });
  requireFreeSpace(dirname(out), BUILD_HEADROOM, "the database, its archive and verification");
  const work = mkdtempSync(join(dirname(out), `.${basename(out)}.tmp-`));
  const stageRoot = options.stageDir ?? join(work, "input");
  try {
    const { report, manifest } = assemble(options, work, await prepare(options, stageRoot, startedAt));
    rmSync(join(work, READING_DATABASE_NAME));
    // The staged input goes unless it was asked for; a kept stage is the
    // offline replay input of exactly this build.
    const keep = options.keepStage ? resolve(options.keepStage) : undefined;
    if (keep && keep === resolve(stageRoot)) {
      // Kept in place.
    } else {
      if (keep) {
        if (existsSync(keep)) throw new Error(`stage destination already exists: ${keep}`);
        mkdirSync(dirname(keep), { recursive: true });
        renameSync(stageRoot, keep);
      }
      rmSync(stageRoot, { recursive: true, force: true });
    }
    const verified = await verifyPackage(work);
    if (verified.snapshot !== manifest.snapshot) {
      throw new Error("verification returned another snapshot");
    }
    renameSync(work, out);
    report.elapsedMs = Math.round(performance.now() - clock);
    return report;
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}
