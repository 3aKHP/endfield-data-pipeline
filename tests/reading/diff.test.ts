import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { gunzipSync, gzipSync } from "node:zlib";
import { Database } from "bun:sqlite";
import {
  READING_COVERAGE_NAME,
  READING_GZIP_NAME,
  READING_MANIFEST_NAME,
} from "../../src/reading/contract.js";
import { buildFixture } from "../../src/reading/fixture.js";
import { diffReading } from "../../src/reading/diff.js";

const sha256 = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

function writeMutatedWord(dir: string, lang: string, key: string, newBody: string): void {
  const gzPath = join(dir, READING_GZIP_NAME);
  const manifestPath = join(dir, READING_MANIFEST_NAME);
  const dbPath = join(dir, ".mut.sqlite");
  writeFileSync(dbPath, gunzipSync(readFileSync(gzPath)));
  const db = new Database(dbPath);
  try {
    db.query("update words set body=? where lang=? and k=?").run(newBody, lang, key);
  } finally {
    db.close();
  }
  const dbBytes = readFileSync(dbPath);
  const gzBytes = gzipSync(dbBytes);
  writeFileSync(gzPath, gzBytes);
  rmSync(dbPath, { force: true });
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    database: { bytes: number; sha256: string };
    gzip: { bytes: number; sha256: string };
  };
  manifest.database = { bytes: dbBytes.length, sha256: sha256(dbBytes) };
  manifest.gzip = { bytes: gzBytes.length, sha256: sha256(gzBytes) };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
}

describe("reading diff", () => {
  test("scopes profile both sides without binding errors", async () => {
    const fixture = buildFixture();
    const candidate = mkdtempSync(join(tmpdir(), "efdp-diff-a-"));
    const baseline = mkdtempSync(join(tmpdir(), "efdp-diff-b-"));
    try {
      fixture.write(candidate);
      fixture.write(baseline);
      const report = await diffReading({
        candidate,
        baseline,
        repo: "example/none",
        // The fixture mission and one absent id: every scope query runs for
        // both, whether or not rows match.
        scopes: ["m_fixture", "m_absent"],
      });
      expect(report.sameInputs).toBe(true);
      expect(report.tables.missions).toEqual({ baseline: 1, candidate: 1 });
      const scope = report.scopes[0]!;
      expect(scope.id).toBe("m_fixture");
      expect(scope.baseline?.steps).toBe(1);
      expect(scope.candidate?.steps).toBe(1);
      expect(scope.graphs.counts).toEqual({ added: 0, removed: 0, changed: 0 });
      // A scope absent from both sides still runs the queries and reports nulls.
      const absent = report.scopes[1]!;
      expect(absent.baseline).toBeNull();
      expect(absent.candidate).toBeNull();
      expect(absent.graphs.counts).toEqual({ added: 0, removed: 0, changed: 0 });
    } finally {
      rmSync(candidate, { recursive: true, force: true });
      rmSync(baseline, { recursive: true, force: true });
    }
  });

  test("clearing a single English line triggers a regression without leaking text", async () => {
    const fixture = buildFixture();
    const candidate = mkdtempSync(join(tmpdir(), "efdp-diff-blank-c-"));
    const baseline = mkdtempSync(join(tmpdir(), "efdp-diff-blank-b-"));
    try {
      fixture.write(baseline);
      fixture.write(candidate);
      writeMutatedWord(candidate, "EN", "t_fixture_body", "");

      const report = await diffReading({ candidate, baseline, repo: "example/none" });
      const en = report.words.find((w) => w.lang === "EN")!;
      expect(en.baseline).toBe(en.candidate);
      expect(en.removed).toBe(0);
      expect(en.changed).toBe(1);
      expect(en.blanked).toBe(1);
      expect(en.blankedKeys).toEqual(["t_fixture_body"]);
      expect(report.regressions).toEqual(["words EN blanked (1): t_fixture_body"]);
      expect(JSON.stringify(report)).not.toContain("Synthetic body");
    } finally {
      rmSync(candidate, { recursive: true, force: true });
      rmSync(baseline, { recursive: true, force: true });
    }
  });

  test("whitespace-only replacement is also flagged as blanked; non-empty edit is not", async () => {
    const fixture = buildFixture();
    const candidateWs = mkdtempSync(join(tmpdir(), "efdp-diff-ws-"));
    const candidateEdit = mkdtempSync(join(tmpdir(), "efdp-diff-edit-"));
    const baseline = mkdtempSync(join(tmpdir(), "efdp-diff-base-"));
    try {
      fixture.write(baseline);
      fixture.write(candidateWs);
      fixture.write(candidateEdit);
      writeMutatedWord(candidateWs, "EN", "t_fixture_body", "  \t\n\u00a0\u3000 ");
      writeMutatedWord(candidateEdit, "EN", "t_fixture_body", "Synthetic body: updated wording");

      const wsReport = await diffReading({ candidate: candidateWs, baseline, repo: "example/none" });
      const wsEn = wsReport.words.find((w) => w.lang === "EN")!;
      expect(wsEn.blanked).toBe(1);
      expect(wsReport.regressions).toEqual(["words EN blanked (1): t_fixture_body"]);

      const editReport = await diffReading({ candidate: candidateEdit, baseline, repo: "example/none" });
      const editEn = editReport.words.find((w) => w.lang === "EN")!;
      expect(editEn.changed).toBe(1);
      expect(editEn.blanked).toBe(0);
      expect(editEn.blankedKeys).toEqual([]);
      expect(editReport.regressions).toEqual([]);
    } finally {
      rmSync(candidateWs, { recursive: true, force: true });
      rmSync(candidateEdit, { recursive: true, force: true });
      rmSync(baseline, { recursive: true, force: true });
    }
  });

  test("catches gutted content payloads, removed links masked by additions, blanked actors, and script drops", async () => {
    const fixture = buildFixture();
    const candidate = mkdtempSync(join(tmpdir(), "efdp-diff-struct-c-"));
    const baseline = mkdtempSync(join(tmpdir(), "efdp-diff-struct-b-"));
    try {
      fixture.write(baseline);
      fixture.write(candidate);
      const gzPath = join(candidate, READING_GZIP_NAME);
      const manifestPath = join(candidate, READING_MANIFEST_NAME);
      const dbPath = join(candidate, ".mut.sqlite");
      writeFileSync(dbPath, gunzipSync(readFileSync(gzPath)));
      const db = new Database(dbPath);
      try {
        // Keep mission ID intact, but gut its steps array.
        const m = JSON.parse(
          (db.query("select data from missions where id='m_fixture'").get() as { data: string }).data,
        );
        m.steps = [];
        db.query("update missions set data=? where id='m_fixture'").run(JSON.stringify(m));
        // Drop existing link, add two unrelated links so total links increases (1 -> 2).
        db.exec("delete from links");
        db.query("insert into links values(?,?,?,?,?)").run("m_new", "q1", "dlg_x", "direct", "p1");
        db.query("insert into links values(?,?,?,?,?)").run("m_new", "q2", "dlg_y", "direct", "p2");
        // Blank actor on an origin row whose key & src stay intact.
        db.query("update origin set actor='' where actor is not null and actor <> ''").run();
        // Empty script table.
        db.exec("delete from script");
      } finally {
        db.close();
      }
      const dbBytes = readFileSync(dbPath);
      const gzBytes = gzipSync(dbBytes);
      writeFileSync(gzPath, gzBytes);
      rmSync(dbPath, { force: true });
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        database: { bytes: number; sha256: string };
        gzip: { bytes: number; sha256: string };
      };
      manifest.database = { bytes: dbBytes.length, sha256: sha256(dbBytes) };
      manifest.gzip = { bytes: gzBytes.length, sha256: sha256(gzBytes) };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

      const report = await diffReading({ candidate, baseline, repo: "example/none" });
      expect(report.candidate.databaseSha256).toBe(manifest.database.sha256);
      expect(report.baseline.databaseSha256).toBe(fixture.manifest.database.sha256);
      expect(report.links.candidate).toBeGreaterThan(report.links.baseline);
      expect(report.regressions).toContain("mission m_fixture steps dropped: 1 → 0");
      expect(report.regressions.some((r) => r.startsWith("links removed (1):"))).toBe(true);
      expect(report.regressions.some((r) => r.startsWith("origin actors blanked:"))).toBe(true);
      expect(report.regressions).toContain("script dropped: 1 → 0");
    } finally {
      rmSync(candidate, { recursive: true, force: true });
      rmSync(baseline, { recursive: true, force: true });
    }
  });

  test("catches resource nulling, path-distinct/multiplicity/nullable link drops, and LIKE prefix decoy IDs", async () => {
    const fixture = buildFixture();
    const candidate = mkdtempSync(join(tmpdir(), "efdp-diff-edge-c-"));
    const baseline = mkdtempSync(join(tmpdir(), "efdp-diff-edge-b-"));
    try {
      fixture.write(baseline);
      fixture.write(candidate);
      const mutatePkg = (dir: string, fn: (db: Database) => void) => {
        const gzPath = join(dir, READING_GZIP_NAME);
        const manifestPath = join(dir, READING_MANIFEST_NAME);
        const covPath = join(dir, READING_COVERAGE_NAME);
        const dbPath = join(dir, ".mut.sqlite");
        writeFileSync(dbPath, gunzipSync(readFileSync(gzPath)));
        const db = new Database(dbPath);
        let graphCount = 1;
        try {
          fn(db);
          graphCount = (db.query("select count(*) n from graph").get() as { n: number }).n;
        } finally {
          db.close();
        }
        const cov = JSON.parse(readFileSync(covPath, "utf8")) as { counts: Record<string, number> };
        cov.counts.graph = graphCount;
        const covBytes = Buffer.from(JSON.stringify(cov, null, 2) + "\n", "utf8");
        writeFileSync(covPath, covBytes);
        const dbBytes = readFileSync(dbPath);
        const gzBytes = gzipSync(dbBytes);
        writeFileSync(gzPath, gzBytes);
        rmSync(dbPath, { force: true });
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          database: { bytes: number; sha256: string };
          gzip: { bytes: number; sha256: string };
          coverage: { bytes: number; sha256: string };
        };
        manifest.database = { bytes: dbBytes.length, sha256: sha256(dbBytes) };
        manifest.gzip = { bytes: gzBytes.length, sha256: sha256(gzBytes) };
        manifest.coverage = { bytes: covBytes.length, sha256: sha256(covBytes) };
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
      };

      // Baseline has: two links differing only by path, two identical duplicate links,
      // one link with null path, and a decoy graph id `dlgXm_fixture_0` that must NOT match `dlg\_m_fixture\_%`.
      mutatePkg(baseline, (db) => {
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q1", "dlg_a", "direct", "path/1");
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q1", "dlg_a", "direct", "path/2");
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q3", "dlg_dup", "direct", "path/dup");
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q3", "dlg_dup", "direct", "path/dup");
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q2", "dlg_b", "direct", null);
        db.query("insert into graph values(?,?,?,?)").run("dlgXm_fixture_0", "p", "f", '{"nodes":[],"edges":[]}');
      });

      // Candidate: drops path/2, drops 1 of 2 identical dlg_dup links (2->1), replaces
      // null path with empty string '' on dlg_b (null-safe IS detects removal), adds
      // unrelated links so total links increases, and turns CharacterTable.json into null.
      mutatePkg(candidate, (db) => {
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q1", "dlg_a", "direct", "path/1");
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q3", "dlg_dup", "direct", "path/dup");
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q2", "dlg_b", "direct", "");
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q9", "dlg_z", "direct", "path/9");
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q9", "dlg_z", "direct", "path/10");
        db.query("insert into links values(?,?,?,?,?)").run("m_fixture", "q9", "dlg_z", "direct", "path/11");
        db.query("insert into graph values(?,?,?,?)").run("dlgXm_fixture_0", "p", "f", '{"nodes":[],"edges":[]}');
        db.query("update resources set data='null' where path='tables/CharacterTable.json'").run();
      });

      const report = await diffReading({
        candidate,
        baseline,
        repo: "example/none",
        scopes: ["m_fixture"],
      });
      // Decoy graph ID `dlgXm_fixture_0` was NOT counted under m_fixture (only original fixture graph or 0).
      expect(report.scopes[0]?.baseline?.graphs).toBe(0);
      // Resource replaced by null is explicitly caught.
      expect(
        report.regressions.some((r) => r.includes("tables/CharacterTable.json lost collection structure")),
      ).toBe(true);
      // path/2 drop, 2->1 duplicate multiplicity drop, and NULL->'' path replacement are all caught.
      expect(report.structural.linksRemoved.count).toBe(3);
      expect(report.structural.linksRemoved.sample.every((s) => typeof s === "string" && s.length > 0)).toBe(true);
      expect(report.structural.linksRemoved.sample.some((s) => s.includes("@path/2"))).toBe(true);
      expect(report.structural.linksRemoved.sample.some((s) => s.includes("dlg_dup") && s.includes("2→1"))).toBe(true);
      expect(report.structural.linksRemoved.sample.some((s) => s.includes("dlg_b") && s.includes("@<null>"))).toBe(true);
    } finally {
      rmSync(candidate, { recursive: true, force: true });
      rmSync(baseline, { recursive: true, force: true });
    }
  });
});
