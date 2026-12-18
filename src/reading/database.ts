/**
 * Physical layout of a reading snapshot: the contract DDL, the identity rows
 * and the coverage statistics. Everything that writes a snapshot goes through
 * these helpers so the release and the shared fixture cannot drift apart.
 */
import { Database } from "bun:sqlite";
import {
  READING_COUNT_TABLES,
  READING_SCHEMA,
  READING_USER_VERSION,
  deriveSnapshot,
  type ReadingCoverage,
  type ReadingCountTable,
  type ReadingIdentity,
} from "./contract.js";

export const READING_DDL =
  "CREATE TABLE snapshot(id TEXT);" +
  "CREATE TABLE words(lang TEXT,k TEXT,body TEXT,PRIMARY KEY(lang,k)) WITHOUT ROWID;" +
  "CREATE TABLE origin(k TEXT,kind TEXT,src TEXT,scene TEXT,actor TEXT,seq INTEGER);" +
  "CREATE TABLE missions(id TEXT PRIMARY KEY,data TEXT);" +
  "CREATE TABLE links(m TEXT,q TEXT,scene TEXT,role TEXT,path TEXT);" +
  "CREATE TABLE sns(id TEXT PRIMARY KEY,data TEXT);" +
  "CREATE TABLE graph(id TEXT PRIMARY KEY,path TEXT,file TEXT,data TEXT);" +
  "CREATE TABLE script(id TEXT,file TEXT,pos INTEGER,poolIndex INTEGER);" +
  "CREATE TABLE tracks(id TEXT PRIMARY KEY,data TEXT);" +
  "CREATE TABLE resources(path TEXT PRIMARY KEY,data TEXT);" +
  "CREATE TABLE provenance(selected TEXT,rules INTEGER,region TEXT,indexes TEXT);";

export const READING_INDEXES =
  "CREATE INDEX bykey ON origin(k);" +
  "CREATE INDEX byscene ON origin(scene);" +
  "CREATE INDEX bymission ON links(m,q);" +
  "CREATE INDEX reverseLinks ON links(scene);" +
  "CREATE INDEX scene ON script(id);";

/** Insert statements in contract column order. */
export const READING_INSERT = {
  word: "insert into words values(?,?,?)",
  origin: "insert into origin values(?,?,?,?,?,?)",
  mission: "insert into missions values(?,?)",
  link: "insert into links values(?,?,?,?,?)",
  sns: "insert into sns values(?,?)",
  graph: "insert into graph values(?,?,?,?)",
  script: "insert into script values(?,?,?,?)",
  track: "insert into tracks values(?,?)",
  resource: "insert into resources values(?,?)",
} as const;

/** Create an empty snapshot database at `path` (which must not exist). */
export function createReadingDatabase(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec(READING_DDL);
  return db;
}

/**
 * Add the lookup indexes. Bulk loads are faster before the indexes exist, so
 * a build calls this once its rows are in; the fixture calls it right away.
 */
export function createReadingIndexes(db: Database): void {
  db.exec(READING_INDEXES);
}

export interface StampedIdentity extends ReadingIdentity {
  /** SHA-256 of each VFS group's catalog file, as recorded in the manifest. */
  indexes: Record<string, string>;
}

/**
 * Write the single `snapshot` and `provenance` rows and stamp the format
 * version. Returns the derived snapshot. Call once, after all content is in.
 */
export function stampIdentity(db: Database, input: StampedIdentity): string {
  const snapshot = deriveSnapshot(input);
  const stamped = db.query("select count(*) n from snapshot").get() as { n: number };
  if (stamped.n !== 0) {
    throw new Error("snapshot identity was already stamped");
  }
  db.run("insert into snapshot values(?)", [snapshot]);
  db.run("insert into provenance values(?,?,?,?)", [
    input.selected,
    input.rules,
    input.region,
    JSON.stringify(input.indexes),
  ]);
  db.exec(`pragma user_version=${READING_USER_VERSION}`);
  return snapshot;
}

export function tableCounts(db: Database): Record<ReadingCountTable, number> {
  const out = {} as Record<ReadingCountTable, number>;
  for (const table of READING_COUNT_TABLES) {
    out[table] = (db.query(`select count(*) n from ${table}`).get() as { n: number }).n;
  }
  return out;
}

export function tableLocales(db: Database): Array<{ lang: string; n: number }> {
  return db
    .query("select lang,count(*) n from words group by lang order by lang")
    .all() as Array<{ lang: string; n: number }>;
}

export function coverageDocument(
  identity: ReadingIdentity & { snapshot: string },
  levels: Record<string, number>,
  db: Database,
): ReadingCoverage {
  return {
    schema: READING_SCHEMA,
    snapshot: identity.snapshot,
    rules: identity.rules,
    region: identity.region,
    selected: identity.selected,
    counts: tableCounts(db),
    locales: tableLocales(db),
    levels,
  };
}

/** Coverage is data, serialized the same way everywhere. */
export function serializeCoverage(coverage: ReadingCoverage): string {
  return JSON.stringify(coverage);
}

export function assertQuickCheck(db: Database): void {
  const row = db.query("pragma quick_check").get() as { quick_check: string };
  if (row.quick_check !== "ok") {
    throw new Error(`database quick_check failed: ${row.quick_check}`);
  }
}
