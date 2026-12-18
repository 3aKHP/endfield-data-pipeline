/**
 * `efdp reading …` — build, check, diff and publish text snapshots.
 *
 * Exit codes are part of the interface the workflow relies on:
 * `0` success (for `check` and `run`: nothing to do), `10` an update is
 * available, `2` the upstream inputs drifted inside one resource version,
 * `1` any other failure.
 */
import { writeFileSync } from "node:fs";
import { buildReading, type BuildMode, type BuildReport } from "./build.js";
import { MemoryWatcher, loadReadingConfig, parseArguments, producerInfo } from "./config.js";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_DRIFT = 2;
export const EXIT_UPDATE = 10;

const USAGE = `Usage: efdp reading <command> [options]

Commands:
  build    Build one snapshot; the output directory must not exist
             --mode installed|replay|cdn   where the inputs come from
             --out <dir>                   new directory for the three assets
             --revision <N>               publication revision to record (default 1)
             --replay-from <dir>           replay only: copy ranges from this VFS root
             --keep-stage <dir>            keep the staged input in this new directory
             --report <file>               build report (default <out>.report.json)
  check    Compare the upstream catalogs with the newest published snapshot
             --report <file>
  run      check, then build when an update is available; never publishes
             --out <dir> [--revision <N>] [--report <file>]
  diff     Compare two snapshot packages
             --candidate <dir> --baseline <dir|tag> [--report <file>]
  publish  Publish a built snapshot as a draft first; dry-run unless --execute
             --dir <dir> [--execute] [--revision <N>] [--register-baseline]

Environment:
  EFDP_VFS_KEY       VFS key (64 hex characters)
  EF_BUNDLE_FILE     file holding the EF_BUNDLE_SBOX/KEY/IV/XOR parameters
  EF_ROOT            installed client StreamingAssets, for installed and replay
  EFDP_REPO          release repository (default 3aKHP/endfield-data-pipeline)`;

interface Report extends BuildReport {
  runtime: { bun: string; peakRss: number };
}

export async function runReadingCli(argv: readonly string[]): Promise<number> {
  const args = parseArguments(argv);
  const command = args.positionals[0];
  if (!command || command === "help" || args.flags.has("help")) {
    process.stdout.write(USAGE + "\n");
    return EXIT_OK;
  }
  switch (command) {
    case "build":
      return build(args);
    default:
      throw new Error(`unknown reading command ${command}; run 'efdp reading help'`);
  }
}

async function build(args: ReturnType<typeof parseArguments>): Promise<number> {
  const mode = (args.options["mode"] ?? "cdn") as BuildMode;
  if (!["installed", "replay", "cdn"].includes(mode)) {
    throw new Error(`--mode must be installed, replay or cdn, got ${mode}`);
  }
  const out = args.options["out"];
  if (!out) throw new Error("missing --out");
  const config = loadReadingConfig();
  if (mode !== "cdn" && !config.installedRoot) {
    throw new Error(`${mode} mode needs EF_ROOT pointing at the installed client`);
  }
  const revision = Number(args.options["revision"] ?? 1);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("--revision must be a positive integer");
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
      revision,
      installedRoot: config.installedRoot,
      replayFrom: args.options["replay-from"],
      keepStage: args.options["keep-stage"],
    });
    const full: Report = { ...report, runtime: { bun: Bun.version, peakRss: memory.stop() } };
    writeFileSync(reportPath, JSON.stringify(full, null, 2) + "\n", { mode: 0o600 });
    process.stdout.write(
      JSON.stringify(
        {
          out,
          report: reportPath,
          mode,
          snapshot: report.manifest.snapshot,
          selected: report.manifest.selected,
          revision: report.manifest.revision,
          versions: report.versions,
          counts: report.counts,
          stage: report.stage,
          fetch: report.fetch,
          stages: report.stages,
          elapsedMs: report.elapsedMs,
          peakRss: full.runtime.peakRss,
        },
        null,
        2,
      ) + "\n",
    );
    return EXIT_OK;
  } finally {
    memory.stop();
  }
}
