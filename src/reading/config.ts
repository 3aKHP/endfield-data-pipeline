/**
 * Process-level configuration for the reading commands: environment, the
 * producer identity and the arguments every command shares.
 *
 * Credentials arrive only through the environment and never reach a log: the
 * VFS key from `EFDP_VFS_KEY`, the bundle parameters from the file named by
 * `EF_BUNDLE_FILE`.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_REPO, loadVfsKeyFromEnv } from "../config.js";
import { createPayloadReader, parseBundleParams, type PayloadReader } from "./formats/bundle.js";
import type { ProducerInfo } from "./package.js";

export interface ReadingConfig {
  key: Uint8Array;
  payload: PayloadReader;
  /** Installed client root from `EF_ROOT`, when one is configured. */
  installedRoot: string | undefined;
  /** `owner/name` of the release repository. */
  repo: string;
}

export function loadReadingConfig(env: Record<string, string | undefined> = process.env): ReadingConfig {
  const bundleFile = env["EF_BUNDLE_FILE"];
  if (!bundleFile) throw new Error("Missing EF_BUNDLE_FILE (path to the bundle parameter file)");
  const payload = createPayloadReader(parseBundleParams(readFileSync(bundleFile, "utf8")));
  return {
    key: loadVfsKeyFromEnv(env),
    payload,
    installedRoot: env["EF_ROOT"],
    repo: env["EFDP_REPO"] ?? DEFAULT_REPO,
  };
}

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Name and version of this program, and the commit it was built from when known. */
export function producerInfo(env: Record<string, string | undefined> = process.env): ProducerInfo {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
    name?: string;
    version?: string;
  };
  return {
    name: pkg.name ?? "endfield-data-pipeline",
    version: pkg.version ?? "0",
    commit: env["EFDP_COMMIT"] ?? env["GITHUB_SHA"] ?? gitCommit(),
  };
}

/** Full hash of `HEAD`, or `null` outside a repository or when git is unavailable. */
function gitCommit(): string | null {
  const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: PACKAGE_ROOT,
    stdout: "pipe",
    stderr: "ignore",
  });
  if (result.exitCode !== 0) return null;
  const commit = new TextDecoder().decode(result.stdout).trim();
  return /^[a-f0-9]{40}$/.test(commit) ? commit : null;
}

export interface Arguments {
  positionals: string[];
  options: Record<string, string>;
  flags: Set<string>;
}

/** Parse `--name value`, `--name=value` and `--flag` into a small lookup. */
export function parseArguments(argv: readonly string[]): Arguments {
  const positionals: string[] = [];
  const options: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    if (equals > 0) {
      options[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      options[name] = next;
      i++;
    } else {
      flags.add(name);
    }
  }
  return { positionals, options, flags };
}

export function requireOption(args: Arguments, name: string): string {
  const value = args.options[name];
  if (!value) throw new Error(`missing --${name}`);
  return value;
}

/** Largest resident set size seen since the call, sampled twice a second. */
export class MemoryWatcher {
  private peak = 0;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor() {
    this.timer = setInterval(() => this.sample(), 500);
    this.timer.unref?.();
    this.sample();
  }

  private sample(): void {
    this.peak = Math.max(this.peak, process.memoryUsage.rss());
  }

  stop(): number {
    clearInterval(this.timer);
    this.sample();
    return this.peak;
  }
}
