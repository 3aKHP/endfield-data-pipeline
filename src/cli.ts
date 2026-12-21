#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_REPO,
  loadVfsKeyFromEnv,
  resolveWorkdir,
} from "./config.js";
import { runBuildStory } from "./pipeline/buildStory.js";
import { runCheck } from "./pipeline/check.js";
import { runFetchAndExtract } from "./pipeline/fetchExtract.js";
import { restoreBaselineFromRelease, runMerge } from "./pipeline/merge.js";
import { runPackage } from "./pipeline/package.js";
import { runPublish } from "./pipeline/publish.js";
import type { CheckState, DatasetsConfig, ProbesConfig } from "./pipeline/types.js";
import { runValidate } from "./pipeline/validate.js";
import { runArtworkCli } from "./artwork/cli.js";
import { runReadingCli } from "./reading/cli.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

async function loadConfigs(): Promise<{
  datasets: DatasetsConfig;
  probes: ProbesConfig;
}> {
  const datasets = JSON.parse(
    await readFile(join(REPO_ROOT, "config/datasets.json"), "utf-8"),
  ) as DatasetsConfig;
  const probes = JSON.parse(
    await readFile(join(REPO_ROOT, "config/probes.json"), "utf-8"),
  ) as ProbesConfig;
  return { datasets, probes };
}

function parseCliArgs(argv: string[]): {
  command: string;
  workdir: string;
  repo: string;
  force: boolean;
  execute: boolean;
  noBaseline: boolean;
  revision: number;
  markLatest: boolean;
} {
  let workdir = "work";
  let repo = process.env.EFDP_REPO ?? DEFAULT_REPO;
  let force = false;
  let execute = false;
  let noBaseline = false;
  let revision = 1;
  let markLatest = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--workdir" && argv[i + 1]) {
      workdir = argv[++i]!;
    } else if (arg === "--repo" && argv[i + 1]) {
      repo = argv[++i]!;
    } else if (arg === "--revision" && argv[i + 1]) {
      revision = Number.parseInt(argv[++i]!, 10);
      if (!Number.isInteger(revision) || revision < 1) {
        throw new Error("--revision must be a positive integer");
      }
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--execute") {
      execute = true;
    } else if (arg === "--no-baseline") {
      noBaseline = true;
    } else if (arg === "--latest") {
      markLatest = true;
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  return {
    command: positional[0] ?? "help",
    workdir,
    repo,
    force,
    execute,
    noBaseline,
    revision,
    markLatest,
  };
}

async function readSavedState(stateFile: string): Promise<CheckState> {
  if (!existsSync(stateFile)) {
    throw new Error(`Missing check state (${stateFile}); run 'efdp check' first.`);
  }
  return JSON.parse(await readFile(stateFile, "utf-8")) as CheckState;
}

async function main(): Promise<void> {
  // Text snapshots and artwork releases have their own command trees and exit codes.
  if (process.argv[2] === "reading") {
    process.exitCode = await runReadingCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "artwork") {
    process.exitCode = await runArtworkCli(process.argv.slice(3));
    return;
  }

  const opts = parseCliArgs(process.argv.slice(2));
  const paths = resolveWorkdir(opts.workdir);
  const { datasets, probes } = await loadConfigs();

  switch (opts.command) {
    case "check": {
      const state = await runCheck(paths, datasets, {
        repo: opts.noBaseline ? undefined : opts.repo,
      });
      console.log(JSON.stringify(state, null, 2));
      if (state.status === "content_drift") {
        console.error(
          `[check] CONTENT DRIFT detected for ${state.tag}: published=${state.latestPublishedFingerprint} vs upstream=${state.contentFingerprint}`,
        );
        process.exit(2);
      }
      return;
    }

    case "fetch": {
      const state = await readSavedState(paths.stateFile);
      const key = loadVfsKeyFromEnv();
      const res = await runFetchAndExtract(paths, state, datasets, key);
      console.log(
        `[fetch] Done: ${res.filesExtracted} files, ${(res.bytesDownloaded / 1024 / 1024).toFixed(2)} MiB downloaded.`,
      );
      return;
    }

    case "merge": {
      const state = await readSavedState(paths.stateFile);
      const baselineTag =
        !opts.noBaseline && state.latestPublishedTag
          ? state.latestPublishedTag
          : null;
      if (baselineTag) {
        await restoreBaselineFromRelease(paths, opts.repo, baselineTag);
      }
      const stats = await runMerge(paths, datasets, baselineTag);
      console.log("[merge] Done:", JSON.stringify(stats));
      return;
    }

    case "story": {
      const stats = await runBuildStory(paths);
      console.log("[story] Done:", JSON.stringify(stats));
      return;
    }

    case "validate": {
      const res = await runValidate(paths, datasets, probes);
      if (!res.ok) {
        for (const err of res.errors) {
          console.error(`[validate] FAIL: ${err}`);
        }
        process.exit(1);
      }
      console.log(
        "[validate] OK:",
        JSON.stringify({
          recordCounts: res.recordCounts,
          storySceneCount: res.storySceneCount,
        }),
      );
      return;
    }

    case "package": {
      const state = await readSavedState(paths.stateFile);
      const validation = await runValidate(paths, datasets, probes);
      if (!validation.ok) {
        for (const err of validation.errors) {
          console.error(`[package] Validation FAIL: ${err}`);
        }
        process.exit(1);
      }
      const mergeStats = {
        baselineTag: state.latestPublishedTag,
        filesMerged: Object.keys(validation.recordCounts).length,
        entriesAdded: 0,
        entriesUpdated: 0,
        entriesRetainedFromBaseline: 0,
      };
      const pkg = await runPackage(
        paths,
        state,
        datasets,
        mergeStats,
        validation.recordCounts,
        { revision: opts.revision },
      );
      console.log(
        `[package] Wrote ${pkg.assetPaths.join(", ")} and ${pkg.manifestPath}`,
      );
      return;
    }

    case "publish": {
      await runPublish(paths, opts.repo, {
        execute: opts.execute,
        markLatest: opts.markLatest || opts.revision === 1,
      });
      return;
    }

    case "run": {
      const state = await runCheck(paths, datasets, {
        repo: opts.noBaseline ? undefined : opts.repo,
      });
      console.log(
        `[run] Upstream CN ${state.clientVersion} (${state.resVersion}), status=${state.status}`,
      );
      if (state.status === "content_drift") {
        console.error(
          `[run] Halting due to content_drift on ${state.tag} (cannot be bypassed by --force).`,
        );
        process.exit(2);
      }
      if (state.status === "up_to_date" && !opts.force) {
        console.log(`[run] Already up to date (${state.tag}); short-circuiting.`);
        return;
      }

      const key = loadVfsKeyFromEnv();
      const fetchRes = await runFetchAndExtract(paths, state, datasets, key);
      console.log(
        `[run] Extracted ${fetchRes.filesExtracted} files (${(fetchRes.bytesDownloaded / 1024 / 1024).toFixed(2)} MiB).`,
      );

      const baselineTag =
        !opts.noBaseline && state.latestPublishedTag
          ? state.latestPublishedTag
          : null;
      if (baselineTag) {
        await restoreBaselineFromRelease(paths, opts.repo, baselineTag);
      }
      const mergeStats = await runMerge(paths, datasets, baselineTag);

      const storyStats = await runBuildStory(paths);
      console.log(
        `[run] Built story bundle: ${storyStats.totalScenes} scenes, ${storyStats.totalLines} lines (${JSON.stringify(storyStats.byDomain)})`,
      );

      const validation = await runValidate(paths, datasets, probes);
      if (!validation.ok) {
        for (const err of validation.errors) {
          console.error(`[run] Validation FAIL: ${err}`);
        }
        process.exit(1);
      }

      const pkg = await runPackage(
        paths,
        state,
        datasets,
        mergeStats,
        validation.recordCounts,
        { revision: opts.revision, storyStats },
      );
      console.log(
        `[run] Packaged ${pkg.manifest.assets.map((a) => `${a.name} (${(a.size / 1024 / 1024).toFixed(2)} MiB)`).join(", ")}`,
      );

      await runPublish(paths, opts.repo, {
        execute: opts.execute,
        markLatest: opts.markLatest || opts.revision === 1,
      });
      return;
    }

    default: {
      console.log(
        [
          "Usage: efdp [--workdir <dir>] [--repo <owner/repo>] [--revision <N>] [--latest] [--force] [--execute] [--no-baseline] <command>",
          "",
          "Commands:",
          "  check     Check upstream HG CN CDN version and fingerprint",
          "  fetch     Selectively fetch & decode TableCfg/i18n/Worldview/Story tables via HTTP Range",
          "  merge     Cumulative merge over latest baseline Release",
          "  story     Build Endfield-MCP compatible story/ catalog & conv files",
          "  validate  Run contract, count-floor, non-regression, and key probes",
          "  package   Build endfield-tables.zip + endfield-worldview.zip + endfield-story-CN.zip + manifest.json",
          "  publish   Publish Release (dry-run by default; pass --execute to publish)",
          "  run       Execute full pipeline end-to-end",
          "  reading   Text snapshots: build, check, diff, publish (see 'efdp reading help')",
          "  artwork   Artwork assets: build, verify, compact, publish (see 'efdp artwork help')",
        ].join("\n"),
      );
    }
  }
}

main().catch((err) => {
  console.error(`[efdp] Fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
