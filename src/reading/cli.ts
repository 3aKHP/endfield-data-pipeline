/**
 * `efdp reading …` — build, check, diff and publish text snapshots.
 *
 * Exit codes are part of the interface the workflow relies on:
 * `0` success (for `check` and `run`: nothing left to do), `10` an update is
 * available, `2` the upstream inputs drifted inside one resource version,
 * `1` any other failure.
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
import {
  MemoryWatcher,
  loadReadingConfig,
  parseArguments,
  producerInfo,
  requireOption,
  type Arguments,
} from "./config.js";
import { publishReading } from "./publish.js";

const USAGE = `Usage: efdp reading <command> [options]

Commands:
  build    Build one snapshot; the output directory must not exist
             --mode installed|replay|cdn   where the inputs come from
             --out <dir>                   new directory for the three assets
             --revision <N>               publication revision to record (default 1)
             --replay-from <dir>           replay only: copy ranges from this VFS root
             --keep-stage <dir>            keep the staged input in this new directory
             --report <file>               build report (default <out>.report.json)
  check    Compare the upstream inputs with the newest published snapshot
             [--repo <owner/name>]  [--report <file>]
  run      check, then build in cdn mode when an update is available; never publishes
             --out <dir>  [--revision <N>]  [--keep-stage <dir>]
             [--report <file>]  (the build report always goes to <out>.report.json)
  diff     Compare two snapshot packages by content
             --candidate <dir>  --baseline <dir|tag>  [--scopes id,id]  [--report <file>]
  publish  Publish a built snapshot; dry-run unless --execute
             --dir <dir>  [--execute]  [--revision <N>]  [--register-baseline]
             [--repo <owner/name>]  [--report <file>]

Exit codes: 0 done, 10 update available, 2 drift inside a resource version, 1 error.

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

export async function runReadingCli(argv: readonly string[]): Promise<number> {
  const args = parseArguments(argv);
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

async function build(args: Arguments): Promise<number> {
  const mode = (args.options["mode"] ?? "cdn") as BuildMode;
  if (!["installed", "replay", "cdn"].includes(mode)) {
    throw new Error(`--mode must be installed, replay or cdn, got '${mode}'`);
  }
  const out = requireOption(args, "out");
  const config = loadReadingConfig();
  if (mode !== "cdn" && !config.installedRoot) {
    throw new Error(`${mode} mode needs EF_ROOT pointing at the installed client`);
  }
  const reportPath = args.options["report"] ?? `${out.replace(/\/+$/, "")}.report.json`;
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
      replayFrom: args.options["replay-from"],
      keepStage: args.options["keep-stage"],
    });
    const full: BuildReport & Runtime = {
      ...report,
      runtime: { bun: Bun.version, peakRss: memory.stop() },
    };
    writeReport(reportPath, full);
    process.stdout.write(JSON.stringify({ out, report: reportPath, ...summary(report) }, null, 2) + "\n");
    return EXIT_OK;
  } finally {
    memory.stop();
  }
}

function summary(report: BuildReport): Record<string, unknown> {
  return {
    mode: report.mode,
    snapshot: report.manifest.snapshot,
    selected: report.manifest.selected,
    revision: report.manifest.revision,
    versions: report.versions,
    counts: report.counts,
    stage: report.stage,
    fetch: report.fetch,
    stages: report.stages,
    rssAfter: report.rssAfter,
    elapsedMs: report.elapsedMs,
  };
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

async function run(args: Arguments): Promise<number> {
  const config = loadReadingConfig();
  const memory = new MemoryWatcher();
  const out = args.options["out"];
  try {
    const checked = await checkReading(config, { repo: args.options["repo"] });
    let built: BuildReport | null = null;
    if (checked.status === "update_available") {
      if (!out) throw new Error("an update is available: pass --out to build it");
      built = await buildReading({
        mode: "cdn",
        out,
        key: config.key,
        payload: config.payload,
        producer: producerInfo(),
        revision: positiveInteger(args, "revision", 1),
        keepStage: args.options["keep-stage"],
      });
      // Publish reads the build report from this path unless told otherwise.
      writeReport(`${out.replace(/\/+$/, "")}.report.json`, {
        ...built,
        runtime: { bun: Bun.version, peakRss: memory.stop() },
      });
    }
    const combined = {
      check: checked,
      build: built ? summary(built) : null,
      runtime: { bun: Bun.version, peakRss: memory.stop() },
    };
    // A built candidate is ready to publish; nothing further is due here.
    const status = built ? "built" : checked.status;
    const report = { status, ...combined };
    writeReport(args.options["report"], report);
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return checked.status === "drift" ? EXIT_DRIFT : EXIT_OK;
  } finally {
    memory.stop();
  }
}

async function diff(args: Arguments): Promise<number> {
  const config = loadReadingConfig();
  const scopes = args.options["scopes"]?.split(",").map((s) => s.trim()).filter(Boolean);
  const report = await diffReading({
    candidate: requireOption(args, "candidate"),
    baseline: requireOption(args, "baseline"),
    repo: args.options["repo"] ?? config.repo,
    scopes,
  });
  const path = args.options["report"];
  if (path) writeReport(path, report);
  process.stdout.write(JSON.stringify(path ? { report: path, ...report } : report, null, 2) + "\n");
  return EXIT_OK;
}

async function publish(args: Arguments): Promise<number> {
  const config = loadReadingConfig();
  const report = await publishReading({
    dir: requireOption(args, "dir"),
    repo: args.options["repo"] ?? config.repo,
    execute: args.flags.has("execute"),
    revision: args.options["revision"] === undefined ? undefined : positiveInteger(args, "revision", 1),
    registerBaseline: args.flags.has("register-baseline"),
    report: args.options["report"],
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  return EXIT_OK;
}

export { EXIT_OK, EXIT_ERROR, EXIT_DRIFT, EXIT_UPDATE };
