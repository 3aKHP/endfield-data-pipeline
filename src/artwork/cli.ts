/**
 * `efdp artwork ...` — build, verify, compact, and publish `efdp-artwork/v1` releases.
 */
import { DEFAULT_REPO } from "../config.js";
import { parseArguments, requireOption, type Arguments } from "../reading/config.js";
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK, EXIT_UPDATE } from "../reading/exit.js";
import { buildArtworkPackage, compactArtworkPackage } from "./build.js";
import { writePrivateJsonReport } from "./buildCommon.js";
import { checkArtwork } from "./check.js";
import type { ArtworkVersions } from "./contract.js";
import { publishArtworkRelease, verifyLocalArtworkDir } from "./publish.js";
import { runArtworkPipeline } from "./run.js";

const USAGE = `Usage: efdp artwork <command> [options]

Commands:
  check    Check upstream CDN catalogs/rules/eligibility/encoder against newest artwork-* Release
             [--repo <owner/name>]          release repository (default ${DEFAULT_REPO})
             [--eligibility <file>]         override config/artwork-eligibility.json
             [--report <file>]              optional path to write check JSON
             Exit codes: 0 up_to_date, 10 update_available, 2 drift, 1 error.
  run      Check upstream and incrementally build a CDN artwork candidate when needed
             --out <dir>                    new output directory (must not exist when building)
             [--repo <owner/name>]          release repository (default ${DEFAULT_REPO})
             [--stage <dir>]                staging directory (default <out>.stage)
             [--keep-stage]                 keep staged VFS slices after run
             [--revision <N>]               higher revision for confirmed same-version content_revision
             [--eligibility <file>]         override config/artwork-eligibility.json
             [--report <file>]              optional path to write run.json summary
             [--build-report <file>]        path to write bound build-report.json (default <out>.build-report.json)
             [--approve-removed <ids>]      comma-separated or repeatable approved removed artwork IDs
             [--no-reuse-decode]            disable skipping decode of unchanged baseline .ab bundles
  build    Build an artwork package offline from a read-only StreamingAssets VFS root
             --out <dir>                    new output directory (must not exist)
             --vfs-root <dir>               StreamingAssets root (default EF_ROOT)
             --res <version>                versions.res (e.g. initial_12641590-7_main_12641590-7)
             --game <ver>                   versions.game (default "1.7")
             --launcher <ver>               versions.launcher (default "1.7.2")
             --main <ver>                   versions.main (derived from --res if omitted)
             --initial <ver>                versions.initial (derived from --res if omitted)
             --revision <N>                 revision number (default 1)
             --publish-kind <kind>          new_version | content_revision (default new_version)
             --baseline-dir <dir>           optional local baseline for part reuse & diff
             --reading-snapshot <sha256>    optional paired reading snapshot SHA-256
             --eligibility <file>           override config/artwork-eligibility.json
             --report <file>                write bound build report (0600)
             [--approve-removed <ids>]      comma-separated or repeatable approved removed artwork IDs
             [--no-reuse-decode]            force decoding all artworks even if baseline matches
  verify   Verify manifest, index.gz, coverage, cross-file invariants, and new part ZIPs
             --dir <dir>                    artwork package directory to verify
  compact  Pure compaction from a baseline into fresh STORE ZIPs (same generation)
             --baseline-dir <dir>           baseline release directory
             --parts-dirs <d1,d2>           comma-separated dirs to locate reused historical parts
             --out <dir>                    new output directory
             --revision <N>                 higher revision number (> baseline)
             [--report <file>]              write bound build report (0600)
  publish  Publish a verified artwork package (dry-run unless --execute)
             --dir <dir>                    artwork package directory
             [--execute]                    perform 3-stage release (draft -> prerelease -> regular)
             [--build-report <file>]        bound build report JSON (required with --execute)
             [--acceptance <file>]          bound acceptance report JSON (required with --execute)
             [--require-acceptance]         require --acceptance on dry-run as well
             [--approve-removed <ids>]      comma-separated or repeatable approved removed artwork IDs
             [--revision <N>]               explicit revision for content_revision/compaction
             [--register-baseline]          required for the initial r1 release
             [--repo <owner/name>]          release repository (default ${DEFAULT_REPO})

Exit codes: 0 ok, 2 review-required gate halt / drift, 10 update_available (check), 1 error.`;

const ARTWORK_VALUE_OPTIONS = new Set([
  "out",
  "vfs-root",
  "res",
  "game",
  "launcher",
  "main",
  "initial",
  "revision",
  "publish-kind",
  "baseline-dir",
  "reading-snapshot",
  "eligibility",
  "report",
  "build-report",
  "stage",
  "dir",
  "parts-dirs",
  "repo",
  "acceptance",
]);

function parsePositiveInt(raw: string | undefined, name: string, fallback?: number): number {
  if (raw === undefined) {
    if (fallback !== undefined) return fallback;
    throw new Error(`missing --${name}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return n;
}

function parseBuildPublishKind(raw: string | undefined): "new_version" | "content_revision" {
  const value = raw ?? "new_version";
  if (value === "new_version" || value === "content_revision") {
    return value;
  }
  if (value === "compaction") {
    throw new Error(
      '--publish-kind "compaction" is forbidden on "efdp artwork build"; use "efdp artwork compact" instead',
    );
  }
  throw new Error(`invalid --publish-kind "${value}"; expected "new_version" or "content_revision"`);
}

function extractRepeatableCsvOption(
  argv: readonly string[],
  name: string,
): { values: string[]; remaining: string[] } {
  const flag = `--${name}`;
  const prefix = `${flag}=`;
  const values: string[] = [];
  const remaining: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === flag) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
      }
      const parts = next.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length === 0) throw new Error(`${flag} requires at least one artwork ID`);
      values.push(...parts);
      i++;
      continue;
    }
    if (arg.startsWith(prefix)) {
      const raw = arg.slice(prefix.length);
      const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length === 0) throw new Error(`${flag} requires at least one artwork ID`);
      values.push(...parts);
      continue;
    }
    remaining.push(arg);
  }
  return { values, remaining };
}

function deriveVersions(args: Arguments): ArtworkVersions {
  const res = requireOption(args, "res");
  const initialMatch = /initial_([^_]+)/.exec(res);
  const mainMatch = /main_([^_]+)/.exec(res);
  return {
    launcher: args.options.launcher ?? "1.7.2",
    game: args.options.game ?? "1.7",
    res,
    initial: args.options.initial ?? initialMatch?.[1] ?? res,
    main: args.options.main ?? mainMatch?.[1] ?? res,
  };
}

export async function runArtworkCli(argv: readonly string[]): Promise<number> {
  let args: Arguments;
  let approvedRemoved: string[];
  try {
    const extracted = extractRepeatableCsvOption(argv, "approve-removed");
    approvedRemoved = extracted.values;
    args = parseArguments(extracted.remaining, ARTWORK_VALUE_OPTIONS);
  } catch (err) {
    process.stderr.write(`efdp artwork: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_ERROR;
  }

  const cmd = args.positionals[0];
  if (!cmd || cmd === "help" || args.flags.has("help")) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT_OK;
  }

  try {
    switch (cmd) {
      case "check": {
        const repo = args.options.repo ?? process.env.EFDP_REPO ?? DEFAULT_REPO;
        const { report } = await checkArtwork({
          repo,
          eligibilityPath: args.options.eligibility,
        });
        if (args.options.report) {
          writePrivateJsonReport(args.options.report, report);
        }
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        if (report.status === "update_available") return EXIT_UPDATE;
        return report.status === "drift" ? EXIT_DRIFT : EXIT_OK;
      }

      case "run": {
        const outDir = requireOption(args, "out");
        const repo = args.options.repo ?? process.env.EFDP_REPO ?? DEFAULT_REPO;
        const revision =
          args.options.revision !== undefined
            ? parsePositiveInt(args.options.revision, "revision")
            : undefined;
        const runReport = await runArtworkPipeline({
          outDir,
          repo,
          stageDir: args.options.stage,
          keepStage: args.flags.has("keep-stage"),
          revision,
          eligibilityPath: args.options.eligibility,
          reportPath: args.options.report,
          buildReportPath: args.options["build-report"],
          approvedRemovedIds: approvedRemoved.length > 0 ? new Set(approvedRemoved) : undefined,
          noReuseDecode: args.flags.has("no-reuse-decode"),
        });
        process.stdout.write(`${JSON.stringify(runReport, null, 2)}\n`);
        return runReport.exitCode;
      }

      case "build": {
        const outDir = requireOption(args, "out");
        const vfsRoot = args.options["vfs-root"] ?? process.env.EF_ROOT;
        if (!vfsRoot) throw new Error("missing --vfs-root or EF_ROOT");
        const publishKind = parseBuildPublishKind(args.options["publish-kind"]);
        const reportPath = args.options.report;
        const { report } = await buildArtworkPackage({
          vfsRoot,
          outDir,
          versions: deriveVersions(args),
          revision: parsePositiveInt(args.options.revision, "revision", 1),
          publishKind,
          baselineDir: args.options["baseline-dir"],
          readingSnapshot: args.options["reading-snapshot"] ?? null,
          eligibilityPath: args.options.eligibility,
          reportPath,
          approvedRemovedIds: approvedRemoved.length > 0 ? new Set(approvedRemoved) : undefined,
          reuseDecodedFromBaseline: !args.flags.has("no-reuse-decode"),
        });
        // B7: Emit ONLY an aggregate public summary to stdout (never private diagnostics).
        const publicSummary = {
          tag: report.tag,
          generation: report.generation,
          manifestSha256: report.manifestSha256,
          outDir,
          totals: report.totals,
          skippedSummary: report.skippedSummary,
          gate: {
            ok: report.gate.ok,
            exitCode: report.gate.exitCode,
          },
          reportWritten: Boolean(reportPath),
        };
        process.stdout.write(`${JSON.stringify(publicSummary, null, 2)}\n`);
        return report.gate.exitCode;
      }

      case "verify": {
        const dir = requireOption(args, "dir");
        const verified = verifyLocalArtworkDir(dir);
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: true,
              tag: verified.tag,
              generation: verified.manifest.generation,
              manifestSha256: verified.manifestSha256,
              artworks: verified.coverage.totals.artworks,
              newParts: verified.coverage.totals.newParts,
              reusedParts: verified.coverage.totals.reusedParts,
            },
            null,
            2,
          )}\n`,
        );
        return EXIT_OK;
      }

      case "compact": {
        const baselineDir = requireOption(args, "baseline-dir");
        const outDir = requireOption(args, "out");
        const revision = parsePositiveInt(args.options.revision, "revision");
        const partsDirs = args.options["parts-dirs"]
          ? args.options["parts-dirs"].split(",").map((s) => s.trim()).filter(Boolean)
          : [baselineDir];
        const reportPath = args.options.report;
        const packed = compactArtworkPackage({
          baselineDir,
          partSearchDirs: partsDirs,
          outDir,
          revision,
          reportPath,
        });
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: packed.gate.ok,
              exitCode: packed.gate.exitCode,
              tag: packed.tag,
              generation: packed.manifest.generation,
              manifestSha256: packed.manifestSha256,
              newParts: packed.coverage.totals.newParts,
              reportWritten: Boolean(reportPath),
            },
            null,
            2,
          )}\n`,
        );
        return packed.gate.exitCode;
      }

      case "publish": {
        const dir = requireOption(args, "dir");
        const repo = args.options.repo ?? process.env.EFDP_REPO ?? DEFAULT_REPO;
        const revision =
          args.options.revision !== undefined
            ? parsePositiveInt(args.options.revision, "revision")
            : undefined;
        const result = await publishArtworkRelease({
          dir,
          repo,
          execute: args.flags.has("execute"),
          revision,
          registerBaseline: args.flags.has("register-baseline"),
          approvedRemovedIds: approvedRemoved.length > 0 ? new Set(approvedRemoved) : undefined,
          buildReportPath: args.options["build-report"],
          acceptanceReportPath: args.options.acceptance,
          requireAcceptance: args.flags.has("require-acceptance"),
        });
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return result.exitCode;
      }

      default:
        process.stderr.write(`efdp artwork: unknown command "${cmd}"\n`);
        return EXIT_ERROR;
    }
  } catch (err) {
    process.stderr.write(`efdp artwork: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_ERROR;
  }
}
