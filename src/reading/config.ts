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
const COMMIT = /^[a-f0-9]{40}$/;

/**
 * Name and version of this program, and the commit it was built from when
 * that commit reproduces the build. A tree with uncommitted changes to
 * tracked files cannot be reproduced from its commit, so it reports `null`.
 */
export function producerInfo(env: Record<string, string | undefined> = process.env): ProducerInfo {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
    name?: string;
    version?: string;
  };
  // `EFDP_COMMIT` is an operator's explicit statement; otherwise the tree is asked.
  const declared = env["EFDP_COMMIT"];
  return {
    name: pkg.name ?? "endfield-data-pipeline",
    version: pkg.version ?? "0",
    commit: declared && COMMIT.test(declared) ? declared : gitCommit(),
  };
}

/** Full hash of a clean `HEAD`, or `null` outside a repository, with a dirty tree or without git. */
function gitCommit(): string | null {
  const git = (...args: string[]): string | null => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: PACKAGE_ROOT,
      stdout: "pipe",
      stderr: "ignore",
    });
    if (result.exitCode !== 0) return null;
    return new TextDecoder().decode(result.stdout).trim();
  };
  const commit = git("rev-parse", "HEAD");
  if (!commit || !/^[a-f0-9]{40}$/.test(commit)) return null;
  return git("status", "--porcelain", "--untracked-files=no") === "" ? commit : null;
}

export interface Arguments {
  positionals: string[];
  options: Record<string, string>;
  flags: Set<string>;
}

/** Parse `--name value`, `--name=value` and `--flag` into a small lookup. */
export function parseArguments(
  argv: readonly string[],
  valueOptions?: ReadonlySet<string>,
): Arguments {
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
      const name = arg.slice(2, equals);
      const value = arg.slice(equals + 1);
      if (valueOptions?.has(name) && value.length === 0) {
        throw new Error(`--${name} requires a value`);
      }
      options[name] = value;
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (valueOptions?.has(name)) {
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`--${name} requires a value`);
      }
      options[name] = next;
      i++;
      continue;
    }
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

/** The kernel's own high-water mark of resident memory, where it exposes one. */
function highWaterMark(): number | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    const kib = /^VmHWM:\s+(\d+) kB$/m.exec(status);
    return kib ? Number(kib[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Peak resident set size of the process. The build blocks the event loop for
 * long stretches, so sampling would miss the peaks; where the kernel keeps a
 * high-water mark that is used instead, and sampling is only a fallback.
 */
export class MemoryWatcher {
  private sampled = 0;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor() {
    this.timer = setInterval(() => this.sample(), 500);
    this.timer.unref?.();
    this.sample();
  }

  private sample(): void {
    this.sampled = Math.max(this.sampled, process.memoryUsage.rss());
  }

  stop(): number {
    clearInterval(this.timer);
    this.sample();
    return Math.max(this.sampled, highWaterMark() ?? 0);
  }
}
