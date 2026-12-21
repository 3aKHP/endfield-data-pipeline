import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { runArtworkCli } from "../../src/artwork/cli.js";
import {
  ARTWORK_FILES,
  artworkTag,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  sha256Hex,
  type ArtworkCoverage,
  type ArtworkIndex,
  type ArtworkManifest,
} from "../../src/artwork/contract.js";
import { evaluateArtworkGate } from "../../src/artwork/gate.js";
import {
  defaultArtworkPublishDeps,
  judgeArtworkPublication,
  publishArtworkRelease,
  verifyLocalArtworkDir,
  type ArtworkPublishDeps,
  type PublishedArtworkRelease,
} from "../../src/artwork/publish.js";
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from "../../src/reading/exit.js";

const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
const REPO = "3aKHP/endfield-data-pipeline";
const G1_TO_G2_REMOVED_ID = "art:character:potential:chr_0000_fixture:pic_3";

interface FixtureCopy {
  dir: string;
  tag: string;
  manifest: ArtworkManifest;
  manifestSha256: string;
  coverage: ArtworkCoverage;
  index: ArtworkIndex;
}

function copyFixture(
  name: "g1" | "g2" | "g3",
  opts: { commit?: string | null; mutateCoverage?: (cov: ArtworkCoverage) => void } = {},
): FixtureCopy {
  const src = join(FIXTURE_ROOT, name);
  const dst = mkdtempSync(join(tmpdir(), `efdp-art-pub-${name}-`));
  const manifest = parseArtworkManifest(JSON.parse(readFileSync(join(src, ARTWORK_FILES.manifest), "utf8")));
  const coverage = parseArtworkCoverage(JSON.parse(readFileSync(join(src, ARTWORK_FILES.coverage), "utf8")));
  if (opts.commit !== undefined) manifest.producer.commit = opts.commit;
  if (opts.mutateCoverage) opts.mutateCoverage(coverage);

  const covBytes = Buffer.from(`${JSON.stringify(coverage, null, 2)}\n`, "utf8");
  writeFileSync(join(dst, ARTWORK_FILES.coverage), covBytes);
  manifest.coverage = { bytes: covBytes.length, sha256: sha256Hex(covBytes) };

  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(join(dst, ARTWORK_FILES.manifest), manifestBytes);
  copyFileSync(join(src, ARTWORK_FILES.indexGzip), join(dst, ARTWORK_FILES.indexGzip));
  const tag = artworkTag(manifest.versions.res, manifest.revision);
  for (const part of manifest.parts) {
    if (part.releaseTag === tag) copyFileSync(join(src, part.asset), join(dst, part.asset));
  }
  const index = parseArtworkIndex(
    JSON.parse(gunzipSync(readFileSync(join(dst, ARTWORK_FILES.indexGzip))).toString("utf8")),
  );
  return { dir: dst, tag, manifest, manifestSha256: sha256Hex(manifestBytes), coverage, index };
}

function writeBuildReport(dir: string, pkg: FixtureCopy): string {
  const path = join(dir, "build-report.json");
  writeFileSync(
    path,
    JSON.stringify({
      tag: pkg.tag,
      publishKind: pkg.manifest.publishKind,
      generation: pkg.manifest.generation,
      buildFingerprint: pkg.manifest.buildFingerprint,
      manifestSha256: pkg.manifestSha256,
      diff: {
        baselineTag: pkg.coverage.diff.baselineTag,
        baselineManifestSha256: pkg.coverage.diff.baselineManifestSha256,
      },
    }),
  );
  return path;
}

function makeMemoryStore() {
  const steps: string[] = [];
  const releases = new Map<string, PublishedArtworkRelease>();
  const filesByUrl = new Map<string, Buffer>();
  const existingTags = new Set<string>();

  const publishFixtureIntoStore = (pkg: FixtureCopy, overrides: Partial<PublishedArtworkRelease> = {}) => {
    const names = [
      ARTWORK_FILES.manifest,
      ARTWORK_FILES.indexGzip,
      ARTWORK_FILES.coverage,
      ...pkg.manifest.parts.filter((p) => p.releaseTag === pkg.tag).map((p) => p.asset),
    ];
    const assets = names.map((name) => {
      const buf = readFileSync(join(pkg.dir, name));
      const url = `https://example.test/${pkg.tag}/${name}`;
      filesByUrl.set(url, buf);
      return { name, url, size: buf.length };
    });
    releases.set(pkg.tag, {
      tag: pkg.tag,
      res: pkg.manifest.versions.res,
      revision: pkg.manifest.revision,
      isDraft: false,
      isPrerelease: false,
      isLatest: false,
      assets,
      ...overrides,
    });
    existingTags.add(pkg.tag);
  };

  const deps: ArtworkPublishDeps = {
    async listReleases() {
      return [...releases.values()];
    },
    async downloadUrl(url, _maxBytes, destPath) {
      const buf = filesByUrl.get(url);
      if (!buf) throw new Error(`404 ${url}`);
      writeFileSync(destPath, buf);
    },
    async createDraft(_repo, tag, _commit, _notes, files) {
      steps.push("createDraft");
      const assets = files.map((f) => {
        const name = basename(f);
        const buf = readFileSync(f);
        const url = `https://example.test/${tag}/${name}`;
        filesByUrl.set(url, buf);
        return { name, url, size: buf.length };
      });
      const manifest = parseArtworkManifest(JSON.parse(readFileSync(files[0]!, "utf8")));
      releases.set(tag, {
        tag,
        res: manifest.versions.res,
        revision: manifest.revision,
        isDraft: true,
        isPrerelease: false,
        isLatest: false,
        assets,
      });
      existingTags.add(tag);
    },
    async setPrerelease(_repo, tag) {
      steps.push("setPrerelease");
      const rel = releases.get(tag)!;
      rel.isDraft = false;
      rel.isPrerelease = true;
    },
    async promoteRegular(_repo, tag) {
      steps.push("promoteRegular");
      const rel = releases.get(tag)!;
      rel.isDraft = false;
      rel.isPrerelease = false;
      rel.isLatest = false;
    },
    async deleteDraft(_repo, tag) {
      steps.push("deleteDraft");
      releases.delete(tag);
      existingTags.delete(tag);
    },
    async fetchRelease(_repo, tag) {
      return releases.get(tag) ?? null;
    },
    async tagExists(_repo, tag) {
      return existingTags.has(tag);
    },
  };

  return { steps, releases, filesByUrl, existingTags, publishFixtureIntoStore, deps };
}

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

    // S8: compaction with mutated readingSnapshot (same generation) is rejected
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
  test("executes 3-stage publish, enforces 4-way build report binding, and S6 short-circuits identical rerun", async () => {
    const pkg = copyFixture("g1", { commit: "a".repeat(40) });
    const reportDir = mkdtempSync(join(tmpdir(), "efdp-art-rpt-"));
    try {
      const store = makeMemoryStore();
      const reportPath = writeBuildReport(reportDir, pkg);

      const dry = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: false, deps: store.deps,
      });
      expect(dry).toMatchObject({ status: "dry_run", exitCode: EXIT_OK });
      expect(store.steps).toEqual([]);

      // B1: missing or mismatched build report refused on --execute
      const noReport = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true, deps: store.deps,
      });
      expect(noReport).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });

      const badReportPath = join(reportDir, "bad-report.json");
      writeFileSync(badReportPath, JSON.stringify({ tag: pkg.tag, generation: pkg.manifest.generation, manifestSha256: "0".repeat(64) }));
      const badReport = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true, buildReportPath: badReportPath, deps: store.deps,
      });
      expect(badReport).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(badReport.reason).toContain("manifestSha256");

      const pub = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true, buildReportPath: reportPath, deps: store.deps,
      });
      expect(pub).toMatchObject({ status: "published", exitCode: EXIT_OK });
      expect(store.steps).toEqual(["createDraft", "setPrerelease", "promoteRegular"]);

      // S6: Identical candidate re-run returns up_to_date BEFORE refusing existing tag
      const noop = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, execute: true, buildReportPath: reportPath, deps: store.deps,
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

      const orphanStore = makeMemoryStore();
      orphanStore.existingTags.add(pkg.tag);
      const orphanRes = await publishArtworkRelease({
        dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true, buildReportPath: reportPath, deps: orphanStore.deps,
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
          dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true, buildReportPath: reportPath, deps: draftFailStore.deps,
        }),
      ).rejects.toThrow(/transient failure/);
      expect(draftFailStore.steps).toEqual(["createDraft", "deleteDraft"]);

      // Server flips draft -> prerelease, then CLI errors -> NEVER deleteDraft
      const raceStore = makeMemoryStore();
      const origSetPre = raceStore.deps.setPrerelease;
      raceStore.deps.setPrerelease = async (repo, tag) => {
        await origSetPre(repo, tag);
        throw new Error("network reset after server flipped prerelease");
      };
      await expect(
        publishArtworkRelease({
          dir: pkg.dir, repo: REPO, registerBaseline: true, execute: true, buildReportPath: reportPath, deps: raceStore.deps,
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
      // 0-byte historical part asset
      const zeroStore = makeMemoryStore();
      zeroStore.publishFixtureIntoStore(g1);
      zeroStore.releases.get(g1.tag)!.assets.find((a) => a.name.endsWith(".zip"))!.size = 0;
      const zeroRes = await publishArtworkRelease({
        dir: g2.dir, repo: REPO, execute: false, approvedRemovedIds: new Set([G1_TO_G2_REMOVED_ID]), deps: zeroStore.deps,
      });
      expect(zeroRes).toMatchObject({ status: "refused", exitCode: EXIT_ERROR });
      expect(zeroRes.reason).toContain("size 0");

      // Valid historical manifest declaring a different byte size for the reused part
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
