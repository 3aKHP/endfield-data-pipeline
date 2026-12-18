/**
 * Package a finished snapshot database into the three release assets and
 * describe them in a manifest. The same synchronous routine produces the
 * shared fixture, so both are guaranteed to be laid out identically.
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  READING_COVERAGE_NAME,
  READING_DATABASE_NAME,
  READING_GZIP_NAME,
  READING_MANIFEST_NAME,
  READING_SCHEMA,
  type ReadingAsset,
  type ReadingManifest,
  type ReadingVersions,
} from "./contract.js";
import type { StampedIdentity } from "./database.js";
import { writeTextFile } from "./fs.js";

export interface ProducerInfo {
  name: string;
  version: string;
  commit: string | null;
}

export interface PackageInput {
  identity: StampedIdentity & { snapshot: string };
  versions: ReadingVersions;
  revision: number;
  producer: ProducerInfo;
}

export function buildManifest(
  input: PackageInput,
  database: ReadingAsset,
  gzip: ReadingAsset,
  coverage: ReadingAsset,
): ReadingManifest {
  const { identity } = input;
  return {
    schema: READING_SCHEMA,
    rules: identity.rules,
    region: identity.region,
    versions: input.versions,
    inputs: { selected: identity.selected, indexes: identity.indexes },
    revision: input.revision,
    snapshot: identity.snapshot,
    producer: input.producer,
    database,
    gzip,
    coverage,
  };
}

/** Size and SHA-256 of a file, read in bounded chunks. */
export function digestFile(path: string): ReadingAsset {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(4 * 2 ** 20);
  const fd = openSync(path, "r");
  let bytes = 0;
  try {
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
      bytes += n;
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return { bytes, sha256: hash.digest("hex") };
}

/**
 * Write `endfield.sqlite.coverage.json`, `endfield.sqlite.gz` and
 * `endfield.sqlite.manifest.json` next to the database at
 * `<dir>/endfield.sqlite`. None of the three may exist yet.
 */
export function packageDatabase(
  dir: string,
  coverage: string,
  input: PackageInput,
): ReadingManifest {
  const databasePath = join(dir, READING_DATABASE_NAME);
  const coveragePath = join(dir, READING_COVERAGE_NAME);
  writeTextFile(coveragePath, coverage);
  // The database is held in memory while it compresses; text snapshots are a few hundred MiB.
  const gz = gzipSync(readFileSync(databasePath));
  const gzipPath = join(dir, READING_GZIP_NAME);
  writeFileSync(gzipPath, gz, { flag: "wx", mode: 0o600 });
  const manifest = buildManifest(
    input,
    digestFile(databasePath),
    { bytes: gz.length, sha256: createHash("sha256").update(gz).digest("hex") },
    digestFile(coveragePath),
  );
  writeTextFile(join(dir, READING_MANIFEST_NAME), JSON.stringify(manifest, null, 2));
  return manifest;
}
