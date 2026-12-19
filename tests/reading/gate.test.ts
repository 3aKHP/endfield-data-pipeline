import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  READING_LANGUAGES,
  READING_MANIFEST_NAME,
  readingTagFor,
  type ReadingManifest,
} from "../../src/reading/contract.js";
import { computeRegressions, type DiffReport } from "../../src/reading/diff.js";
import { buildFixture } from "../../src/reading/fixture.js";
import { judgePublication, publishReading } from "../../src/reading/publish.js";
import type { Baseline } from "../../src/reading/baseline.js";

const sha256 = (b: Buffer | string): string =>
  createHash("sha256").update(b).digest("hex");

function writeJson(path: string, data: unknown): void {
  writeFileSync(path, JSON.stringify(data, null, 2));
}

function makeFakePublished(fixture: ReturnType<typeof buildFixture>, res: string, revision = 1) {
  const manifest = {
    ...fixture.manifest,
    versions: { ...fixture.manifest.versions, res },
    revision,
    snapshot: "1".repeat(64),
    database: { bytes: 10, sha256: "2".repeat(64) },
  };
  return {
    tag: readingTagFor(manifest),
    res,
    revision,
    rules: manifest.rules,
    manifest,
  };
}

function emptyDiff(
  baselineSnap: string,
  candidateSnap: string,
  regressions: string[] = [],
  digests?: {
    baselineDb?: string;
    candidate?: Pick<ReadingManifest, "database" | "gzip" | "coverage">;
  },
): DiffReport {
  const baseDb = digests?.baselineDb ?? "2".repeat(64);
  const candDb = digests?.candidate?.database.sha256 ?? "3".repeat(64);
  const candGz = digests?.candidate?.gzip.sha256 ?? "4".repeat(64);
  const candCov = digests?.candidate?.coverage.sha256 ?? "5".repeat(64);
  const side = (snapshot: string, databaseSha256: string, gzipSha256: string, coverageSha256: string) => ({
    source: snapshot.slice(0, 8),
    snapshot,
    res: "initial_1_main_1",
    revision: 1,
    rules: 2,
    selected: "a".repeat(64),
    databaseSha256,
    gzipSha256,
    coverageSha256,
  });
  const set = { counts: { added: 0, removed: 0, changed: 0 }, added: [], removed: [], changed: [] };
  return {
    schema: "efdp-reading-diff/1",
    comparedAt: new Date().toISOString(),
    candidate: side(candidateSnap, candDb, candGz, candCov),
    baseline: side(baselineSnap, baseDb, "6".repeat(64), "7".repeat(64)),
    sameInputs: false,
    tables: { script: { baseline: 1, candidate: 1 } },
    words: READING_LANGUAGES.map((lang) => ({
      lang,
      baseline: 10,
      candidate: 10,
      added: 0,
      removed: 0,
      changed: 0,
      blanked: 0,
      blankedKeys: [],
    })),
    origins: { byKind: { dlg: { baseline: 1, candidate: 1 } }, sources: set },
    missions: set,
    links: { baseline: 1, candidate: 1 },
    sns: set,
    graph: set,
    tracks: set,
    resources: set,
    levels: { baseline: { evidence: 1, flows: 1 }, candidate: { evidence: 1, flows: 1 } },
    structural: {
      originScenes: set,
      originDanglingKeys: { baseline: 0, candidate: 0 },
      originBlankedActors: 0,
      linksRemoved: { count: 0, sample: [] },
      contentDrops: [],
    },
    scopes: [],
    regressions,
  };
}

describe("cross-generation regression gate", () => {
  test("computeRegressions catches removed source even when total count grew", () => {
    const base = emptyDiff("1".repeat(64), "3".repeat(64));
    base.origins.byKind = { dlg: { baseline: 10, candidate: 15 } };
    base.origins.sources = {
      counts: { added: 6, removed: 1, changed: 0 },
      added: ["DialogTextTable/new1"],
      removed: ["DialogTextTable/old_gone"],
      changed: [],
    };
    const regs = computeRegressions(base);
    expect(regs).toEqual(["origin sources removed (1): DialogTextTable/old_gone"]);
  });

  test("computeRegressions catches words, missions, links, and levels drops", () => {
    const base = emptyDiff("1".repeat(64), "3".repeat(64));
    base.words = [{ lang: "CN", baseline: 100, candidate: 99, added: 0, removed: 1, changed: 0, blanked: 0, blankedKeys: [] }];
    base.missions = { counts: { added: 0, removed: 1, changed: 0 }, added: [], removed: ["m_old"], changed: [] };
    base.links = { baseline: 5, candidate: 4 };
    base.levels = { baseline: { evidence: 10, flows: 2 }, candidate: { evidence: 8, flows: 2 } };
    const regs = computeRegressions(base);
    expect(regs.some((r) => r.includes("words CN dropped"))).toBe(true);
    expect(regs.some((r) => r.includes("words CN removed keys: 1"))).toBe(true);
    expect(regs.some((r) => r.includes("missions removed (1): m_old"))).toBe(true);
    expect(regs.some((r) => r.includes("links dropped"))).toBe(true);
    expect(regs.some((r) => r.includes("levels evidence dropped"))).toBe(true);
  });

  test("computeRegressions catches blanked text bodies even when key and row counts match", () => {
    const base = emptyDiff("1".repeat(64), "3".repeat(64));
    base.words = [
      { lang: "CN", baseline: 100, candidate: 100, added: 0, removed: 0, changed: 0, blanked: 0, blankedKeys: [] },
      { lang: "EN", baseline: 100, candidate: 100, added: 0, removed: 0, changed: 1, blanked: 1, blankedKeys: ["t_dlg_1"] },
    ];
    expect(computeRegressions(base)).toEqual(["words EN blanked (1): t_dlg_1"]);
  });

  test("judgePublication refuses --register-baseline once a baseline exists", () => {
    const fixture = buildFixture();
    const manifest = {
      ...fixture.manifest,
      producer: { ...fixture.manifest.producer, commit: "a".repeat(40) },
    };
    const newest = makeFakePublished(fixture, "initial_0_main_0", 1);
    const verdict = judgePublication(manifest, newest, undefined, true);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain("--register-baseline");
  });

  test("publishReading binds acceptance, diff, and exact approval records", async () => {
    const work = mkdtempSync(join(tmpdir(), "efdp-gate-test-"));
    try {
      const fixture = buildFixture();
      const pkgDir = join(work, "pkg");
      fixture.write(pkgDir);
      const manifest = {
        ...fixture.manifest,
        producer: { ...fixture.manifest.producer, commit: "a".repeat(40) },
      };
      writeJson(join(pkgDir, READING_MANIFEST_NAME), manifest);
      const manifestSha256 = sha256(readFileSync(join(pkgDir, READING_MANIFEST_NAME)));
      const reportPath = join(work, "pkg.report.json");
      writeJson(reportPath, { mode: "cdn", manifest });

      const newest = makeFakePublished(fixture, "initial_0_main_0", 1);
      const baseline: Baseline = {
        newest,
        tags: [{ tag: newest.tag, res: newest.res, revision: newest.revision }],
        skipped: [],
      };

      const diffFor = (baseSnap: string, candSnap: string, regs: string[] = []) =>
        emptyDiff(baseSnap, candSnap, regs, {
          baselineDb: newest.manifest.database.sha256,
          candidate: manifest,
        });

      const validAcceptance = {
        ok: true,
        package: {
          snapshot: manifest.snapshot,
          databaseSha256: manifest.database.sha256,
          gzipSha256: manifest.gzip.sha256,
          coverageSha256: manifest.coverage.sha256,
          manifestSha256,
        },
        baseline: {
          strictBaseline: true,
          baselineSnapshot: newest.manifest.snapshot,
          baselineDatabaseSha256: newest.manifest.database.sha256,
          approvalSha256: null as string | null,
        },
      };
      const acceptPath = join(work, "acceptance.json");
      writeJson(acceptPath, validAcceptance);

      const cleanDiffPath = join(work, "diff-clean.json");
      writeJson(cleanDiffPath, diffFor(newest.manifest.snapshot, manifest.snapshot, []));

      // 1. Clean new version passes dry-run.
      const clean = await publishReading({
        dir: pkgDir,
        repo: "example/none",
        execute: false,
        registerBaseline: false,
        report: reportPath,
        acceptanceReport: acceptPath,
        diffReport: cleanDiffPath,
        baseline,
      });
      expect(clean.steps).toContain("verified acceptance report binding");
      expect(clean.steps).toContain("verified cross-generation diff report");

      // 2. Swapped asset (mismatched database digest in acceptance) is blocked.
      const swappedAccept = join(work, "acceptance-swapped.json");
      writeJson(swappedAccept, {
        ...validAcceptance,
        package: { ...validAcceptance.package, databaseSha256: "f".repeat(64) },
      });
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: swappedAccept,
          diffReport: cleanDiffPath,
          baseline,
        }),
      ).rejects.toThrow("does not match the candidate package digests");

      // 3. Stale baseline in diff report is blocked.
      const staleDiff = join(work, "diff-stale.json");
      writeJson(staleDiff, diffFor("9".repeat(64), manifest.snapshot, []));
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: staleDiff,
          baseline,
        }),
      ).rejects.toThrow("baseline identity/digest mismatch");

      // 4. Unapproved diff regression is blocked.
      const regMsg = "origin sources removed (1): DialogTextTable/x";
      const regDiff = join(work, "diff-reg.json");
      writeJson(regDiff, diffFor(newest.manifest.snapshot, manifest.snapshot, [regMsg]));
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: regDiff,
          baseline,
        }),
      ).rejects.toThrow("unapproved regression");

      // 5. Wildcard approval is rejected.
      const wildApproval = join(work, "approval-wild.json");
      writeJson(wildApproval, {
        schema: "efdp-reading-approval/1",
        reason: "wildcard",
        baselineSnapshot: newest.manifest.snapshot,
        baselineDatabaseSha256: newest.manifest.database.sha256,
        candidateSnapshot: manifest.snapshot,
        candidateDatabaseSha256: manifest.database.sha256,
        approvedChanges: ["*"],
      });
      const acceptWithWild = join(work, "acceptance-wild.json");
      writeJson(acceptWithWild, {
        ...validAcceptance,
        baseline: { ...validAcceptance.baseline, approvalSha256: sha256(readFileSync(wildApproval)) },
      });
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptWithWild,
          diffReport: regDiff,
          approval: wildApproval,
          baseline,
        }),
      ).rejects.toThrow("wildcard");

      // 6. Approval bound to a different candidate DB digest is rejected.
      const wrongApproval = join(work, "approval-wrong.json");
      writeJson(wrongApproval, {
        schema: "efdp-reading-approval/1",
        reason: "reused from another build",
        baselineSnapshot: newest.manifest.snapshot,
        baselineDatabaseSha256: newest.manifest.database.sha256,
        candidateSnapshot: manifest.snapshot,
        candidateDatabaseSha256: "e".repeat(64),
        approvedChanges: [regMsg],
      });
      const acceptWithWrong = join(work, "acceptance-wrong.json");
      writeJson(acceptWithWrong, {
        ...validAcceptance,
        baseline: { ...validAcceptance.baseline, approvalSha256: sha256(readFileSync(wrongApproval)) },
      });
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptWithWrong,
          diffReport: regDiff,
          approval: wrongApproval,
          baseline,
        }),
      ).rejects.toThrow("does not match the compared generation identities");

      // 7. Exact bound approval allows only that regression when both gate & publish share the same approval hash.
      const goodApproval = join(work, "approval-good.json");
      writeJson(goodApproval, {
        schema: "efdp-reading-approval/1",
        reason: "verified official removal",
        baselineSnapshot: newest.manifest.snapshot,
        baselineDatabaseSha256: newest.manifest.database.sha256,
        candidateSnapshot: manifest.snapshot,
        candidateDatabaseSha256: manifest.database.sha256,
        approvedChanges: [regMsg],
      });
      const acceptWithGood = join(work, "acceptance-good.json");
      writeJson(acceptWithGood, {
        ...validAcceptance,
        baseline: { ...validAcceptance.baseline, approvalSha256: sha256(readFileSync(goodApproval)) },
      });
      // Passing --approval without matching approvalSha256 in acceptance MUST fail closed.
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: regDiff,
          approval: goodApproval,
          baseline,
        }),
      ).rejects.toThrow("approval digest does not match");

      const approved = await publishReading({
        dir: pkgDir,
        repo: "example/none",
        execute: false,
        registerBaseline: false,
        report: reportPath,
        acceptanceReport: acceptWithGood,
        diffReport: regDiff,
        approval: goodApproval,
        baseline,
      });
      expect(approved.steps).toContain("verified cross-generation diff report");

      // 8. Execute mode with existing baseline refuses missing --diff.
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: true,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          baseline,
        }),
      ).rejects.toThrow("--diff is required");

      // 9. Execute mode with existing baseline refuses missing --acceptance.
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: true,
          registerBaseline: false,
          report: reportPath,
          diffReport: cleanDiffPath,
          baseline,
        }),
      ).rejects.toThrow("--acceptance is required");

      // 10. Non-string entry in diff.regressions fails closed.
      const malformedDiff = join(work, "diff-malformed.json");
      writeJson(malformedDiff, {
        ...diffFor(newest.manifest.snapshot, manifest.snapshot, []),
        regressions: [{}],
      });
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: malformedDiff,
          baseline,
        }),
      ).rejects.toThrow("malformed regression entry");

      // 11. Tampered regressions: [] cannot bypass recomputation from structured diff.
      const tamperedDiff = join(work, "diff-tampered.json");
      const tamperedBody = diffFor(newest.manifest.snapshot, manifest.snapshot, []);
      tamperedBody.links = { baseline: 5, candidate: 3 };
      writeJson(tamperedDiff, tamperedBody);
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: tamperedDiff,
          baseline,
        }),
      ).rejects.toThrow("links dropped");

      // 12. Real BuildReport missing database.sha256 is rejected on execute.
      const oldReport = join(work, "pkg-old.report.json");
      writeJson(oldReport, {
        mode: "cdn",
        manifest: { snapshot: manifest.snapshot, rules: manifest.rules },
      });
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: true,
          registerBaseline: false,
          report: oldReport,
          acceptanceReport: acceptPath,
          diffReport: cleanDiffPath,
          baseline,
        }),
      ).rejects.toThrow("matching build report");

      // 13. Partial approval covering only 1 of 2 regressions is rejected.
      const twoRegDiff = join(work, "diff-two-reg.json");
      writeJson(
        twoRegDiff,
        diffFor(newest.manifest.snapshot, manifest.snapshot, [
          regMsg,
          "links dropped: 5 → 3",
        ]),
      );
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptWithGood,
          diffReport: twoRegDiff,
          approval: goodApproval,
          baseline,
        }),
      ).rejects.toThrow("links dropped");

      // 14. Failed acceptance report (ok: false) is rejected.
      const failedAccept = join(work, "accept-fail.json");
      writeJson(failedAccept, { ...validAcceptance, ok: false });
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: failedAccept,
          diffReport: cleanDiffPath,
          baseline,
        }),
      ).rejects.toThrow("ok !== true");

      // 15. Stripped diff missing a structured section fails closed.
      const strippedDiff = join(work, "diff-stripped.json");
      const { levels: _omitted, ...withoutLevels } = diffFor(
        newest.manifest.snapshot,
        manifest.snapshot,
        [],
      );
      writeJson(strippedDiff, withoutLevels);
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: strippedDiff,
          baseline,
        }),
      ).rejects.toThrow("missing structured section(s): levels");

      // 16. Diff words entry missing blanked/blankedKeys fails closed.
      const oldWordsDiff = join(work, "diff-old-words.json");
      const oldWordsBody = diffFor(newest.manifest.snapshot, manifest.snapshot, []);
      (oldWordsBody.words as unknown[])[0] = {
        lang: "EN",
        baseline: 10,
        candidate: 10,
        added: 0,
        removed: 0,
        changed: 1,
      };
      writeJson(oldWordsDiff, oldWordsBody);
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: oldWordsDiff,
          baseline,
        }),
      ).rejects.toThrow("malformed words section");

      // 17. Tampered regressions: [] cannot bypass blanked text detection.
      const blankedDiff = join(work, "diff-blanked.json");
      const blankedBody = diffFor(newest.manifest.snapshot, manifest.snapshot, []);
      const enEntry = blankedBody.words.find((w) => w.lang === "EN")!;
      enEntry.changed = 1;
      enEntry.blanked = 1;
      enEntry.blankedKeys = ["t_en_1"];
      writeJson(blankedDiff, blankedBody);
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: blankedDiff,
          baseline,
        }),
      ).rejects.toThrow("words EN blanked (1): t_en_1");

      // 18. Partial words entry missing baseline/candidate/removed fails closed.
      const partialWordsDiff = join(work, "diff-partial-words.json");
      const partialWordsBody = diffFor(newest.manifest.snapshot, manifest.snapshot, []);
      (partialWordsBody.words as unknown[])[0] = { lang: "EN", blanked: 0, blankedKeys: [] };
      writeJson(partialWordsDiff, partialWordsBody);
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: partialWordsDiff,
          baseline,
        }),
      ).rejects.toThrow("malformed words section");

      // 19. Malformed links section fails closed.
      const badLinksDiff = join(work, "diff-bad-links.json");
      const badLinksBody = diffFor(newest.manifest.snapshot, manifest.snapshot, []);
      (badLinksBody as { links: unknown }).links = {};
      writeJson(badLinksDiff, badLinksBody);
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: badLinksDiff,
          baseline,
        }),
      ).rejects.toThrow("malformed links section");

      // 20. Reusing diff from another DB with identical snapshot fails closed.
      const wrongDbDiff = join(work, "diff-wrong-db.json");
      const wrongDbBody = diffFor(newest.manifest.snapshot, manifest.snapshot, []);
      wrongDbBody.candidate.databaseSha256 = "f".repeat(64);
      writeJson(wrongDbDiff, wrongDbBody);
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: wrongDbDiff,
          baseline,
        }),
      ).rejects.toThrow("candidate identity/digest mismatch");

      // 21. Empty words array or missing languages fail closed.
      const missingLangDiff = join(work, "diff-missing-lang.json");
      const missingLangBody = diffFor(newest.manifest.snapshot, manifest.snapshot, []);
      missingLangBody.words = missingLangBody.words.filter((w) => w.lang !== "JP");
      writeJson(missingLangDiff, missingLangBody);
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: missingLangDiff,
          baseline,
        }),
      ).rejects.toThrow("missing required language(s): JP");

      // 22. Malformed missions SetDiff or levels object fails closed.
      const badMissionsDiff = join(work, "diff-bad-missions.json");
      const badMissionsBody = diffFor(newest.manifest.snapshot, manifest.snapshot, []);
      (badMissionsBody as { missions: unknown }).missions = { counts: {} };
      writeJson(badMissionsDiff, badMissionsBody);
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: false,
          registerBaseline: false,
          report: reportPath,
          acceptanceReport: acceptPath,
          diffReport: badMissionsDiff,
          baseline,
        }),
      ).rejects.toThrow("malformed missions set-diff structure");

      // 23. First publication (--register-baseline --execute) also requires --acceptance.
      await expect(
        publishReading({
          dir: pkgDir,
          repo: "example/none",
          execute: true,
          registerBaseline: true,
          report: reportPath,
          baseline: { newest: null, tags: [], skipped: [] },
        }),
      ).rejects.toThrow("first publication requires --acceptance");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
