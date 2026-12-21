import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { compactArtworkPackage } from "../../src/artwork/build.js";
import {
  ARTWORK_FILES,
  deriveBuildFingerprint,
  sha256Hex,
} from "../../src/artwork/contract.js";
import {
  defaultArtworkPublishDeps,
  publishArtworkRelease,
  selectNewestArtworkRelease,
  verifyLocalArtworkDir,
} from "../../src/artwork/publish.js";
import { parseJsonNoDuplicateKeys } from "../../src/artwork/strictJson.js";
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from "../../src/reading/exit.js";
import {
  G1_TO_G2_REMOVED_ID,
  REPO,
  copyFixture,
  makeMemoryStore,
  writeAcceptanceReport,
  writeBuildReport,
} from "./publishHelpers.js";

describe("B1: mandatory 4-way build + acceptance report binding on --execute", () => {
  test("refuses missing acceptance, missing mandatory fields, non-null baseline on initial, and mismatched baseline", async () => {
    const pkg = copyFixture("g1", { commit: "a".repeat(40) });
    const dir = mkdtempSync(join(tmpdir(), "efdp-art-b1-"));
    try {
      const store = makeMemoryStore();
      const buildRpt = writeBuildReport(dir, pkg);

      // Missing acceptance on --execute (even with requireAcceptance: false)
      const noAcc = await publishArtworkRelease({
        dir: pkg.dir,
        repo: REPO,
        registerBaseline: true,
        execute: true,
        requireAcceptance: false,
        buildReportPath: buildRpt,
        deps: store.deps,
      });
      expect(noAcc).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(noAcc.reason).toContain("--acceptance");

      // Acceptance missing tag
      const noTagAcc = join(dir, "acc-notag.json");
      writeFileSync(
        noTagAcc,
        JSON.stringify({
          ok: true,
          generation: pkg.manifest.generation,
          manifestSha256: pkg.manifestSha256,
          baselineTag: null,
          baselineManifestSha256: null,
        }),
      );
      const rNoTag = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true,
        buildReportPath: buildRpt, acceptanceReportPath: noTagAcc, deps: store.deps,
      });
      expect(rNoTag).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(rNoTag.reason).toContain("tag");

      // Acceptance missing baselineManifestSha256
      const noBaseShaAcc = join(dir, "acc-nobasesha.json");
      writeFileSync(
        noBaseShaAcc,
        JSON.stringify({
          ok: true,
          tag: pkg.tag,
          generation: pkg.manifest.generation,
          manifestSha256: pkg.manifestSha256,
          baselineTag: null,
        }),
      );
      const rNoBaseSha = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true,
        buildReportPath: buildRpt, acceptanceReportPath: noBaseShaAcc, deps: store.deps,
      });
      expect(rNoBaseSha).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(rNoBaseSha.reason).toContain("baselineManifestSha256");

      // Non-null baseline on initial release (both acceptance and build report)
      const nonNullAcc = writeAcceptanceReport(
        dir, pkg, { baselineTag: "artwork-initial_999-1-r1", baselineManifestSha256: "f".repeat(64) }, "acc-nonnull.json",
      );
      const rNonNullAcc = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true,
        buildReportPath: buildRpt, acceptanceReportPath: nonNullAcc, deps: store.deps,
      });
      expect(rNonNullAcc).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(rNonNullAcc.reason).toContain("initial release");

      // Build report missing publishKind or buildFingerprint
      const okAcc = writeAcceptanceReport(dir, pkg, {}, "acc-ok.json");
      const missingKindRpt = join(dir, "build-nokind.json");
      writeFileSync(
        missingKindRpt,
        JSON.stringify({
          tag: pkg.tag,
          generation: pkg.manifest.generation,
          manifestSha256: pkg.manifestSha256,
          buildFingerprint: pkg.manifest.buildFingerprint,
          baselineTag: null,
          baselineManifestSha256: null,
        }),
      );
      const rNoKind = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true,
        buildReportPath: missingKindRpt, acceptanceReportPath: okAcc, deps: store.deps,
      });
      expect(rNoKind).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(rNoKind.reason).toContain("publishKind");

      // Mismatched baseline on incremental release
      const g2 = copyFixture("g2", {
        commit: "b".repeat(40),
        mutateCoverage: (cov) => {
          cov.diff.baselineTag = pkg.tag;
          cov.diff.baselineManifestSha256 = pkg.manifestSha256;
        },
      });
      try {
        store.publishFixtureIntoStore(pkg);
        const g2BuildRpt = writeBuildReport(dir, g2);
        const g2BadAcc = writeAcceptanceReport(
          dir, g2, { baselineManifestSha256: "0".repeat(64) }, "acc-g2-bad.json",
        );
        const rMismatch = await publishArtworkRelease({
          dir: g2.dir,
          repo: REPO,
          execute: true,
          approvedRemovedIds: new Set([G1_TO_G2_REMOVED_ID]),
          buildReportPath: g2BuildRpt,
          acceptanceReportPath: g2BadAcc,
          deps: store.deps,
        });
        expect(rMismatch).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
        expect(rMismatch.reason).toContain("baselineManifestSha256");
      } finally {
        rmSync(g2.dir, { recursive: true, force: true });
      }
    } finally {
      rmSync(pkg.dir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("B4/B5: historical ZIP physical entry offset verification on --execute", () => {
  test("rejects G2 reading_fixture_seq preview offset mutation (542 -> 543) even with recomputed digests and verifyHistoricalAnonymous: false", async () => {
    const g1 = copyFixture("g1", { commit: "a".repeat(40) });
    const g2 = copyFixture("g2", {
      commit: "b".repeat(40),
      mutateCoverage: (cov) => {
        cov.diff.baselineTag = g1.tag;
        cov.diff.baselineManifestSha256 = g1.manifestSha256;
      },
    });
    const rptDir = mkdtempSync(join(tmpdir(), "efdp-art-b45-"));
    try {
      const seq = g2.index.artworks.find((a) => a.id.includes("reading_fixture_seq"))!;
      expect(seq.variants.preview.offset).toBe(542);
      seq.variants.preview.offset = 543;

      const idxBytes = Buffer.from(`${JSON.stringify(g2.index, null, 2)}\n`, "utf8");
      const idxGz = gzipSync(idxBytes, { mtime: 0 } as Parameters<typeof gzipSync>[1]);
      writeFileSync(join(g2.dir, ARTWORK_FILES.indexGzip), idxGz);
      g2.manifest.index = {
        bytes: idxBytes.length,
        sha256: sha256Hex(idxBytes),
        gzipBytes: idxGz.length,
        gzipSha256: sha256Hex(idxGz),
      };
      const manifestBytes = Buffer.from(`${JSON.stringify(g2.manifest, null, 2)}\n`, "utf8");
      writeFileSync(join(g2.dir, ARTWORK_FILES.manifest), manifestBytes);
      g2.manifestSha256 = sha256Hex(manifestBytes);

      // Local verification alone cannot inspect reused historical G1 ZIPs
      verifyLocalArtworkDir(g2.dir);

      const store = makeMemoryStore();
      store.publishFixtureIntoStore(g1);
      const buildRpt = writeBuildReport(rptDir, g2);
      const accRpt = writeAcceptanceReport(rptDir, g2);

      const res = await publishArtworkRelease({
        dir: g2.dir,
        repo: REPO,
        execute: true,
        verifyHistoricalAnonymous: false, // must NOT bypass on execute: true
        approvedRemovedIds: new Set([G1_TO_G2_REMOVED_ID]),
        buildReportPath: buildRpt,
        acceptanceReportPath: accRpt,
        deps: store.deps,
      });
      expect(res).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(res.reason).toContain("historical ZIP entry mismatch");
      expect(store.steps).toEqual([]);
    } finally {
      rmSync(g1.dir, { recursive: true, force: true });
      rmSync(g2.dir, { recursive: true, force: true });
      rmSync(rptDir, { recursive: true, force: true });
    }
  });
});

describe("B2 & B3: narrow isGhNotFound & strict boolean/tag checks in fetchRelease", () => {
  test("B2: proxy/DNS not found and malformed JSON MUST throw (never return null/false)", async () => {
    const tag = "artwork-initial_1000-1_main_1000-1-r1";
    for (const msg of ["gh: proxy host not found", "DNS host not found"]) {
      const deps = defaultArtworkPublishDeps({
        async run() {
          throw new Error(msg);
        },
      });
      await expect(deps.fetchRelease(REPO, tag)).rejects.toThrow(/not found/i);
      await expect(deps.tagExists(REPO, tag)).rejects.toThrow(/not found/i);
    }

    const malformedDeps = defaultArtworkPublishDeps({
      async run() {
        return "{not-valid-json";
      },
    });
    await expect(malformedDeps.fetchRelease(REPO, tag)).rejects.toThrow();

    const wrongTagDeps = defaultArtworkPublishDeps({
      async run() {
        return JSON.stringify({
          tagName: "artwork-initial_9999-1_main_9999-1-r1",
          isDraft: true,
          isPrerelease: false,
          assets: [],
        });
      },
    });
    await expect(wrongTagDeps.fetchRelease(REPO, tag)).rejects.toThrow(/tag mismatch/i);
  });

  test("B3: fetchRelease missing isPrerelease throws and MUST NOT trigger deleteDraft on failure cleanup", async () => {
    const pkg = copyFixture("g1", { commit: "a".repeat(40) });
    const rptDir = mkdtempSync(join(tmpdir(), "efdp-art-b3-strict-"));
    try {
      const ghStrict = defaultArtworkPublishDeps({
        async run() {
          return JSON.stringify({ tagName: pkg.tag, isDraft: true, assets: [] });
        },
      });
      await expect(ghStrict.fetchRelease(REPO, pkg.tag)).rejects.toThrow(/strict boolean/i);

      const store = makeMemoryStore();
      const buildRpt = writeBuildReport(rptDir, pkg);
      const accRpt = writeAcceptanceReport(rptDir, pkg);
      let firstProbe = true;
      store.deps.fetchRelease = async (repo, tag) => {
        if (firstProbe) {
          firstProbe = false;
          return null;
        }
        return ghStrict.fetchRelease(repo, tag);
      };
      store.deps.setPrerelease = async () => {
        throw new Error("transient edit error");
      };

      await expect(
        publishArtworkRelease({
          dir: pkg.dir,
          repo: REPO,
          registerBaseline: true,
          execute: true,
          buildReportPath: buildRpt,
          acceptanceReportPath: accRpt,
          deps: store.deps,
        }),
      ).rejects.toThrow(/nothing was removed/i);
      expect(store.steps).not.toContain("deleteDraft");
    } finally {
      rmSync(pkg.dir, { recursive: true, force: true });
      rmSync(rptDir, { recursive: true, force: true });
    }
  });
});

describe("B7: duplicate JSON keys rejected at every nesting level", () => {
  test("rejects duplicate skippedSummary key in artwork.coverage.json even with recomputed manifest digest", () => {
    const pkg = copyFixture("g1", { commit: "a".repeat(40) });
    try {
      const original = readFileSync(join(pkg.dir, ARTWORK_FILES.coverage), "utf8");
      const injected = original.replace(
        '"skippedSummary": {',
        '"skippedSummary": { "privateDiag": ["chr_secret"] },\n  "skippedSummary": {',
      );
      expect(injected).not.toBe(original);
      const covBytes = Buffer.from(injected, "utf8");
      writeFileSync(join(pkg.dir, ARTWORK_FILES.coverage), covBytes);
      pkg.manifest.coverage = { bytes: covBytes.length, sha256: sha256Hex(covBytes) };
      writeFileSync(join(pkg.dir, ARTWORK_FILES.manifest), `${JSON.stringify(pkg.manifest, null, 2)}\n`);
      expect(() => verifyLocalArtworkDir(pkg.dir)).toThrow(/duplicate JSON key.*"skippedSummary"/i);
    } finally {
      rmSync(pkg.dir, { recursive: true, force: true });
    }
  });

  test("parseJsonNoDuplicateKeys catches nested and Unicode-escaped duplicate keys", () => {
    expect(() => parseJsonNoDuplicateKeys('{"a":{"x":1,"\\u0078":2}}', "test")).toThrow(
      /duplicate JSON key/i,
    );
    expect(parseJsonNoDuplicateKeys('{"a":{"x":1},"b":{"x":2}}', "test")).toEqual({
      a: { x: 1 },
      b: { x: 2 },
    });
  });
});

describe("S1, S2, S3, S4, S7: up_to_date hardening, compaction-to-publish, drift re-check, version ranking, 0600 report", () => {
  test("S1: refuses early up_to_date when buildFingerprint differs or gate fails", async () => {
    const g1 = copyFixture("g1", { commit: "a".repeat(40) });
    const g1GateBad = copyFixture("g1", {
      commit: "a".repeat(40),
      mutateCoverage: (cov) => {
        cov.skippedSummary.unknownEligibility = 1;
      },
    });
    const g1DiffFp = copyFixture("g1", { commit: "a".repeat(40) });
    try {
      // Mutate selected + buildFingerprint (keeping generation identical)
      const newSelected = "1".repeat(64);
      g1DiffFp.manifest.inputs.selected = newSelected;
      g1DiffFp.manifest.buildFingerprint = deriveBuildFingerprint({
        rules: g1DiffFp.manifest.rules,
        region: g1DiffFp.manifest.region,
        selected: newSelected,
        eligibility: g1DiffFp.manifest.eligibility,
        encoder: g1DiffFp.manifest.encoder,
      });
      g1DiffFp.coverage.selected = newSelected;
      const covBytes = Buffer.from(`${JSON.stringify(g1DiffFp.coverage, null, 2)}\n`, "utf8");
      writeFileSync(join(g1DiffFp.dir, ARTWORK_FILES.coverage), covBytes);
      g1DiffFp.manifest.coverage = { bytes: covBytes.length, sha256: sha256Hex(covBytes) };
      writeFileSync(join(g1DiffFp.dir, ARTWORK_FILES.manifest), `${JSON.stringify(g1DiffFp.manifest, null, 2)}\n`);

      const store = makeMemoryStore();
      store.publishFixtureIntoStore(g1);

      const badGateRes = await publishArtworkRelease({ dir: g1GateBad.dir, repo: REPO, execute: false, deps: store.deps });
      expect(badGateRes).toMatchObject({ status: "refused", exitCode: EXIT_DRIFT });

      const diffFpRes = await publishArtworkRelease({ dir: g1DiffFp.dir, repo: REPO, execute: false, deps: store.deps });
      expect(diffFpRes).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(diffFpRes.reason).toContain("already exists");
    } finally {
      rmSync(g1.dir, { recursive: true, force: true });
      rmSync(g1GateBad.dir, { recursive: true, force: true });
      rmSync(g1DiffFp.dir, { recursive: true, force: true });
    }
  });

  test("S2 & S7: compact --report writes strict 0600 bound report and publishes end-to-end", async () => {
    const g1 = copyFixture("g1", { commit: "a".repeat(40) });
    const g2 = copyFixture("g2", {
      commit: "b".repeat(40),
      mutateCoverage: (cov) => {
        cov.diff.baselineTag = g1.tag;
        cov.diff.baselineManifestSha256 = g1.manifestSha256;
      },
    });
    const workDir = mkdtempSync(join(tmpdir(), "efdp-art-s2-"));
    try {
      const g3Dir = join(workDir, "g3");
      const reportPath = join(workDir, "compact-report.json");
      // S7: Pre-create permissive 0644 file; atomic replacement must enforce 0600
      writeFileSync(reportPath, "stale", { mode: 0o644 });
      if (process.platform !== "win32") chmodSync(reportPath, 0o644);

      const compacted = compactArtworkPackage({
        baselineDir: g2.dir,
        partSearchDirs: [g2.dir, g1.dir],
        outDir: g3Dir,
        revision: 2,
        reportPath,
        producer: { name: "endfield-data-pipeline", version: "0.6.0", commit: "c".repeat(40) },
      });
      if (process.platform !== "win32") {
        expect(statSync(reportPath).mode & 0o777).toBe(0o600);
      }
      const writtenRpt = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, unknown>;
      expect(writtenRpt).toMatchObject({
        tag: compacted.tag,
        publishKind: "compaction",
        generation: compacted.manifest.generation,
        manifestSha256: compacted.manifestSha256,
        buildFingerprint: compacted.manifest.buildFingerprint,
        baselineTag: g2.tag,
        baselineManifestSha256: g2.manifestSha256,
      });

      const accPath = writeAcceptanceReport(workDir, compacted);
      const store = makeMemoryStore();
      store.publishFixtureIntoStore(g1);
      store.publishFixtureIntoStore(g2);

      const pub = await publishArtworkRelease({
        dir: g3Dir,
        repo: REPO,
        execute: true,
        revision: 2,
        buildReportPath: reportPath,
        acceptanceReportPath: accPath,
        deps: store.deps,
      });
      expect(pub).toMatchObject({ status: "published", exitCode: EXIT_OK, tag: compacted.tag });
      expect(store.steps).toEqual(["createDraft", "setPrerelease", "promoteRegular"]);
    } finally {
      rmSync(g1.dir, { recursive: true, force: true });
      rmSync(g2.dir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("S3: halts with EXIT_DRIFT without promoting if baseline changes concurrently before promote", async () => {
    const g1 = copyFixture("g1", { commit: "a".repeat(40) });
    const g2 = copyFixture("g2", {
      commit: "b".repeat(40),
      mutateCoverage: (cov) => {
        cov.diff.baselineTag = g1.tag;
        cov.diff.baselineManifestSha256 = g1.manifestSha256;
      },
    });
    const rptDir = mkdtempSync(join(tmpdir(), "efdp-art-s3-"));
    try {
      const store = makeMemoryStore();
      store.publishFixtureIntoStore(g1);
      const buildRpt = writeBuildReport(rptDir, g2);
      const accRpt = writeAcceptanceReport(rptDir, g2);

      const origSetPre = store.deps.setPrerelease;
      store.deps.setPrerelease = async (repo, tag, id) => {
        await origSetPre(repo, tag, id);
        // Simulate a concurrent regular release landing before promoteRegular
        store.releases.set("artwork-initial_1000-1_main_1000-1-r2", {
          tag: "artwork-initial_1000-1_main_1000-1-r2",
          res: g1.manifest.versions.res,
          revision: 2,
          isDraft: false,
          isPrerelease: false,
          assets: [],
        });
      };

      const res = await publishArtworkRelease({
        dir: g2.dir,
        repo: REPO,
        execute: true,
        approvedRemovedIds: new Set([G1_TO_G2_REMOVED_ID]),
        buildReportPath: buildRpt,
        acceptanceReportPath: accRpt,
        deps: store.deps,
      });
      expect(res).toMatchObject({ status: "refused", exitCode: EXIT_DRIFT });
      expect(res.reason).toContain("concurrent baseline drift");
      expect(store.steps).toEqual(["createDraft", "setPrerelease"]);
    } finally {
      rmSync(g1.dir, { recursive: true, force: true });
      rmSync(g2.dir, { recursive: true, force: true });
      rmSync(rptDir, { recursive: true, force: true });
    }
  });

  test("S4: selectNewestArtworkRelease throws explicitly on unrankable resource versions", () => {
    expect(() =>
      selectNewestArtworkRelease([
        { tag: "artwork-nodigits-r1", res: "nodigits", revision: 1, isDraft: false, isPrerelease: false, assets: [] },
        { tag: "artwork-initial_1000-1-r1", res: "initial_1000-1", revision: 1, isDraft: false, isPrerelease: false, assets: [] },
      ]),
    ).toThrow(/unrankable|incomparable/i);
  });
});
