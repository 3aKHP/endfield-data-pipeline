import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { runArtworkCli } from "../../src/artwork/cli.js";
import {
  ARTWORK_FILES,
  artworkTag,
  parseArtworkCoverage,
  parseArtworkManifest,
  sha256Hex,
} from "../../src/artwork/contract.js";
import { evaluateArtworkGate } from "../../src/artwork/gate.js";
import {
  defaultArtworkPublishDeps,
  judgeArtworkPublication,
  publishArtworkRelease,
  verifyLocalArtworkDir,
} from "../../src/artwork/publish.js";
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from "../../src/reading/exit.js";
import {
  FIXTURE_ROOT,
  G1_TO_G2_REMOVED_ID,
  REPO,
  copyFixture,
  makeMemoryStore,
  writeAcceptanceReport,
  writeBuildReport,
} from "./publishHelpers.js";

describe("artwork verifier: ZIP entry cross-check & strict coverage (B4, B7)", () => {
  test("B4: rejects in-bounds offset mutation (110 -> 111) even with recomputed digests", () => {
    const pkg = copyFixture("g1", { commit: "a".repeat(40) });
    try {
      const snsArt = pkg.index.artworks.find((a) => a.group === "sns")!;
      expect(snsArt.variants.preview.offset).toBe(110);
      snsArt.variants.preview.offset = 111;

      const idxBytes = Buffer.from(`${JSON.stringify(pkg.index, null, 2)}\n`, "utf8");
      const idxGz = gzipSync(idxBytes, { mtime: 0 } as Parameters<typeof gzipSync>[1]);
      writeFileSync(join(pkg.dir, ARTWORK_FILES.indexGzip), idxGz);
      pkg.manifest.index = {
        bytes: idxBytes.length,
        sha256: sha256Hex(idxBytes),
        gzipBytes: idxGz.length,
        gzipSha256: sha256Hex(idxGz),
      };
      writeFileSync(join(pkg.dir, ARTWORK_FILES.manifest), `${JSON.stringify(pkg.manifest, null, 2)}\n`);
      expect(() => verifyLocalArtworkDir(pkg.dir)).toThrow(/ZIP entry mismatch/);
    } finally {
      rmSync(pkg.dir, { recursive: true, force: true });
    }
  });

  test("B7: rejects artwork.coverage.json containing an injected private extra field", () => {
    const pkg = copyFixture("g1", { commit: "a".repeat(40) });
    try {
      const covBytes = Buffer.from(
        `${JSON.stringify({ ...pkg.coverage, privateExcludedChars: ["chr_secret"] }, null, 2)}\n`,
        "utf8",
      );
      writeFileSync(join(pkg.dir, ARTWORK_FILES.coverage), covBytes);
      pkg.manifest.coverage = { bytes: covBytes.length, sha256: sha256Hex(covBytes) };
      writeFileSync(join(pkg.dir, ARTWORK_FILES.manifest), `${JSON.stringify(pkg.manifest, null, 2)}\n`);
      expect(() => verifyLocalArtworkDir(pkg.dir)).toThrow(/unexpected field/i);
    } finally {
      rmSync(pkg.dir, { recursive: true, force: true });
    }
  });
});

describe("artwork gate & CLI: zero-tolerance & strict compaction (S8)", () => {
  test("enforces hard failures (exit 1), review halts (exit 2), and S8 compaction metadata immutability", () => {
    const g1 = parseArtworkManifest(JSON.parse(readFileSync(join(FIXTURE_ROOT, "g1", ARTWORK_FILES.manifest), "utf8")));
    const c1 = parseArtworkCoverage(JSON.parse(readFileSync(join(FIXTURE_ROOT, "g1", ARTWORK_FILES.coverage), "utf8")));
    expect(evaluateArtworkGate(g1, c1).exitCode).toBe(EXIT_OK);

    const badDecode = structuredClone(c1);
    badDecode.skippedSummary.decodeErrors = 1;
    expect(evaluateArtworkGate(g1, badDecode).exitCode).toBe(EXIT_ERROR);

    const lockedRel = structuredClone(c1);
    lockedRel.skippedSummary.lockedEncryptedReleased = 1;
    expect(evaluateArtworkGate(g1, lockedRel).exitCode).toBe(EXIT_DRIFT);

    const g2 = parseArtworkManifest(JSON.parse(readFileSync(join(FIXTURE_ROOT, "g2", ARTWORK_FILES.manifest), "utf8")));
    const g3 = parseArtworkManifest(JSON.parse(readFileSync(join(FIXTURE_ROOT, "g3", ARTWORK_FILES.manifest), "utf8")));
    const c3 = parseArtworkCoverage(JSON.parse(readFileSync(join(FIXTURE_ROOT, "g3", ARTWORK_FILES.coverage), "utf8")));
    g2.producer.commit = "2".repeat(40);
    g3.producer.commit = "3".repeat(40);
    const mutated = structuredClone(g3);
    mutated.readingPairing.readingSnapshot = "0".repeat(64);

    const base2 = {
      tag: artworkTag(g2.versions.res, g2.revision),
      res: g2.versions.res,
      revision: g2.revision,
      manifest: g2,
      manifestSha256: "f".repeat(64),
    };
    expect(evaluateArtworkGate(g3, c3, { baseline: base2 }).exitCode).toBe(EXIT_OK);
    expect(evaluateArtworkGate(mutated, c3, { baseline: base2 }).exitCode).toBe(EXIT_ERROR);
    expect(judgeArtworkPublication(mutated, base2, { explicitRevision: 2 }).ok).toBe(false);
  });

  test("S8 CLI: artwork build rejects --publish-kind compaction", async () => {
    const code = await runArtworkCli([
      "build",
      "--out",
      join(tmpdir(), "efdp-unused-out"),
      "--vfs-root",
      tmpdir(),
      "--res",
      "initial_1000-1_main_1000-1",
      "--publish-kind",
      "compaction",
    ]);
    expect(code).toBe(EXIT_ERROR);
  });
});

describe("artwork publisher: 3-stage, S6 up_to_date, B1, B3, B5", () => {
  test("executes 3-stage publish, enforces 4-way build+acceptance binding, and S6 short-circuits identical rerun", async () => {
    const pkg = copyFixture("g1", { commit: "a".repeat(40) });
    const reportDir = mkdtempSync(join(tmpdir(), "efdp-art-rpt-"));
    try {
      const store = makeMemoryStore();
      const reportPath = writeBuildReport(reportDir, pkg);
      const acceptancePath = writeAcceptanceReport(reportDir, pkg);

      const dry = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: false, deps: store.deps,
      });
      expect(dry).toMatchObject({ status: "dry_run", exitCode: EXIT_OK });
      expect(store.steps).toEqual([]);

      // B1: missing or mismatched build report refused on --execute
      const noReport = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true, acceptanceReportPath: acceptancePath, deps: store.deps,
      });
      expect(noReport).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });

      const badReportPath = join(reportDir, "bad-report.json");
      writeFileSync(badReportPath, JSON.stringify({ tag: pkg.tag, generation: pkg.manifest.generation, manifestSha256: "0".repeat(64) }));
      const badReport = await publishArtworkRelease({
        dir: pkg.dir,
        repo: REPO,
        registerBaseline: true,
        execute: true,
        buildReportPath: badReportPath,
        acceptanceReportPath: acceptancePath,
        deps: store.deps,
      });
      expect(badReport).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(badReport.reason).toContain("manifestSha256");

      const pub = await publishArtworkRelease({
        dir: pkg.dir,
        repo: REPO,
        registerBaseline: true,
        execute: true,
        buildReportPath: reportPath,
        acceptanceReportPath: acceptancePath,
        deps: store.deps,
      });
      expect(pub).toMatchObject({ status: "published", exitCode: EXIT_OK });
      expect(store.steps).toEqual(["createDraft", "setPrerelease", "promoteRegular"]);

      // S6: Identical candidate re-run returns up_to_date BEFORE refusing existing tag
      const noop = await publishArtworkRelease({
        dir: pkg.dir,
        repo: REPO,
        execute: true,
        buildReportPath: reportPath,
        acceptanceReportPath: acceptancePath,
        deps: store.deps,
      });
      expect(noop).toMatchObject({ status: "up_to_date", exitCode: EXIT_OK });
    } finally {
      rmSync(pkg.dir, { recursive: true, force: true });
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("B1: halts candidate built without --baseline-dir (exit 2) and unblocks matching approvedRemovedIds", async () => {
    const g1 = copyFixture("g1", { commit: "a".repeat(40) });
    const g2NoBase = copyFixture("g2", {
      commit: "b".repeat(40),
      mutateCoverage: (cov) => {
        cov.diff = { baselineTag: null, baselineManifestSha256: null, addedIds: 9, removedIds: 0, changedObjectIds: 0, changedBindingIds: 0 };
      },
    });
    const g2Linked = copyFixture("g2", {
      commit: "b".repeat(40),
      mutateCoverage: (cov) => {
        cov.diff.baselineTag = g1.tag;
        cov.diff.baselineManifestSha256 = g1.manifestSha256;
      },
    });
    try {
      const store = makeMemoryStore();
      store.publishFixtureIntoStore(g1);

      const noBaseRes = await publishArtworkRelease({ dir: g2NoBase.dir, repo: REPO, execute: false, deps: store.deps });
      expect(noBaseRes).toMatchObject({ status: "refused", exitCode: EXIT_DRIFT });

      const unapproved = await publishArtworkRelease({ dir: g2Linked.dir, repo: REPO, execute: false, deps: store.deps });
      expect(unapproved).toMatchObject({ status: "refused", exitCode: EXIT_DRIFT });
      expect(unapproved.reason).toContain(G1_TO_G2_REMOVED_ID);

      const approved = await publishArtworkRelease({
        dir: g2Linked.dir, repo: REPO, execute: false, approvedRemovedIds: new Set([G1_TO_G2_REMOVED_ID]), deps: store.deps,
      });
      expect(approved).toMatchObject({ status: "dry_run", exitCode: EXIT_OK });
    } finally {
      rmSync(g1.dir, { recursive: true, force: true });
      rmSync(g2NoBase.dir, { recursive: true, force: true });
      rmSync(g2Linked.dir, { recursive: true, force: true });
    }
  });

  test("B3: refuses pre-existing Git tag, deletes confirmed draft on failure, and NEVER deletes prerelease", async () => {
    const pkg = copyFixture("g1", { commit: "a".repeat(40) });
    const reportDir = mkdtempSync(join(tmpdir(), "efdp-art-b3-"));
    try {
      const reportPath = writeBuildReport(reportDir, pkg);
      const acceptancePath = writeAcceptanceReport(reportDir, pkg);

      const orphanStore = makeMemoryStore();
      orphanStore.existingTags.add(pkg.tag);
      const orphanRes = await publishArtworkRelease({
        dir: pkg.dir,
        repo: REPO,
        registerBaseline: true,
        execute: true,
        buildReportPath: reportPath,
        acceptanceReportPath: acceptancePath,
        deps: orphanStore.deps,
      });
      expect(orphanRes).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(orphanRes.reason).toContain("git tag");
      expect(orphanStore.steps).toEqual([]);

      // Failure while still a draft cleans up the owned draft
      const draftFailStore = makeMemoryStore();
      draftFailStore.deps.setPrerelease = async () => {
        throw new Error("transient failure before server flipped");
      };
      await expect(
        publishArtworkRelease({
          dir: pkg.dir,
          repo: REPO,
          registerBaseline: true,
          execute: true,
          buildReportPath: reportPath,
          acceptanceReportPath: acceptancePath,
          deps: draftFailStore.deps,
        }),
      ).rejects.toThrow(/transient failure/);
      expect(draftFailStore.steps).toEqual(["createDraft", "deleteDraft:101"]);

      // Replacement draft (different databaseId) or missing databaseId MUST NOT trigger deleteDraft
      const replacedStore = makeMemoryStore();
      replacedStore.deps.setPrerelease = async (_repo, tag) => {
        const rel = replacedStore.releases.get(tag)!;
        rel.databaseId = 999; // Replaced by another publisher's draft
        throw new Error("setPrerelease failed after concurrent replacement");
      };
      await expect(
        publishArtworkRelease({
          dir: pkg.dir,
          repo: REPO,
          registerBaseline: true,
          execute: true,
          buildReportPath: reportPath,
          acceptanceReportPath: acceptancePath,
          deps: replacedStore.deps,
        }),
      ).rejects.toThrow(/nothing was removed/i);
      expect(replacedStore.steps).toEqual(["createDraft"]);

      const missingIdStore = makeMemoryStore();
      missingIdStore.deps.setPrerelease = async (_repo, tag) => {
        const rel = missingIdStore.releases.get(tag)!;
        rel.databaseId = undefined;
        throw new Error("probe omitted databaseId");
      };
      await expect(
        publishArtworkRelease({
          dir: pkg.dir,
          repo: REPO,
          registerBaseline: true,
          execute: true,
          buildReportPath: reportPath,
          acceptanceReportPath: acceptancePath,
          deps: missingIdStore.deps,
        }),
      ).rejects.toThrow(/nothing was removed/i);
      expect(missingIdStore.steps).toEqual(["createDraft"]);

      // Real gh deleteDraft always deletes strictly by numeric ID (never --cleanup-tag),
      // createDraft preserves 64-bit decimal ID strings and binds uploads & cleanup strictly to that ID.
      const recordedDeleteArgs: string[][] = [];
      const ghDel = defaultArtworkPublishDeps({
        async run(args) {
          recordedDeleteArgs.push(args);
          return "";
        },
      });
      await ghDel.deleteDraft(REPO, pkg.tag, "9007199254740993");
      expect(recordedDeleteArgs).toEqual([
        ["api", "-X", "DELETE", `repos/${REPO}/releases/9007199254740993`],
      ]);

      // Transport-level upload failure with unquoted adjacent 64-bit ID (9007199254740992 vs ...93) MUST NOT DELETE
      const uploadFailCalls: string[][] = [];
      const ghUploadMismatch = defaultArtworkPublishDeps({
        async run(args) {
          uploadFailCalls.push(args);
          if (args[0] === "api" && args[1] === "-X" && args[2] === "POST" && args[3] === `repos/${REPO}/releases`) {
            return "9007199254740992\n";
          }
          if (args.some((a) => a.includes("uploads.github.com"))) {
            throw new Error("upload boom");
          }
          if (args[0] === "api" && args[1] === `repos/${REPO}/releases/9007199254740992`) {
            return '{"id":9007199254740993,"draft":true,"prerelease":false}';
          }
          return "";
        },
      });
      await expect(
        ghUploadMismatch.createDraft(REPO, pkg.tag, "a".repeat(40), "notes", [join(pkg.dir, ARTWORK_FILES.manifest)]),
      ).rejects.toThrow(/upload boom/);
      expect(uploadFailCalls.some((c) => c.includes("DELETE"))).toBe(false);
      expect(
        uploadFailCalls.some((c) => c.some((a) => a.includes("releases/9007199254740992/assets?"))),
      ).toBe(true);

      // fetchRelease preserves unquoted adjacent 64-bit databaseId losslessly
      const ghBigId = defaultArtworkPublishDeps({
        async run() {
          return `{"tagName":"${pkg.tag}","isDraft":true,"isPrerelease":false,"databaseId":9007199254740993,"assets":[]}`;
        },
      });
      const bigRel = await ghBigId.fetchRelease(REPO, pkg.tag);
      expect(bigRel?.databaseId).toBe("9007199254740993");

      // Server flips draft -> prerelease, then CLI errors -> NEVER deleteDraft
      const raceStore = makeMemoryStore();
      const origSetPre = raceStore.deps.setPrerelease;
      raceStore.deps.setPrerelease = async (repo, tag, databaseId) => {
        await origSetPre(repo, tag, databaseId);
        throw new Error("network reset after server flipped prerelease");
      };
      await expect(
        publishArtworkRelease({
          dir: pkg.dir,
          repo: REPO,
          registerBaseline: true,
          execute: true,
          buildReportPath: reportPath,
          acceptanceReportPath: acceptancePath,
          deps: raceStore.deps,
        }),
      ).rejects.toThrow(/nothing was removed.*prerelease/i);
      expect(raceStore.steps).not.toContain("deleteDraft");
    } finally {
      rmSync(pkg.dir, { recursive: true, force: true });
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("B5: rejects 0-byte or manifest-mismatched reused historical parts", async () => {
    const g1 = copyFixture("g1", { commit: "a".repeat(40) });
    const g2 = copyFixture("g2", {
      commit: "b".repeat(40),
      mutateCoverage: (cov) => {
        cov.diff.baselineTag = g1.tag;
        cov.diff.baselineManifestSha256 = g1.manifestSha256;
      },
    });
    try {
      const zeroStore = makeMemoryStore();
      zeroStore.publishFixtureIntoStore(g1);
      zeroStore.releases.get(g1.tag)!.assets.find((a) => a.name.endsWith(".zip"))!.size = 0;
      const zeroRes = await publishArtworkRelease({
        dir: g2.dir, repo: REPO, execute: false, approvedRemovedIds: new Set([G1_TO_G2_REMOVED_ID]), deps: zeroStore.deps,
      });
      expect(zeroRes).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(zeroRes.reason).toContain("size 0");

      const mismatchStore = makeMemoryStore();
      mismatchStore.publishFixtureIntoStore(g1);
      const mUrl = mismatchStore.releases.get(g1.tag)!.assets.find((a) => a.name === ARTWORK_FILES.manifest)!.url;
      const tamperedG1 = structuredClone(g1.manifest);
      tamperedG1.parts[0]!.bytes += 1;
      mismatchStore.filesByUrl.set(mUrl, Buffer.from(`${JSON.stringify(tamperedG1, null, 2)}\n`));
      const mmRes = await publishArtworkRelease({
        dir: g2.dir, repo: REPO, execute: false, approvedRemovedIds: new Set([G1_TO_G2_REMOVED_ID]), deps: mismatchStore.deps,
      });
      expect(mmRes).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(mmRes.reason).toContain("does not match manifest");
    } finally {
      rmSync(g1.dir, { recursive: true, force: true });
      rmSync(g2.dir, { recursive: true, force: true });
    }
  });
});

describe("defaultArtworkPublishDeps: S1 --slurp & B2 fetchRelease without isLatest", () => {
  test("S1: passes --paginate --slurp and flattens multi-page release arrays", async () => {
    const calls: string[][] = [];
    const deps = defaultArtworkPublishDeps({
      async run(args) {
        calls.push(args);
        return JSON.stringify([
          [{ tag_name: "artwork-initial_1000-1_main_1000-1-r1", draft: false, prerelease: false, assets: [] }],
          [{ tag_name: "artwork-initial_1000-2_main_1000-2-r1", draft: false, prerelease: false, assets: [] }],
        ]);
      },
    });
    const list = await deps.listReleases(REPO);
    expect(calls[0]).toContain("--paginate");
    expect(calls[0]).toContain("--slurp");
    expect(list.map((r) => r.tag)).toEqual([
      "artwork-initial_1000-1_main_1000-1-r1",
      "artwork-initial_1000-2_main_1000-2-r1",
    ]);
  });

  test("B2: omits unsupported isLatest flag, maps 404 to null, and throws on auth/network errors", async () => {
    const calls: string[][] = [];
    const okDeps = defaultArtworkPublishDeps({
      async run(args) {
        calls.push(args);
        if (args[0] === "release" && args[1] === "view") {
          return JSON.stringify({
            tagName: "artwork-initial_1000-1_main_1000-1-r1",
            isDraft: false,
            isPrerelease: false,
            assets: [],
          });
        }
        if (args[0] === "api" && args[1]?.endsWith("/releases/latest")) {
          throw new Error("gh: Not Found (HTTP 404)");
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
    });
    const rel = await okDeps.fetchRelease(REPO, "artwork-initial_1000-1_main_1000-1-r1");
    expect(calls[0]?.join(" ")).not.toContain("isLatest");
    expect(rel).toMatchObject({ isDraft: false, isPrerelease: false, isLatest: false });

    const notFoundDeps = defaultArtworkPublishDeps({
      async run() {
        throw new Error("release not found");
      },
    });
    expect(await notFoundDeps.fetchRelease(REPO, "artwork-initial_1000-1_main_1000-1-r1")).toBeNull();

    const authErrDeps = defaultArtworkPublishDeps({
      async run() {
        throw new Error("gh: Bad credentials (HTTP 401)");
      },
    });
    await expect(authErrDeps.fetchRelease(REPO, "artwork-initial_1000-1_main_1000-1-r1")).rejects.toThrow(/401/);
  });
});
