/**
 * TypeScript bridge to the restricted local Python `tex-adapter`
 * (`tools/tex-adapter/decode_and_encode.py`).
 *
 * Security boundaries:
 * - Spawns Python with a strictly scrubbed minimal environment (`PATH`, `HOME`,
 *   `TMPDIR`, `LANG`, `LC_ALL` only) — never forwards secrets or tokens.
 * - Enforces per-batch wall-clock timeout with `SIGKILL`.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ArtworkEncoderMeta } from "./contract.js";

export type TexAdapterErrorCode =
  | "external_dependency"
  | "sprite_atlas"
  | "split_alpha"
  | "asset_not_found"
  | "decode_error"
  | "timeout"
  | "adapter_crash";

export interface TexAdapterJob {
  id: string;
  unityfsPath: string;
  assetPath: string;
}

export interface TexAdapterVariantFile {
  mime: "image/webp" | "image/png";
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  hasAlpha: boolean;
  filePath: string;
}

export type TexAdapterJobResult =
  | {
      id: string;
      ok: true;
      source: { width: number; height: number; hasAlpha: boolean; textureFormat: string };
      variants: {
        preview: TexAdapterVariantFile;
        large: TexAdapterVariantFile;
        original: TexAdapterVariantFile;
      };
    }
  | { id: string; ok: false; errorCode: TexAdapterErrorCode; error: string };

export interface TexAdapterOptions {
  pythonPath?: string;
  scriptPath?: string;
  timeoutMs?: number;
  batchSize?: number;
  concurrency?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_BATCH_SIZE = 32;
const DEFAULT_CONCURRENCY = 4;
const SCRUBBED_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"] as const;

const VALID_ERROR_CODES: ReadonlySet<string> = new Set<TexAdapterErrorCode>([
  "external_dependency",
  "sprite_atlas",
  "split_alpha",
  "asset_not_found",
  "decode_error",
  "timeout",
  "adapter_crash",
]);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_SCRIPT_PATH = path.join(REPO_ROOT, "tools", "tex-adapter", "decode_and_encode.py");

const FALLBACK_ENCODER_META: ArtworkEncoderMeta = {
  adapter: "efdp-tex-adapter/1",
  runtime: "unknown",
  unitypy: "unknown",
  texture2ddecoder: "unknown",
  pillow: "unknown",
  libwebp: "unknown",
  colorSpace: "sRGB",
  stripMetadata: true,
  resample: "lanczos",
  rounding: "round-half-to-even",
  variants: {
    preview: { maxEdge: 256, format: "webp", quality: 85, method: 4, alphaQuality: 100 },
    large: { maxEdge: 1024, format: "webp", quality: 85, method: 4, alphaQuality: 100 },
    original: { maxEdge: null, format: "png", compressLevel: 6, optimize: false },
  },
};

export function resolveAdapterPython(override?: string): string {
  if (override && override.trim().length > 0) return override.trim();
  const fromEnv = process.env.EFDP_TEX_ADAPTER_PYTHON;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
  return path.join(REPO_ROOT, "tools", "tex-adapter", ".venv", "bin", "python");
}

function resolveAdapterScript(override?: string): string {
  return override && override.trim().length > 0 ? override.trim() : DEFAULT_SCRIPT_PATH;
}

function buildScrubbedEnv(): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of SCRUBBED_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string") clean[key] = val;
  }
  return clean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEncoderMeta(value: unknown): value is ArtworkEncoderMeta {
  if (!isRecord(value) || !isRecord(value.variants)) return false;
  return (
    typeof value.adapter === "string" &&
    typeof value.runtime === "string" &&
    typeof value.unitypy === "string" &&
    typeof value.texture2ddecoder === "string" &&
    typeof value.pillow === "string" &&
    typeof value.libwebp === "string" &&
    value.colorSpace === "sRGB" &&
    value.stripMetadata === true &&
    typeof value.resample === "string" &&
    typeof value.rounding === "string" &&
    isRecord(value.variants.preview) &&
    isRecord(value.variants.large) &&
    isRecord(value.variants.original)
  );
}

function isVariantFile(value: unknown): value is TexAdapterVariantFile {
  return (
    isRecord(value) &&
    (value.mime === "image/webp" || value.mime === "image/png") &&
    typeof value.width === "number" &&
    typeof value.height === "number" &&
    typeof value.bytes === "number" &&
    typeof value.sha256 === "string" &&
    typeof value.hasAlpha === "boolean" &&
    typeof value.filePath === "string"
  );
}

function parseJobResult(raw: unknown): TexAdapterJobResult | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.ok !== "boolean") {
    return null;
  }
  if (raw.ok) {
    if (!isRecord(raw.source) || !isRecord(raw.variants)) return null;
    const { source: s, variants: v } = raw;
    if (
      typeof s.width !== "number" ||
      typeof s.height !== "number" ||
      typeof s.hasAlpha !== "boolean" ||
      typeof s.textureFormat !== "string" ||
      !isVariantFile(v.preview) ||
      !isVariantFile(v.large) ||
      !isVariantFile(v.original)
    ) {
      return null;
    }
    return {
      id: raw.id,
      ok: true,
      source: {
        width: s.width,
        height: s.height,
        hasAlpha: s.hasAlpha,
        textureFormat: s.textureFormat,
      },
      variants: { preview: v.preview, large: v.large, original: v.original },
    };
  }
  const errorCode: TexAdapterErrorCode =
    typeof raw.errorCode === "string" && VALID_ERROR_CODES.has(raw.errorCode)
      ? (raw.errorCode as TexAdapterErrorCode)
      : "adapter_crash";
  const error = typeof raw.error === "string" ? raw.error : "Unknown adapter error";
  return { id: raw.id, ok: false, errorCode, error };
}

interface SpawnOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

async function spawnPython(
  pythonPath: string,
  scriptPath: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<SpawnOutcome> {
  const proc = Bun.spawn([pythonPath, scriptPath, ...args], {
    env: buildScrubbedEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeTexAdapterEncoder(
  options?: TexAdapterOptions,
): Promise<ArtworkEncoderMeta> {
  const pythonPath = resolveAdapterPython(options?.pythonPath);
  const scriptPath = resolveAdapterScript(options?.scriptPath);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid tex-adapter timeoutMs: ${timeoutMs}`);
  }

  const outcome = await spawnPython(pythonPath, scriptPath, ["--info"], timeoutMs);
  if (outcome.timedOut) {
    throw new Error(`tex-adapter --info timed out after ${timeoutMs}ms`);
  }
  if (outcome.exitCode !== 0) {
    const detail = outcome.stderr.trim() || outcome.stdout.trim();
    throw new Error(`tex-adapter --info exited with code ${outcome.exitCode}: ${detail}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.stdout);
  } catch (err) {
    throw new Error(`tex-adapter --info returned invalid JSON: ${String(err)}`);
  }
  if (!isRecord(parsed) || !isEncoderMeta(parsed.encoder)) {
    throw new Error("tex-adapter --info returned invalid ArtworkEncoderMeta");
  }
  return parsed.encoder;
}

function failChunk(
  chunk: ReadonlyArray<TexAdapterJob>,
  errorCode: TexAdapterErrorCode,
  error: string,
): { encoder: null; results: TexAdapterJobResult[] } {
  return {
    encoder: null,
    results: chunk.map((job) => ({ id: job.id, ok: false, errorCode, error })),
  };
}

async function executeChunk(
  chunk: ReadonlyArray<TexAdapterJob>,
  chunkIndex: number,
  outDir: string,
  tempDir: string,
  pythonPath: string,
  scriptPath: string,
  timeoutMs: number,
): Promise<{ encoder: ArtworkEncoderMeta | null; results: TexAdapterJobResult[] }> {
  const requestPath = path.join(tempDir, `batch-${chunkIndex}.json`);
  await writeFile(
    requestPath,
    JSON.stringify({ outDir: path.resolve(outDir), jobs: chunk }),
    "utf8",
  );

  let outcome: SpawnOutcome;
  try {
    outcome = await spawnPython(pythonPath, scriptPath, ["--batch", requestPath], timeoutMs);
  } catch (err) {
    return failChunk(chunk, "adapter_crash", `Failed to spawn tex-adapter: ${String(err)}`);
  }

  if (outcome.timedOut) {
    return failChunk(chunk, "timeout", `tex-adapter batch timed out after ${timeoutMs}ms`);
  }
  if (outcome.exitCode !== 0) {
    const detail = outcome.stderr.trim() || `exit code ${outcome.exitCode}`;
    return failChunk(chunk, "adapter_crash", `tex-adapter crashed: ${detail}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.stdout);
  } catch (err) {
    return failChunk(chunk, "adapter_crash", `tex-adapter returned invalid JSON: ${String(err)}`);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
    return failChunk(chunk, "adapter_crash", "tex-adapter response missing results array");
  }

  const encoder = isEncoderMeta(parsed.encoder) ? parsed.encoder : null;
  const byId = new Map<string, TexAdapterJobResult[]>();
  for (const rawItem of parsed.results) {
    const item = parseJobResult(rawItem);
    if (!item) continue;
    const queue = byId.get(item.id);
    if (queue) queue.push(item);
    else byId.set(item.id, [item]);
  }

  const ordered = chunk.map<TexAdapterJobResult>((job) => {
    const next = byId.get(job.id)?.shift();
    return (
      next ?? {
        id: job.id,
        ok: false,
        errorCode: "adapter_crash",
        error: `tex-adapter omitted result for job ${job.id}`,
      }
    );
  });
  return { encoder, results: ordered };
}

export async function runTexAdapterBatch(
  jobs: ReadonlyArray<TexAdapterJob>,
  outDir: string,
  options?: TexAdapterOptions,
): Promise<{ encoder: ArtworkEncoderMeta; results: TexAdapterJobResult[] }> {
  const pythonPath = resolveAdapterPython(options?.pythonPath);
  const scriptPath = resolveAdapterScript(options?.scriptPath);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const batchSize = options?.batchSize ?? DEFAULT_BATCH_SIZE;
  const concurrency = options?.concurrency ?? DEFAULT_CONCURRENCY;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid tex-adapter timeoutMs: ${timeoutMs}`);
  }
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`Invalid tex-adapter batchSize: ${batchSize}`);
  }
  if (!Number.isInteger(concurrency) || concurrency <= 0) {
    throw new Error(`Invalid tex-adapter concurrency: ${concurrency}`);
  }

  if (jobs.length === 0) {
    const encoder = await probeTexAdapterEncoder(options);
    return { encoder, results: [] };
  }

  await mkdir(outDir, { recursive: true });
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "efdp-tex-batch-"));

  try {
    const chunks: Array<{ start: number; index: number; jobs: TexAdapterJob[] }> = [];
    for (let i = 0; i < jobs.length; i += batchSize) {
      chunks.push({ start: i, index: chunks.length, jobs: jobs.slice(i, i + batchSize) });
    }

    const combined = new Array<TexAdapterJobResult>(jobs.length);
    let capturedEncoder: ArtworkEncoderMeta | null = null;
    let cursor = 0;

    const workers = Array.from({ length: Math.min(concurrency, chunks.length) }, async () => {
      while (true) {
        const entry = chunks[cursor++];
        if (!entry) return;
        const out = await executeChunk(
          entry.jobs,
          entry.index,
          outDir,
          tempDir,
          pythonPath,
          scriptPath,
          timeoutMs,
        );
        if (out.encoder && !capturedEncoder) capturedEncoder = out.encoder;
        for (let offset = 0; offset < out.results.length; offset += 1) {
          const item = out.results[offset];
          if (item) combined[entry.start + offset] = item;
        }
      }
    });

    await Promise.all(workers);
    return { encoder: capturedEncoder ?? FALLBACK_ENCODER_META, results: combined };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
