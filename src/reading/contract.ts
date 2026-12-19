/**
 * Text snapshot contract `efdp-reading/v1`.
 *
 * Single source for the vocabulary that the pipeline and every consumer share:
 * file names, size limits, identity derivation, tags and manifest validation.
 * Change it together with `docs/reading-contract.md` and the shared fixture.
 */
import { createHash } from "node:crypto";
import { sanitizeTagSegment } from "../config.js";

export const READING_SCHEMA = "efdp-reading/v1";
/** Extraction rule revision this code implements. Bump whenever a change alters what a database contains or how it is structured. */
export const RULES = 2;
/** Rule revisions this code can build and verify. */
export const SUPPORTED_RULES: readonly number[] = [2];
export const READING_REGION = "CN";
export const READING_MANIFEST_NAME = "endfield.sqlite.manifest.json";
export const READING_COVERAGE_NAME = "endfield.sqlite.coverage.json";
export const READING_GZIP_NAME = "endfield.sqlite.gz";
export const READING_DATABASE_NAME = "endfield.sqlite";
/** The three release assets, in manifest order. */
export const READING_ASSETS = [
  READING_MANIFEST_NAME,
  READING_COVERAGE_NAME,
  READING_GZIP_NAME,
] as const;
export const READING_TAG_PREFIX = "reading-";
/** Inclusive size limits, in bytes. */
export const READING_COVERAGE_MAX_BYTES = 2 ** 20;
export const READING_GZIP_MAX_BYTES = 2 ** 30;
export const READING_DATABASE_MAX_BYTES = 2 ** 32;
export const READING_USER_VERSION = 1;
/** Insertion order of the language tables; every one must be present in a snapshot. */
export const READING_LANGUAGES = [
  "CN",
  "TC",
  "EN",
  "JP",
  "KR",
  "RU",
  "MX",
  "BR",
  "DE",
  "FR",
  "VN",
  "TH",
  "ID",
  "IT",
] as const;
export type ReadingLanguage = (typeof READING_LANGUAGES)[number];
/** Tables whose row counts the coverage statistics record. */
export const READING_COUNT_TABLES = [
  "missions",
  "graph",
  "tracks",
  "sns",
  "origin",
  "resources",
  "words",
] as const;
export type ReadingCountTable = (typeof READING_COUNT_TABLES)[number];
/** Every table a snapshot must contain. */
export const READING_TABLES = [
  "snapshot",
  "words",
  "origin",
  "missions",
  "links",
  "sns",
  "graph",
  "script",
  "tracks",
  "resources",
  "provenance",
] as const;
/** Resources a reader needs beyond the text tables. */
export const READING_REQUIRED_RESOURCES = [
  "levels",
  "tables/CharacterTable.json",
  "RichContentTable.json",
  "prts/PrtsAllItem.json",
  "wiki/WikiEntryDataTable.json",
] as const;

const SHA256 = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const VERSION_KEYS = ["launcher", "game", "res", "main", "initial"] as const;
export type ReadingVersions = Record<(typeof VERSION_KEYS)[number], string>;

export class ReadingContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadingContractError";
  }
}

export interface ReadingAsset {
  bytes: number;
  sha256: string;
}

/** One logical resource the build reads, identified by its catalog entry. */
export interface SelectedEntry {
  group: string;
  name: string;
  md5: string;
  length: number;
}

/** What the snapshot identity is derived from. */
export interface ReadingIdentity {
  rules: number;
  region: string;
  selected: string;
}

export interface ReadingManifest {
  schema: string;
  rules: number;
  region: string;
  /** Validated by `readingVersions`. Typed loosely so manifests compare as plain data. */
  versions: Record<string, string>;
  inputs: {
    selected: string;
    indexes: Record<string, string>;
  };
  revision: number;
  snapshot: string;
  producer: { name: string; version: string; commit: string | null };
  database: ReadingAsset;
  gzip: ReadingAsset;
  coverage: ReadingAsset;
}

export interface ReadingCoverage {
  schema: string;
  snapshot: string;
  rules: number;
  region: string;
  selected: string;
  counts: Record<ReadingCountTable, number>;
  locales: Array<{ lang: string; n: number }>;
  levels: Record<string, number>;
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** SHA-256 over the sorted `<group> <name> <md5> <length>` lines of the selected resources. */
export function selectedFingerprint(
  entries: Iterable<SelectedEntry>,
): string {
  const lines = new Set<string>();
  for (const entry of entries) {
    lines.add(
      `${entry.group} ${entry.name} ${entry.md5} ${entry.length}`,
    );
  }
  const text = [...lines].sort().join("\n");
  return sha256(text.length > 0 ? text + "\n" : "");
}

/** The generation identifier: rules and selected inputs only, never time or revision. */
export function deriveSnapshot(input: ReadingIdentity): string {
  return sha256(
    JSON.stringify([READING_SCHEMA, input.rules, input.region, input.selected]),
  );
}

export function readingTag(res: string, revision: number): string {
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new ReadingContractError(`revision must be a positive integer, got ${revision}`);
  }
  return `${READING_TAG_PREFIX}${sanitizeTagSegment(res)}-r${revision}`;
}

/** Parse a canonical `reading-<res>-r<N>` tag; anything else yields `null`. */
export function parseReadingTag(
  tag: string,
): { res: string; revision: number } | null {
  const match = /^reading-(.+)-r(\d+)$/.exec(tag);
  if (!match) return null;
  const res = match[1]!;
  const digits = match[2]!;
  const revision = Number(digits);
  if (!Number.isSafeInteger(revision) || revision < 1 || String(revision) !== digits) {
    return null;
  }
  return readingTag(res, revision) === tag ? { res, revision } : null;
}

/**
 * Numeric tuple of a resource version, compared element by element. `null`
 * marks a version that cannot be ordered against the others.
 */
export function rankResVersion(res: string): number[] | null {
  const digits = res.match(/\d+/g);
  if (!digits) return null;
  const tuple = digits.map(Number);
  return tuple.every(Number.isSafeInteger) ? tuple : null;
}

/** `-1`, `0` or `1` like `String.prototype.localeCompare`; `null` when either version is incomparable. */
export function compareResVersion(a: string, b: string): number | null {
  const x = rankResVersion(a);
  const y = rankResVersion(b);
  if (!x || !y) return null;
  const shared = Math.min(x.length, y.length);
  for (let i = 0; i < shared; i++) {
    if (x[i]! !== y[i]!) return x[i]! < y[i]! ? -1 : 1;
  }
  return Math.sign(x.length - y.length);
}

export function readingTagFor(manifest: ReadingManifest): string {
  return readingTag(manifest.versions.res!, manifest.revision);
}

/** The five version fields every manifest carries. */
export function readingVersions(manifest: ReadingManifest): ReadingVersions {
  const out = {} as ReadingVersions;
  for (const key of VERSION_KEYS) out[key] = manifest.versions[key]!;
  return out;
}

/** The identity half of a manifest. */
export function identityOf(manifest: ReadingManifest): ReadingIdentity {
  return { rules: manifest.rules, region: manifest.region, selected: manifest.inputs.selected };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(object: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(object, key)) {
    throw new ReadingContractError(`manifest is missing ${key}`);
  }
  return object[key];
}

function text(object: Record<string, unknown>, key: string): string {
  const value = field(object, key);
  if (typeof value !== "string" || value.length === 0) {
    throw new ReadingContractError(`manifest ${key} must be a non-empty string`);
  }
  return value;
}

function digest(object: Record<string, unknown>, key: string): string {
  const value = text(object, key);
  if (!SHA256.test(value)) {
    throw new ReadingContractError(`manifest ${key} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function positiveInteger(object: Record<string, unknown>, key: string): number {
  const value = field(object, key);
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new ReadingContractError(`manifest ${key} must be a positive integer`);
  }
  return value as number;
}

function asset(
  manifest: Record<string, unknown>,
  key: "database" | "gzip" | "coverage",
  limit: number,
): ReadingAsset {
  const value = field(manifest, key);
  if (!isRecord(value)) {
    throw new ReadingContractError(`manifest ${key} must be an object`);
  }
  const bytes = field(value, "bytes");
  if (!Number.isSafeInteger(bytes) || (bytes as number) < 1 || (bytes as number) > limit) {
    throw new ReadingContractError(
      `manifest ${key}.bytes must be between 1 and ${limit}, got ${String(bytes)}`,
    );
  }
  return { bytes: bytes as number, sha256: digest(value, "sha256") };
}

/** Validate a manifest. Throws `ReadingContractError` for anything this code cannot trust. */
export function parseManifest(input: unknown): ReadingManifest {
  if (!isRecord(input)) {
    throw new ReadingContractError("manifest must be an object");
  }
  if (input.schema !== READING_SCHEMA) {
    throw new ReadingContractError(
      `unsupported manifest schema ${JSON.stringify(input.schema)}`,
    );
  }
  const rules = positiveInteger(input, "rules");
  if (!SUPPORTED_RULES.includes(rules)) {
    throw new ReadingContractError(`unsupported manifest rules ${rules}`);
  }
  const region = text(input, "region");
  if (region !== READING_REGION) {
    throw new ReadingContractError(`unsupported manifest region ${region}`);
  }
  const rawVersions = field(input, "versions");
  if (!isRecord(rawVersions)) {
    throw new ReadingContractError("manifest versions must be an object");
  }
  const versions = Object.fromEntries(
    VERSION_KEYS.map((key) => [key, text(rawVersions, key)]),
  ) as ReadingVersions;
  const rawInputs = field(input, "inputs");
  if (!isRecord(rawInputs)) {
    throw new ReadingContractError("manifest inputs must be an object");
  }
  const selected = digest(rawInputs, "selected");
  const rawIndexes = field(rawInputs, "indexes");
  if (!isRecord(rawIndexes) || Object.keys(rawIndexes).length === 0) {
    throw new ReadingContractError("manifest inputs.indexes must be a non-empty object");
  }
  const indexes: Record<string, string> = {};
  for (const [group, value] of Object.entries(rawIndexes)) {
    if (typeof value !== "string" || !SHA256.test(value)) {
      throw new ReadingContractError(
        `manifest inputs.indexes.${group} must be a lowercase SHA-256 digest`,
      );
    }
    indexes[group] = value;
  }
  const revision = positiveInteger(input, "revision");
  const snapshot = digest(input, "snapshot");
  const rawProducer = field(input, "producer");
  if (!isRecord(rawProducer)) {
    throw new ReadingContractError("manifest producer must be an object");
  }
  const commit = field(rawProducer, "commit");
  if (commit !== null && (typeof commit !== "string" || !COMMIT.test(commit))) {
    throw new ReadingContractError("manifest producer.commit must be a full commit hash or null");
  }
  if (deriveSnapshot({ rules, region, selected }) !== snapshot) {
    throw new ReadingContractError("manifest snapshot does not follow from its rules and selected inputs");
  }
  return {
    schema: READING_SCHEMA,
    rules,
    region,
    versions,
    inputs: { selected, indexes },
    revision,
    snapshot,
    producer: {
      name: text(rawProducer, "name"),
      version: text(rawProducer, "version"),
      commit: commit as string | null,
    },
    database: asset(input, "database", READING_DATABASE_MAX_BYTES),
    gzip: asset(input, "gzip", READING_GZIP_MAX_BYTES),
    coverage: asset(input, "coverage", READING_COVERAGE_MAX_BYTES),
  };
}

/** Validate the coverage statistics. Identity fields are checked against the manifest by the caller. */
export function parseCoverage(input: unknown): ReadingCoverage {
  if (!isRecord(input)) {
    throw new ReadingContractError("coverage must be an object");
  }
  if (input.schema !== READING_SCHEMA) {
    throw new ReadingContractError(`unsupported coverage schema ${JSON.stringify(input.schema)}`);
  }
  const rawCounts = field(input, "counts");
  if (!isRecord(rawCounts)) {
    throw new ReadingContractError("coverage counts must be an object");
  }
  const counts = Object.fromEntries(
    READING_COUNT_TABLES.map((table) => {
      const value = field(rawCounts, table);
      if (!Number.isSafeInteger(value) || (value as number) < 0) {
        throw new ReadingContractError(`coverage counts.${table} must be a non-negative integer`);
      }
      return [table, value as number];
    }),
  ) as Record<ReadingCountTable, number>;
  const rawLocales = field(input, "locales");
  if (!Array.isArray(rawLocales)) {
    throw new ReadingContractError("coverage locales must be an array");
  }
  const locales = rawLocales.map((entry) => {
    if (!isRecord(entry) || typeof entry.lang !== "string") {
      throw new ReadingContractError("coverage locales entries must name a language");
    }
    if (!Number.isSafeInteger(entry.n) || (entry.n as number) < 0) {
      throw new ReadingContractError(`coverage locales.${entry.lang} must count rows`);
    }
    return { lang: entry.lang, n: entry.n as number };
  });
  const levels = field(input, "levels");
  if (!isRecord(levels)) {
    throw new ReadingContractError("coverage levels must be an object");
  }
  for (const [key, value] of Object.entries(levels)) {
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
      throw new ReadingContractError(`coverage levels.${key} must be a non-negative integer`);
    }
  }
  return {
    schema: READING_SCHEMA,
    snapshot: digest(input, "snapshot"),
    rules: positiveInteger(input, "rules"),
    region: text(input, "region"),
    selected: digest(input, "selected"),
    counts,
    locales,
    levels: levels as Record<string, number>,
  };
}
