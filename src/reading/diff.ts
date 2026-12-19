/**
 * Content difference between two snapshot packages. This is what a person
 * reads when the inputs drifted inside one resource version, and what the
 * pipeline keeps as its history report after each update.
 *
 * The comparison is by content: both packages are verified first, then their
 * databases are compared table by table with set operations. Identifiers are
 * listed; no text bodies leave the databases.
 */
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Database } from "bun:sqlite";
import { createGunzip } from "node:zlib";
import { runGh } from "../github.js";
import {
  READING_COUNT_TABLES,
  READING_GZIP_NAME,
  parseReadingTag,
  readingVersions,
  type ReadingManifest,
} from "./contract.js";
import { verifyPackage } from "./verify.js";

/** Long identifier lists are cut to this many entries; the counts stay exact. */
const LIST_LIMIT = 200;

export interface DiffOptions {
  /** Directory holding the candidate package. */
  candidate: string;
  /** Directory holding the baseline package, or a `reading-*` tag to download. */
  baseline: string;
  repo: string;
  /** Mission IDs to profile: steps, references and dialogue trees. */
  scopes?: string[];
}

interface Side {
  source: string;
  snapshot: string;
  res: string;
  revision: number;
  rules: number;
  selected: string;
  databaseSha256: string;
  gzipSha256: string;
  coverageSha256: string;
}

/** Exact counts plus a bounded sample of each list. */
interface SetDiff {
  counts: { added: number; removed: number; changed: number };
  added: string[];
  removed: string[];
  changed: string[];
}

interface ScopeStat {
  steps: number;
  path: number;
  links: number;
  graphs: number;
  origins: number;
}

export interface DiffReport {
  schema: "efdp-reading-diff/1";
  comparedAt: string;
  candidate: Side;
  baseline: Side;
  sameInputs: boolean;
  tables: Record<string, { baseline: number; candidate: number }>;
  words: Array<{
    lang: string;
    baseline: number;
    candidate: number;
    added: number;
    removed: number;
    changed: number;
    /** Entries whose body went from non-blank in baseline to NULL/blank in candidate. */
    blanked: number;
    /** Bounded sample of blanked keys (identifiers only; no text bodies). */
    blankedKeys: string[];
  }>;
  origins: {
    byKind: Record<string, { baseline: number; candidate: number }>;
    sources: SetDiff;
  };
  missions: SetDiff;
  links: { baseline: number; candidate: number };
  sns: SetDiff;
  graph: SetDiff;
  tracks: SetDiff;
  resources: SetDiff;
  levels: { baseline: unknown; candidate: unknown };
  /** Structural integrity checks beyond top-level ID presence (IDs/counts only, no text). */
  structural: {
    originScenes: SetDiff;
    originDanglingKeys: { baseline: number; candidate: number };
    originBlankedActors: number;
    linksRemoved: { count: number; sample: string[] };
    contentDrops: string[];
  };
  scopes: Array<{ id: string; baseline: ScopeStat | null; candidate: ScopeStat | null; graphs: SetDiff }>;
  /** Unattributed removals or count drops requiring human review or an exact approval. */
  regressions: string[];
}

/** Deterministic list of removals/drops across languages, domains, sources, and keyed tables. */
export function computeRegressions(report: Omit<DiffReport, "regressions">): string[] {
  const out: string[] = [];
  for (const w of report.words) {
    if (w.candidate < w.baseline) {
      out.push(`words ${w.lang} dropped: ${w.baseline} → ${w.candidate}`);
    }
    if (w.removed > 0) {
      out.push(`words ${w.lang} removed keys: ${w.removed}`);
    }
    if (w.blanked > 0) {
      const sampleIds = w.blankedKeys.slice(0, 5).join(",");
      out.push(
        sampleIds
          ? `words ${w.lang} blanked (${w.blanked}): ${sampleIds}`
          : `words ${w.lang} blanked: ${w.blanked}`,
      );
    }
  }
  for (const [kind, counts] of Object.entries(report.origins.byKind)) {
    if (counts.candidate < counts.baseline) {
      out.push(`origin ${kind} dropped: ${counts.baseline} → ${counts.candidate}`);
    }
  }
  if (report.origins.sources.counts.removed > 0) {
    const sampleIds = report.origins.sources.removed.slice(0, 5).join(",");
    out.push(
      `origin sources removed (${report.origins.sources.counts.removed}): ${sampleIds}`,
    );
  }
  for (const table of ["missions", "sns", "graph", "tracks", "resources"] as const) {
    const d = report[table];
    if (d.counts.removed > 0) {
      const sampleIds = d.removed.slice(0, 5).join(",");
      out.push(`${table} removed (${d.counts.removed}): ${sampleIds}`);
    }
  }
  if (report.links.candidate < report.links.baseline) {
    out.push(`links dropped: ${report.links.baseline} → ${report.links.candidate}`);
  }
  const scriptCounts = report.tables?.script;
  if (scriptCounts && scriptCounts.candidate < scriptCounts.baseline) {
    out.push(`script dropped: ${scriptCounts.baseline} → ${scriptCounts.candidate}`);
  }
  const baseLevels = report.levels.baseline as { evidence?: number; flows?: number } | null;
  const candLevels = report.levels.candidate as { evidence?: number; flows?: number } | null;
  if (baseLevels && candLevels) {
    const baseEv = baseLevels.evidence ?? 0;
    const candEv = candLevels.evidence ?? 0;
    const baseFl = baseLevels.flows ?? 0;
    const candFl = candLevels.flows ?? 0;
    if (candEv < baseEv) {
      out.push(`levels evidence dropped: ${baseEv} → ${candEv}`);
    }
    if (candFl < baseFl) {
      out.push(`levels flows dropped: ${baseFl} → ${candFl}`);
    }
  } else if (baseLevels && !candLevels) {
    out.push("levels resource disappeared");
  }
  const st = report.structural;
  if (st) {
    if (st.originScenes.counts.removed > 0) {
      const sampleIds = st.originScenes.removed.slice(0, 5).join(",");
      out.push(`origin scenes removed (${st.originScenes.counts.removed}): ${sampleIds}`);
    }
    if (st.originDanglingKeys.candidate > st.originDanglingKeys.baseline) {
      out.push(
        `origin dangling keys increased: ${st.originDanglingKeys.baseline} → ${st.originDanglingKeys.candidate}`,
      );
    }
    if (st.originBlankedActors > 0) {
      out.push(`origin actors blanked: ${st.originBlankedActors}`);
    }
    if (st.linksRemoved.count > 0) {
      const sampleIds = st.linksRemoved.sample.slice(0, 5).join(",");
      out.push(`links removed (${st.linksRemoved.count}): ${sampleIds}`);
    }
    for (const drop of st.contentDrops) {
      out.push(drop);
    }
  }
  return out;
}

type Schema = "base" | "main";
type Row = Record<string, unknown>;

async function resolveSide(
  source: string,
  repo: string,
  work: string,
): Promise<{ dir: string; manifest: ReadingManifest }> {
  const tag = parseReadingTag(source);
  if (!tag) return { dir: source, manifest: await verifyPackage(source) };
  const dir = join(work, "baseline");
  mkdirSync(dir, { mode: 0o700 });
  await runGh(["release", "download", source, "--repo", repo, "--pattern", "endfield.sqlite.*", "--dir", dir]);
  const manifest = await verifyPackage(dir);
  if (readingVersions(manifest).res !== tag.res || manifest.revision !== tag.revision) {
    throw new Error(`release ${source} does not hold the snapshot its tag names`);
  }
  return { dir, manifest };
}

function describe(source: string, manifest: ReadingManifest): Side {
  return {
    source,
    snapshot: manifest.snapshot,
    res: readingVersions(manifest).res,
    revision: manifest.revision,
    rules: manifest.rules,
    selected: manifest.inputs.selected,
    databaseSha256: manifest.database.sha256,
    gzipSha256: manifest.gzip.sha256,
    coverageSha256: manifest.coverage.sha256,
  };
}

async function materialize(dir: string, work: string, name: string): Promise<string> {
  const target = join(work, name);
  await pipeline(
    createReadStream(join(dir, READING_GZIP_NAME)),
    createGunzip(),
    createWriteStream(target, { mode: 0o600 }),
  );
  return target;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/** Compare one keyed table between the two sides. `key` names its identifier column. */
function tableDiff(db: Database, table: "missions" | "sns" | "graph" | "tracks" | "resources"): SetDiff {
  const key = table === "resources" ? "path" : "id";
  const rows = (sql: string): string[] =>
    (db.query(sql).all() as Array<Record<string, string>>).map((r) => r[key]!);
  const added = rows(
    `select ${key} from main.${table} where ${key} not in (select ${key} from base.${table}) order by ${key}`,
  );
  const removed = rows(
    `select ${key} from base.${table} where ${key} not in (select ${key} from main.${table}) order by ${key}`,
  );
  const changed = rows(
    `select x.${key} from base.${table} x join main.${table} y on y.${key}=x.${key} where y.data is not x.data order by x.${key}`,
  );
  return sample(added, removed, changed);
}

function sample(added: string[], removed: string[], changed: string[]): SetDiff {
  const cut = (list: string[]): string[] => list.slice(0, LIST_LIMIT);
  return {
    counts: { added: added.length, removed: removed.length, changed: changed.length },
    added: cut(added),
    removed: cut(removed),
    changed: cut(changed),
  };
}

function scopeStat(db: Database, schema: Schema, id: string): ScopeStat | null {
  const row = db.query(`select data from ${schema}.missions where id=?`).get(id) as Row | null;
  if (!row) return null;
  const data = JSON.parse(String(row.data)) as Row;
  const escaped = escapeLike(id);
  const n = (sql: string, ...params: string[]): number =>
    (db.query(sql).get(...params) as { n: number }).n;
  return {
    steps: Array.isArray(data.steps) ? data.steps.length : 0,
    path: Array.isArray(data.path) ? data.path.length : 0,
    links: n(`select count(*) n from ${schema}.links where m=?`, id),
    graphs: n(`select count(*) n from ${schema}.graph where id like ? escape '\\'`, `dlg\\_${escaped}\\_%`),
    // Scenes are named `<kind>_<mission>_<n>`; the mission follows the first underscore.
    origins: n(
      `select count(*) n from ${schema}.origin where substr(scene, instr(scene, '_') + 1) like ? escape '\\'`,
      `${escaped}\\_%`,
    ),
  };
}

/** Dialogue trees named after a mission, compared between the two sides. */
function scopeGraphs(db: Database, id: string): SetDiff {
  const pattern = `dlg\\_${escapeLike(id)}\\_%`;
  const rows = (sql: string, params: readonly string[]): string[] =>
    (db.query(sql).all(...params) as Array<{ id: string }>).map((r) => r.id);
  const inSide = (a: Schema, b: Schema): string =>
    `select id from ${a}.graph where id like ? escape '\\' and id not in (` +
    `select id from ${b}.graph where id like ? escape '\\') order by id`;
  return sample(
    rows(inSide("main", "base"), [pattern, pattern]),
    rows(inSide("base", "main"), [pattern, pattern]),
    // The changed query names the pattern once.
    rows(
      "select x.id from base.graph x join main.graph y on y.id=x.id " +
        "where x.id like ? escape '\\' and y.data is not x.data order by x.id",
      [pattern],
    ),
  );
}

function levels(db: Database, schema: Schema): unknown {
  const row = db.query(`select data from ${schema}.resources where path='levels'`).get() as Row | null;
  if (!row) return null;
  const parsed = JSON.parse(String(row.data)) as Row;
  const flows = parsed.flows && typeof parsed.flows === "object" ? (parsed.flows as object) : {};
  return {
    evidence: Array.isArray(parsed.evidence) ? parsed.evidence.length : 0,
    flows: Object.keys(flows).length,
  };
}

function countEntries(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === "object") return Object.keys(value as Record<string, unknown>).length;
  return null;
}

function countSnsChoices(parsed: Row): number {
  const nodes = parsed.nodes;
  if (!nodes || typeof nodes !== "object") return 0;
  let total = 0;
  for (const node of Object.values(nodes as Record<string, unknown>)) {
    const ch = (node as { choices?: unknown })?.choices;
    if (Array.isArray(ch)) total += ch.length;
  }
  return total;
}

/**
 * Inspect only rows whose `data` payload changed (`y.data is not x.data`) to
 * catch gutted steps, edges, SNS choices, or resource tables even when primary
 * keys stay intact.
 */
function detectContentDrops(db: Database): string[] {
  const drops: string[] = [];
  const pairs = (table: string, key: string): Iterable<{ id: string; baseData: string; candData: string }> =>
    db
      .query(
        `select x.${key} as id, x.data as baseData, y.data as candData ` +
          `from base.${table} x join main.${table} y on y.${key}=x.${key} ` +
          `where y.data is not x.data order by x.${key}`,
      )
      .iterate() as Iterable<{ id: string; baseData: string; candData: string }>;

  for (const row of pairs("missions", "id")) {
    try {
      const b = JSON.parse(row.baseData) as Row;
      const c = JSON.parse(row.candData) as Row;
      const bSteps = Array.isArray(b.steps) ? b.steps.length : 0;
      const cSteps = Array.isArray(c.steps) ? c.steps.length : 0;
      if (cSteps < bSteps) drops.push(`mission ${row.id} steps dropped: ${bSteps} → ${cSteps}`);
      const bPath = Array.isArray(b.path) ? b.path.length : 0;
      const cPath = Array.isArray(c.path) ? c.path.length : 0;
      if (cPath < bPath) drops.push(`mission ${row.id} path dropped: ${bPath} → ${cPath}`);
    } catch {
      drops.push(`mission ${row.id} payload unreadable`);
    }
  }

  for (const row of pairs("graph", "id")) {
    try {
      const b = JSON.parse(row.baseData) as Row;
      const c = JSON.parse(row.candData) as Row;
      const bNodes = countEntries(b.nodes) ?? 0;
      const cNodes = countEntries(c.nodes) ?? 0;
      if (cNodes < bNodes) drops.push(`graph ${row.id} nodes dropped: ${bNodes} → ${cNodes}`);
      const bEdges = countEntries(b.edges) ?? 0;
      const cEdges = countEntries(c.edges) ?? 0;
      if (cEdges < bEdges) drops.push(`graph ${row.id} edges dropped: ${bEdges} → ${cEdges}`);
    } catch {
      drops.push(`graph ${row.id} payload unreadable`);
    }
  }

  for (const row of pairs("sns", "id")) {
    try {
      const b = JSON.parse(row.baseData) as Row;
      const c = JSON.parse(row.candData) as Row;
      const bNodes = countEntries(b.nodes) ?? 0;
      const cNodes = countEntries(c.nodes) ?? 0;
      if (cNodes < bNodes) drops.push(`sns ${row.id} nodes dropped: ${bNodes} → ${cNodes}`);
      const bChoices = countSnsChoices(b);
      const cChoices = countSnsChoices(c);
      if (cChoices < bChoices) drops.push(`sns ${row.id} choices dropped: ${bChoices} → ${cChoices}`);
    } catch {
      drops.push(`sns ${row.id} payload unreadable`);
    }
  }

  for (const row of pairs("resources", "path")) {
    if (row.id === "levels") continue;
    try {
      const bCount = countEntries(JSON.parse(row.baseData));
      const cCount = countEntries(JSON.parse(row.candData));
      if (bCount !== null && cCount === null) {
        drops.push(`resource ${row.id} lost collection structure (was ${bCount} entries)`);
      } else if (bCount !== null && cCount !== null && cCount < bCount) {
        drops.push(`resource ${row.id} entries dropped: ${bCount} → ${cCount}`);
      }
    } catch {
      drops.push(`resource ${row.id} payload unreadable`);
    }
  }

  return drops;
}

export async function diffReading(options: DiffOptions): Promise<DiffReport> {
  const work = mkdtempSync(join(tmpdir(), "efdp-diff-"));
  let db: Database | undefined;
  try {
    const candidate = await resolveSide(options.candidate, options.repo, work);
    const baseline = await resolveSide(options.baseline, options.repo, work);
    const candidatePath = await materialize(candidate.dir, work, "candidate.sqlite");
    const baselinePath = await materialize(baseline.dir, work, "baseline.sqlite");
    const database = new Database(candidatePath, {
      readonly: true,
    });
    db = database;
    database.query("attach database ? as base").run(baselinePath);
    const one = (sql: string, ...params: string[]): number =>
      (database.query(sql).get(...params) as { n: number }).n;
    const list = (sql: string, ...params: string[]): string[] =>
      (database.query(sql).all(...params) as Array<Record<string, string>>).map((r) => Object.values(r)[0]!);
    const BLANK_CHARS = " \t\r\n\v\f\u00a0\u3000";

    const tables: DiffReport["tables"] = {};
    for (const table of [...READING_COUNT_TABLES, "links", "script"]) {
      tables[table] = {
        baseline: one(`select count(*) n from base.${table}`),
        candidate: one(`select count(*) n from main.${table}`),
      };
    }
    const words = list("select lang from main.words union select lang from base.words order by lang").map(
      (lang) => {
        const blankedKeys = list(
          "select x.k from base.words x join main.words y on y.lang=x.lang and y.k=x.k " +
            "where x.lang=? and trim(coalesce(x.body, ''), ?) <> '' and trim(coalesce(y.body, ''), ?) = '' " +
            "order by x.k",
          lang,
          BLANK_CHARS,
          BLANK_CHARS,
        );
        return {
          lang,
          baseline: one("select count(*) n from base.words where lang=?", lang),
          candidate: one("select count(*) n from main.words where lang=?", lang),
          added: one(
            "select count(*) n from main.words y where y.lang=? and not exists " +
              "(select 1 from base.words x where x.lang=y.lang and x.k=y.k)",
            lang,
          ),
          removed: one(
            "select count(*) n from base.words x where x.lang=? and not exists " +
              "(select 1 from main.words y where y.lang=x.lang and y.k=x.k)",
            lang,
          ),
          changed: one(
            "select count(*) n from base.words x join main.words y on y.lang=x.lang and y.k=x.k " +
              "where x.lang=? and y.body is not x.body",
            lang,
          ),
          blanked: blankedKeys.length,
          blankedKeys: blankedKeys.slice(0, LIST_LIMIT),
        };
      },
    );
    const byKind: DiffReport["origins"]["byKind"] = {};
    for (const kind of list("select kind from main.origin union select kind from base.origin order by kind")) {
      byKind[kind] = {
        baseline: one("select count(*) n from base.origin where kind=?", kind),
        candidate: one("select count(*) n from main.origin where kind=?", kind),
      };
    }
    const sources = sample(
      list("select distinct src from main.origin where src not in (select src from base.origin) order by src"),
      list("select distinct src from base.origin where src not in (select src from main.origin) order by src"),
      [],
    );
    const originScenes = sample(
      list(
        "select distinct scene from main.origin where scene is not null and scene <> '' " +
          "and scene not in (select distinct scene from base.origin where scene is not null and scene <> '') order by scene",
      ),
      list(
        "select distinct scene from base.origin where scene is not null and scene <> '' " +
          "and scene not in (select distinct scene from main.origin where scene is not null and scene <> '') order by scene",
      ),
      [],
    );
    const originDanglingKeys = {
      baseline: one(
        "with wk as (select distinct k from base.words) select count(*) n from base.origin where k not in wk",
      ),
      candidate: one(
        "with wk as (select distinct k from main.words) select count(*) n from main.origin where k not in wk",
      ),
    };
    const originBlankedActors = one(
      "select count(*) n from (" +
        "select distinct kind, src, coalesce(scene, '') as sc, k from base.origin " +
        "where trim(coalesce(actor, ''), ?) <> '' " +
        "except " +
        "select distinct kind, src, coalesce(scene, '') as sc, k from main.origin " +
        "where trim(coalesce(actor, ''), ?) <> ''" +
        ") b where exists (" +
        "select 1 from main.origin y where y.kind=b.kind and y.src=b.src and coalesce(y.scene, '')=b.sc and y.k=b.k" +
        ")",
      BLANK_CHARS,
      BLANK_CHARS,
    );
    const removedLinkRows = database
      .query(
        "with " +
          "b as (" +
          "  select coalesce(m, '') as m, coalesce(q, '') as q, coalesce(scene, '') as scene, " +
          "         coalesce(role, '') as role, coalesce(path, '') as path, count(*) as n " +
          "  from base.links group by 1, 2, 3, 4, 5" +
          "), " +
          "c as (" +
          "  select coalesce(m, '') as m, coalesce(q, '') as q, coalesce(scene, '') as scene, " +
          "         coalesce(role, '') as role, coalesce(path, '') as path, count(*) as n " +
          "  from main.links group by 1, 2, 3, 4, 5" +
          ") " +
          "select " +
          "  b.m || '/' || b.q || '->' || b.scene || ':' || b.role || " +
          "    case when b.path <> '' then '@' || b.path else '' end || " +
          "    case when coalesce(c.n, 0) > 0 then ' (' || b.n || '→' || coalesce(c.n, 0) || ')' else '' end as edge, " +
          "  b.n - coalesce(c.n, 0) as dropped " +
          "from b left join c " +
          "  on c.m=b.m and c.q=b.q and c.scene=b.scene and c.role=b.role and c.path=b.path " +
          "where coalesce(c.n, 0) < b.n " +
          "order by edge",
      )
      .all() as Array<{ edge: string; dropped: number }>;
    const removedLinksCount = removedLinkRows.reduce((sum, r) => sum + Number(r.dropped), 0);
    const removedLinksSample = removedLinkRows.slice(0, LIST_LIMIT).map((r) => r.edge);
    const contentDrops = detectContentDrops(database);
    const body: Omit<DiffReport, "regressions"> = {
      schema: "efdp-reading-diff/1",
      comparedAt: new Date().toISOString(),
      candidate: describe(options.candidate, candidate.manifest),
      baseline: describe(options.baseline, baseline.manifest),
      sameInputs: candidate.manifest.inputs.selected === baseline.manifest.inputs.selected,
      tables,
      words,
      origins: { byKind, sources },
      missions: tableDiff(database, "missions"),
      links: tables["links"]!,
      sns: tableDiff(database, "sns"),
      graph: tableDiff(database, "graph"),
      tracks: tableDiff(database, "tracks"),
      resources: tableDiff(database, "resources"),
      levels: { baseline: levels(database, "base"), candidate: levels(database, "main") },
      structural: {
        originScenes,
        originDanglingKeys,
        originBlankedActors,
        linksRemoved: {
          count: removedLinksCount,
          sample: removedLinksSample,
        },
        contentDrops,
      },
      scopes: (options.scopes ?? []).map((id) => ({
        id,
        baseline: scopeStat(database, "base", id),
        candidate: scopeStat(database, "main", id),
        graphs: scopeGraphs(database, id),
      })),
    };
    return { ...body, regressions: computeRegressions(body) };
  } finally {
    db?.close();
    rmSync(work, { recursive: true, force: true });
  }
}
