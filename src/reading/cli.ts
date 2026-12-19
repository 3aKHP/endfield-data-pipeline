/**
 * `efdp reading …` — build, check, diff and publish text snapshots.
 *
 * Exit codes are part of the interface the workflow relies on:
 * `0` success (up to date, new version built, or confirmed higher-revision build),
 * `10` an update is available, `2` unconfirmed upstream drift inside one resource
 * version (review only; pass explicit higher `--revision` to confirm), `1` error.
 */
import { writeFileSync } from "node:fs";
import { buildReading, type BuildMode, type BuildReport } from "./build.js";
import { checkReading, type CheckReport } from "./check.js";
import {
  EXIT_DRIFT,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_UPDATE,
} from "./exit.js";
import { diffReading } from "./diff.js";
import { DEFAULT_REPO } from "../config.js";
import {
  MemoryWatcher,
  loadReadingConfig,
  parseArguments,
  producerInfo,
  requireOption,
  type Arguments,
  type ReadingConfig,
} from "./config.js";
import { publishReading } from "./publish.js";
import type { DiffReport } from "./diff.js";

const USAGE = `Usage: efdp reading <command> [options]

Commands:
  build    Build one snapshot; the output directory must not exist
             --mode installed|replay|cdn   where the inputs come from
             --out <dir>                   new directory for the three assets
             --revision <N>               publication revision to record (default 1)
             --replay-from <dir>           replay only: copy ranges from this VFS root
             --stage <dir>                 staging directory (default <out>.stage; a failed
                                          run leaves it, the next one resumes from it)
             --keep-stage <dir>            keep the staged input here instead of deleting it
             --report <file>               build report (default <out>.report.json)
  check    Compare the upstream inputs with the newest published snapshot
             [--repo <owner/name>]  [--report <file>]
  run      check, then build in cdn mode when an update is available or the inputs
          drifted; never publishes. Writes <out>.diff.json against the baseline;
          unconfirmed same-version drift exits 2, while an explicit higher
          --revision confirms a same-version republication and exits 0 (status=built)
             --out <dir>  [--revision <N>]  [--stage <dir>]  [--keep-stage <dir>]
             [--repo <owner/name>]  [--report <file>]
  diff     Compare two snapshot packages by content
             --candidate <dir>  --baseline <dir|tag>  [--scopes id,id]  [--report <file>]
  publish  Publish a built snapshot; dry-run unless --execute
             --dir <dir>  [--execute]  [--revision <N>]  [--register-baseline]
             [--repo <owner/name>]  [--report <file>]
             [--acceptance <file>]  [--diff <file>]  [--approval <file>]

Exit codes: 0 done/built, 10 update available, 2 unconfirmed drift inside a resource version, 1 error.

Environment:
  EFDP_VFS_KEY       VFS key (64 hex characters)
  EF_BUNDLE_FILE     file holding the EF_BUNDLE_SBOX/KEY/IV/XOR parameters
  EF_ROOT            installed client StreamingAssets, for installed and replay
  EFDP_REPO          release repository (default 3aKHP/endfield-data-pipeline)`;

interface Runtime {
  runtime: { bun: string; peakRss: number };
}

function writeReport(path: string | undefined, report: unknown): void {
  if (path) writeFileSync(path, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
}

function positiveInteger(args: Arguments, name: string, fallback: number): number {
  const raw = args.options[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return value;
}

const READING_VALUE_OPTIONS = new Set([
  "mode",
  "out",
  "revision",
  "replay-from",
  "stage",
  "keep-stage",
  "report",
  "repo",
  "candidate",
  "baseline",
  "scopes",
  "dir",
  "acceptance",
  "diff",
  "approval",
]);

export async function runReadingCli(argv: readonly string[]): Promise<number> {
  let args: Arguments;
  try {
    args = parseArguments(argv, READING_VALUE_OPTIONS);
  } catch (err) {
    process.stderr.write(`efdp reading: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_ERROR;
  }
  const command = args.positionals[0];
  if (!command || command === "help" || args.flags.has("help")) {
    process.stdout.write(USAGE + "\n");
    return EXIT_OK;
  }
  try {
    switch (command) {
      case "build":
        return await build(args);
      case "check":
        return await check(args);
      case "run":
        return await run(args);
      case "diff":
        return await diff(args);
      case "publish":
        return await publish(args);
      default:
        throw new Error(`unknown reading command '${command}'; run 'efdp reading help'`);
    }
  } catch (error) {
    process.stderr.write(
      `[efdp reading] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return EXIT_ERROR;
  }
}

/** Release repository from `--repo`, else `EFDP_REPO`, else the pipeline's own. Needs no secrets. */
function resolveRepo(args: Arguments, config?: ReadingConfig): string {
  return args.options["repo"] ?? config?.repo ?? process.env["EFDP_REPO"] ?? DEFAULT_REPO;
}

async function build(args: Arguments): Promise<number> {
  const mode = (args.options["mode"] ?? "cdn") as BuildMode;
  if (!["installed", "replay", "cdn"].includes(mode)) {
    throw new Error(`--mode must be installed, replay or cdn, got '${mode}'`);
  }
  const out = requireOption(args, "out");
  const config = loadReadingConfig();
  const replayFrom = args.options["replay-from"];
  if (mode === "installed" && !config.installedRoot) {
    throw new Error("installed mode needs EF_ROOT pointing at the installed client");
  }
  if (mode === "replay" && !replayFrom && !config.installedRoot) {
    throw new Error("replay mode needs --replay-from or EF_ROOT naming a VFS root to copy from");
  }
  const memory = new MemoryWatcher();
  try {
    const report = await buildReading({
      mode,
      out,
      key: config.key,
      payload: config.payload,
      producer: producerInfo(),
      revision: positiveInteger(args, "revision", 1),
      installedRoot: config.installedRoot,
      replayFrom,
      stageDir: stageDirectory(args, out),
      keepStage: args.options["keep-stage"],
    });
    const reportPath = args.options["report"] ?? `${out.replace(/\/+$/, "")}.report.json`;
    const full: BuildReport & Runtime = {
      ...report,
      runtime: { bun: Bun.version, peakRss: memory.stop() },
    };
    writeReport(reportPath, full);
    process.stdout.write(JSON.stringify({ out, report: reportPath, ...summary(report) }, null, 2) + "\n");
    warnUnknownLevelObjectVersion(report);
    return EXIT_OK;
  } finally {
    memory.stop();
  }
}

/** The machine-readable shape of a build's line on stdout. */
export function summary(report: BuildReport): Record<string, unknown> {
  return {
    mode: report.mode,
    snapshot: report.manifest.snapshot,
    selected: report.manifest.selected,
    revision: report.manifest.revision,
    versions: report.versions,
    counts: report.counts,
    unknownLevelObjectVersion: report.extraction.levels.unknownLevelObjectVersion,
    stage: report.stage,
    fetch: report.fetch,
    stages: report.stages,
    rssAfter: report.rssAfter,
    elapsedMs: report.elapsedMs,
  };
}

/**
 * A level-object reference whose version word is unknown was skipped and
 * counted. A new version word must be visible to whoever reads the workflow
 * log, not only inside the uploaded report artifact. Human output only:
 * stdout carries the machine-readable report.
 */
export function warnUnknownLevelObjectVersion(report: BuildReport): void {
  const unknown = report.extraction.levels.unknownLevelObjectVersion;
  if (unknown > 0) {
    process.stderr.write(
      `[efdp reading] warning: ${unknown} level-object reference positions use an unknown ` +
        "version word and were skipped; look for a new version word in the game data\n",
    );
  }
}

function checkExit(report: CheckReport): number {
  if (report.status === "update_available") return EXIT_UPDATE;
  return report.status === "drift" ? EXIT_DRIFT : EXIT_OK;
}

async function check(args: Arguments): Promise<number> {
  const config = loadReadingConfig();
  const memory = new MemoryWatcher();
  try {
    const report = await checkReading(config, { repo: args.options["repo"] });
    const full = { ...report, runtime: { bun: Bun.version, peakRss: memory.stop() } };
    const path = args.options["report"];
    if (path) writeReport(path, full);
    process.stdout.write(JSON.stringify(full, null, 2) + "\n");
    return checkExit(report);
  } finally {
    memory.stop();
  }
}

/**
 * Where a staged input lives. Next to the output by default, so that it
 * survives a failed run and the next one resumes instead of starting over.
 */
function stageDirectory(args: Arguments, out: string): string {
  return args.options["stage"] ?? `${out.replace(/\/+$/, "")}.stage`;
}

async function run(args: Arguments): Promise<number> {
  const config = loadReadingConfig();
  const memory = new MemoryWatcher();
  const out = args.options["out"];
  const repo = resolveRepo(args, config);
  const stageDir = out ? stageDirectory(args, out) : undefined;
  try {
    const explicitRevision =
      args.options["revision"] !== undefined
        ? positiveInteger(args, "revision", 1)
        : null;
    // The check stages the catalogs and path maps where the build will resume from them.
    const checked = await checkReading(config, { repo, stageDir });
    if (
      checked.status === "update_available" &&
      explicitRevision !== null &&
      explicitRevision !== 1
    ) {
      throw new Error(
        `new resource version must start at revision 1 (got --revision ${explicitRevision})`,
      );
    }
    const confirmedDrift = checked.status === "drift" && explicitRevision !== null;
    if (confirmedDrift) {
      const baseRev = checked.baseline?.revision ?? 0;
      if (!checked.baseline || explicitRevision <= baseRev) {
        throw new Error(
          `same-version republication requires --revision greater than baseline revision ${baseRev} (got ${explicitRevision})`,
        );
      }
    }
    let built: BuildReport | null = null;
    let diffReport: DiffReport | null = null;
    // A drift is built too so the difference can be reported; only an explicit
    // higher --revision confirms a same-version republication for gating.
    if (checked.status === "update_available" || checked.status === "drift") {
      if (!out) throw new Error(`${checked.status}: pass --out to build the candidate`);
      built = await buildReading({
        mode: "cdn",
        out,
        key: config.key,
        payload: config.payload,
        producer: producerInfo(),
        revision: explicitRevision ?? 1,
        stageDir,
        keepStage: args.options["keep-stage"],
      });
      // Publish reads the build report from this path unless told otherwise.
      writeReport(`${out.replace(/\/+$/, "")}.report.json`, {
        ...built,
        runtime: { bun: Bun.version, peakRss: memory.stop() },
      });
      warnUnknownLevelObjectVersion(built);
    }
    // Always diff every built candidate (both new version and same-version drift)
    // against the previous approved baseline when one exists.
    if (built && out && checked.baseline) {
      diffReport = await diffReading({ candidate: out, baseline: checked.baseline.tag, repo });
      writeReport(`${out.replace(/\/+$/, "")}.diff.json`, diffReport);
    }
    const diffSummary = diffReport
      ? {
          report: `${out!.replace(/\/+$/, "")}.diff.json`,
          baseline: diffReport.baseline,
          candidate: diffReport.candidate,
          sameInputs: diffReport.sameInputs,
          tables: diffReport.tables,
          regressions: diffReport.regressions,
        }
      : null;
    const combined = {
      check: checked,
      build: built ? summary(built) : null,
      drift: checked.status === "drift" ? diffSummary : null,
      diff: diffSummary,
      confirmedDrift,
      runtime: { bun: Bun.version, peakRss: memory.stop() },
    };
    // An available update or confirmed higher-revision drift leaves a candidate
    // ready to gate; an unconfirmed drift stops at EXIT_DRIFT for review.
    const status = built
      ? checked.status === "drift" && !confirmedDrift
        ? "drift"
        : "built"
      : checked.status;
    const report = { status, ...combined };
    writeReport(args.options["report"], report);
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return checked.status === "drift" && !confirmedDrift ? EXIT_DRIFT : EXIT_OK;
  } finally {
    memory.stop();
  }
}

async function diff(args: Arguments): Promise<number> {
  const scopes = args.options["scopes"]?.split(",").map((s) => s.trim()).filter(Boolean);
  const report = await diffReading({
    candidate: requireOption(args, "candidate"),
    baseline: requireOption(args, "baseline"),
    repo: resolveRepo(args),
    scopes,
  });
  const path = args.options["report"];
  if (path) writeReport(path, report);
  process.stdout.write(JSON.stringify(path ? { report: path, ...report } : report, null, 2) + "\n");
  return EXIT_OK;
}

async function publish(args: Arguments): Promise<number> {
  const report = await publishReading({
    dir: requireOption(args, "dir"),
    repo: resolveRepo(args),
    execute: args.flags.has("execute"),
    revision: args.options["revision"] === undefined ? undefined : positiveInteger(args, "revision", 1),
    registerBaseline: args.flags.has("register-baseline"),
    report: args.options["report"],
    acceptanceReport: args.options["acceptance"],
    diffReport: args.options["diff"],
    approval: args.options["approval"],
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  return EXIT_OK;
}

export { EXIT_OK, EXIT_ERROR, EXIT_DRIFT, EXIT_UPDATE };
