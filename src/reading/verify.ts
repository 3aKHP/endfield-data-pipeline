/**
 * Independent re-verification of a three-piece release directory, following
 * every step of the contract's install table. Used before anything leaves the
 * build and again after the anonymous re-download; nothing is installed.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { createGunzip } from "node:zlib";
import { Database } from "bun:sqlite";
import {
  READING_COVERAGE_MAX_BYTES,
  READING_COVERAGE_NAME,
  READING_DATABASE_NAME,
  READING_GZIP_NAME,
  READING_LANGUAGES,
  READING_MANIFEST_NAME,
  READING_REQUIRED_RESOURCES,
  READING_TABLES,
  READING_USER_VERSION,
  ReadingContractError,
  parseCoverage,
  parseManifest,
  type ReadingAsset,
  type ReadingCoverage,
  type ReadingManifest,
} from "./contract.js";

const REQUIRED_INDEXES = ["bykey", "byscene", "bymission", "reverseLinks", "scene"];

/** Pass bytes through while checking they stay within the declared size and digest. */
function meter(expected: ReadingAsset, label: string): Transform {
  const hash = createHash("sha256");
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > expected.bytes) {
        return done(new ReadingContractError(`${label} is larger than the manifest declares`));
      }
      hash.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      const ok = size === expected.bytes && hash.digest("hex") === expected.sha256;
      done(ok ? undefined : new ReadingContractError(`${label} does not match the manifest digest`));
    },
  });
}

async function readSmall(path: string, limit: number): Promise<Buffer> {
  const size = statSync(path).size;
  if (size > limit) {
    throw new ReadingContractError(`${path} is larger than ${limit} bytes`);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(path)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function sameIndexes(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The first column of the first row of a single-value query. */
function first(db: Database, sql: string): unknown {
  const row = db.query(sql).get() as Record<string, unknown> | null;
  return row ? Object.values(row)[0] : undefined;
}

function inspectDatabase(db: Database, manifest: ReadingManifest, coverage: ReadingCoverage): void {
  const version = first(db, "pragma user_version");
  if (version !== READING_USER_VERSION) {
    throw new ReadingContractError(`unsupported database user_version ${String(version)}`);
  }
  const check = db.query("pragma quick_check").all();
  if (check.length !== 1 || Object.values(check[0]!)[0] !== "ok") {
    throw new ReadingContractError("database quick_check did not pass");
  }
  const snapshots = db.query("select id from snapshot").all();
  if (snapshots.length !== 1 || Object.values(snapshots[0]!)[0] !== manifest.snapshot) {
    throw new ReadingContractError("database snapshot does not match the manifest");
  }
  const provenance = db.query("select * from provenance").all();
  if (provenance.length !== 1) {
    throw new ReadingContractError("database must record exactly one provenance row");
  }
  const row = provenance[0] as { selected: string; rules: number; region: string; indexes: string };
  if (row.selected !== manifest.inputs.selected || row.rules !== manifest.rules || row.region !== manifest.region) {
    throw new ReadingContractError("database provenance does not match the manifest");
  }
  let indexes: unknown;
  try {
    indexes = JSON.parse(row.indexes);
  } catch {
    throw new ReadingContractError("database provenance indexes are not JSON");
  }
  if (!sameIndexes(indexes, manifest.inputs.indexes)) {
    throw new ReadingContractError("database provenance indexes do not match the manifest");
  }
  const tables = new Set(
    (db.query("select name from sqlite_master where type='table'").all() as Array<{ name: string }>).map((t) => t.name),
  );
  for (const table of READING_TABLES) {
    if (!tables.has(table)) throw new ReadingContractError(`snapshot is missing table ${table}`);
  }
  const dbIndexes = new Set(
    (db.query("select name from sqlite_master where type='index'").all() as Array<{ name: string }>).map((t) => t.name),
  );
  for (const name of REQUIRED_INDEXES) {
    if (!dbIndexes.has(name)) throw new ReadingContractError(`snapshot is missing index ${name}`);
  }
  for (const [table, expected] of Object.entries(coverage.counts)) {
    const actual = (db.query(`select count(*) n from ${table}`).get() as { n: number }).n;
    if (actual !== expected || expected === 0) {
      throw new ReadingContractError(`table ${table} has ${actual} rows, coverage declares ${expected}`);
    }
  }
  const locales = db.query("select lang,count(*) n from words group by lang order by lang").all();
  if (JSON.stringify(locales) !== JSON.stringify(coverage.locales)) {
    throw new ReadingContractError("language counts do not match the coverage statistics");
  }
  for (const lang of READING_LANGUAGES) {
    if (!(locales as Array<{ lang: string; n: number }>).some((l) => l.lang === lang && l.n > 0)) {
      throw new ReadingContractError(`snapshot has no ${lang} text`);
    }
  }
  for (const path of READING_REQUIRED_RESOURCES) {
    if (!db.query("select 1 from resources where path=?").get(path)) {
      throw new ReadingContractError(`snapshot is missing resource ${path}`);
    }
  }
  // Representative reads: the same kinds of query a reader issues first.
  db.query(
    "select o.kind,o.src,o.scene,o.k,w.body from origin o left join words w on w.k=o.k and w.lang=? order by o.src limit 1",
  ).get("CN");
  for (const table of ["missions", "sns", "graph", "tracks"] as const) {
    const first = db.query(`select data from ${table} order by 1 limit 1`).get() as { data: string } | null;
    if (!first || typeof JSON.parse(first.data) !== "object") {
      throw new ReadingContractError(`table ${table} does not hold readable records`);
    }
  }
  for (const path of ["levels", "tables/CharacterTable.json"] as const) {
    const resource = db.query("select data from resources where path=?").get(path) as { data: string } | null;
    if (!resource || typeof JSON.parse(resource.data) !== "object") {
      throw new ReadingContractError(`resource ${path} is not readable`);
    }
  }
}

function sameIdentity(coverage: ReadingCoverage, manifest: ReadingManifest): void {
  if (
    coverage.snapshot !== manifest.snapshot ||
    coverage.rules !== manifest.rules ||
    coverage.region !== manifest.region ||
    coverage.selected !== manifest.inputs.selected
  ) {
    throw new ReadingContractError("coverage statistics describe a different snapshot");
  }
}

/**
 * Verify the three-piece set in `dir` end to end and return its manifest.
 * Throws `ReadingContractError`; leaves nothing behind.
 */
export async function verifyPackage(dir: string): Promise<ReadingManifest> {
  const manifest = parseManifest(
    JSON.parse((await readSmall(join(dir, READING_MANIFEST_NAME), READING_COVERAGE_MAX_BYTES)).toString("utf8")),
  );
  const coverageBytes = await readSmall(join(dir, READING_COVERAGE_NAME), READING_COVERAGE_MAX_BYTES);
  const coverageHash = createHash("sha256").update(coverageBytes).digest("hex");
  if (coverageBytes.length !== manifest.coverage.bytes || coverageHash !== manifest.coverage.sha256) {
    throw new ReadingContractError("coverage statistics do not match the manifest");
  }
  const coverage = parseCoverage(JSON.parse(coverageBytes.toString("utf8")));
  sameIdentity(coverage, manifest);
  const gzipPath = join(dir, READING_GZIP_NAME);
  if (statSync(gzipPath).size !== manifest.gzip.bytes) {
    throw new ReadingContractError("compressed database size does not match the manifest");
  }
  const work = mkdtempSync(join(tmpdir(), "efdp-verify-"));
  try {
    const target = join(work, READING_DATABASE_NAME);
    try {
      await pipeline(
        createReadStream(gzipPath),
        meter(manifest.gzip, "compressed database"),
        createGunzip(),
        meter(manifest.database, "database"),
        createWriteStream(target, { flags: "wx", mode: 0o600 }),
      );
    } catch (error) {
      if (error instanceof ReadingContractError) throw error;
      throw new ReadingContractError(`compressed database is corrupt or truncated: ${String(error)}`);
    }
    let db: Database | undefined;
    try {
      db = new Database(target, { readonly: true });
      inspectDatabase(db, manifest, coverage);
    } finally {
      db?.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return manifest;
}
