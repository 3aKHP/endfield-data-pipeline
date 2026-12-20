import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ARTWORK_FILES,
  artworkTag,
  parseArtworkCoverage,
  parseArtworkManifest,
  sha256Hex,
  type ArtworkManifest,
} from "../../src/artwork/contract.js";
import { evaluateArtworkGate } from "../../src/artwork/gate.js";
import {
  judgeArtworkPublication,
  publishArtworkRelease,
  type ArtworkPublishDeps,
  type PublishedArtworkRelease,
} from "../../src/artwork/publish.js";
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from "../../src/reading/exit.js";

const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");

function copyFixtureWithCommit(name: "g1" | "g2" | "g3", commit: string | null): {
  dir: string;
  manifest: ArtworkManifest;
  manifestSha256: string;
} {
  const src = join(FIXTURE_ROOT, name);
  const dst = mkdtempSync(join(tmpdir(), `efdp-art-pub-${name}-`));
  const manifest = parseArtworkManifest(
    JSON.parse(readFileSync(join(src, ARTWORK_FILES.manifest), "utf8")),
  );
  manifest.producer.commit = commit;
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(join(dst, ARTWORK_FILES.manifest), manifestBytes);
  copyFileSync(join(src, ARTWORK_FILES.indexGzip), join(dst, ARTWORK_FILES.indexGzip));
  copyFileSync(join(src, ARTWORK_FILES.coverage), join(dst, ARTWORK_FILES.coverage));
  const tag = artworkTag(manifest.versions.res, manifest.revision);
  for (const part of manifest.parts) {
    if (part.releaseTag === tag) {
      copyFileSync(join(src, part.asset), join(dst, part.asset));
    }
  }
  return { dir: dst, manifest, manifestSha256: sha256Hex(manifestBytes) };
}

describe("artwork gate: zero-tolerance & regression checks", () => {
  test("enforces hard failures (exit 1) and review-required halts (exit 2)", () => {
    const manifest = parseArtworkManifest(
      JSON.parse(readFileSync(join(FIXTURE_ROOT, "g1", ARTWORK_FILES.manifest), "utf8")),
    );
    const coverage = parseArtworkCoverage(
      JSON.parse(readFileSync(join(FIXTURE_ROOT, "g1", ARTWORK_FILES.coverage), "utf8")),
    );

    expect(evaluateArtworkGate(manifest, coverage).exitCode).toBe(EXIT_OK);

    // Hard failure: decodeErrors > 0
    const badDecode = structuredClone(coverage);
    badDecode.skippedSummary.decodeErrors = 1;
    expect(evaluateArtworkGate(manifest, badDecode).exitCode).toBe(EXIT_ERROR);

    // Hard failure: empty enabled group
    const emptyGroup = structuredClone(coverage);
    emptyGroup.groups.sns.artworks = 0;
    expect(evaluateArtworkGate(manifest, emptyGroup).exitCode).toBe(EXIT_ERROR);

    // Review halt: lockedEncryptedReleased > 0
    const lockedRel = structuredClone(coverage);
    lockedRel.skippedSummary.lockedEncryptedReleased = 1;
    expect(evaluateArtworkGate(manifest, lockedRel).exitCode).toBe(EXIT_DRIFT);

    // Review halt: unknownEligibility > 0
    const unknownElig = structuredClone(coverage);
    unknownElig.skippedSummary.unknownEligibility = 1;
    expect(evaluateArtworkGate(manifest, unknownElig).exitCode).toBe(EXIT_DRIFT);

    // Review halt: removedIds > 0 unless explicitly approved
    const removed = structuredClone(coverage);
    removed.diff.removedIds = 1;
    expect(
      evaluateArtworkGate(manifest, removed, { removedIds: ["art:character:potential:x:pic_3"] }).exitCode,
    ).toBe(EXIT_DRIFT);
    expect(
      evaluateArtworkGate(manifest, removed, {
        removedIds: ["art:character:potential:x:pic_3"],
        approvedRemovedIds: new Set(["art:character:potential:x:pic_3"]),
      }).exitCode,
    ).toBe(EXIT_OK);
  });
});

describe("artwork publisher: judgement & 3-stage release", () => {
  test("judgeArtworkPublication enforces baseline registration, monotonic versions, no-op short-circuit, and compaction rules", () => {
    const g1 = parseArtworkManifest(
      JSON.parse(readFileSync(join(FIXTURE_ROOT, "g1", ARTWORK_FILES.manifest), "utf8")),
    );
    const g2 = parseArtworkManifest(
      JSON.parse(readFileSync(join(FIXTURE_ROOT, "g2", ARTWORK_FILES.manifest), "utf8")),
    );
    const g3 = parseArtworkManifest(
      JSON.parse(readFileSync(join(FIXTURE_ROOT, "g3", ARTWORK_FILES.manifest), "utf8")),
    );
    g1.producer.commit = "1".repeat(40);
    g2.producer.commit = "2".repeat(40);
    g3.producer.commit = "3".repeat(40);

    // Dirty tree refused
    const dirty = structuredClone(g1);
    dirty.producer.commit = null;
    expect(judgeArtworkPublication(dirty, null, { registerBaseline: true }).ok).toBe(false);

    // Cold start requires --register-baseline
    expect(judgeArtworkPublication(g1, null).ok).toBe(false);
    expect(judgeArtworkPublication(g1, null, { registerBaseline: true })).toMatchObject({
      ok: true,
      kind: "first",
    });

    const base1 = { tag: artworkTag(g1.versions.res, g1.revision), res: g1.versions.res, revision: g1.revision, manifest: g1 };
    // Same content -> short-circuit
    const same = judgeArtworkPublication(g1, base1);
    expect(same.ok).toBe(false);
    expect(same.ok ? false : same.shortCircuit).toBe(true);

    // Newer version -> new_version
    expect(judgeArtworkPublication(g2, base1)).toMatchObject({ ok: true, kind: "new_version" });

    // Compaction on same version -> requires explicit higher revision and matching generation
    const base2 = { tag: artworkTag(g2.versions.res, g2.revision), res: g2.versions.res, revision: g2.revision, manifest: g2 };
    expect(judgeArtworkPublication(g3, base2).ok).toBe(false);
    expect(judgeArtworkPublication(g3, base2, { explicitRevision: 2 })).toMatchObject({
      ok: true,
      kind: "compaction",
    });
  });

  test("executes 3-stage publish (draft -> prerelease anonymous verify -> regular non-latest) and prevents clobbering", async () => {
    const pkg = copyFixtureWithCommit("g1", "a".repeat(40));
    try {
      const steps: string[] = [];
      const releases = new Map<string, PublishedArtworkRelease>();
      const uploadedFiles = new Map<string, Buffer>();

      const deps: ArtworkPublishDeps = {
        async listReleases() {
          return [...releases.values()];
        },
        async downloadUrl(url, _maxBytes, destPath) {
          const name = url.split("/").at(-1)!;
          const buf = uploadedFiles.get(name);
          if (!buf) throw new Error(`404 ${url}`);
          writeFileSync(destPath, buf);
        },
        async createDraft(_repo, tag, _commit, _notes, files) {
          steps.push("createDraft");
          const assets = files.map((f) => {
            const name = f.split("/").at(-1)!;
            uploadedFiles.set(name, readFileSync(f));
            return { name, url: `https://example.test/${tag}/${name}` };
          });
          releases.set(tag, {
            tag,
            res: pkg.manifest.versions.res,
            revision: pkg.manifest.revision,
            isDraft: true,
            isPrerelease: false,
            isLatest: false,
            assets,
            manifest: pkg.manifest,
            manifestSha256: pkg.manifestSha256,
          });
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
        },
        async fetchRelease(_repo, tag) {
          return releases.get(tag) ?? null;
        },
      };

      // 1. Dry-run creates nothing
      const dry = await publishArtworkRelease({
        dir: pkg.dir,
        repo: "3aKHP/endfield-data-pipeline",
        registerBaseline: true,
        execute: false,
        deps,
      });
      expect(dry.status).toBe("dry_run");
      expect(steps).toEqual([]);

      // 2. Real execute runs all 3 stages
      const pub = await publishArtworkRelease({
        dir: pkg.dir,
        repo: "3aKHP/endfield-data-pipeline",
        registerBaseline: true,
        execute: true,
        deps,
      });
      expect(pub.status).toBe("published");
      expect(steps).toEqual(["createDraft", "setPrerelease", "promoteRegular"]);

      // 3. Re-publishing existing tag is refused (never clobbers)
      const again = await publishArtworkRelease({
        dir: pkg.dir,
        repo: "3aKHP/endfield-data-pipeline",
        execute: true,
        deps,
      });
      expect(again.status).toBe("refused");
      expect(again.reason).toContain("already exists");
    } finally {
      rmSync(pkg.dir, { recursive: true, force: true });
    }
  });

  test("rejects reused historical parts pointing to a prerelease release", async () => {
    const g1 = copyFixtureWithCommit("g1", "a".repeat(40));
    const g2 = copyFixtureWithCommit("g2", "b".repeat(40));
    try {
      const g1Tag = artworkTag(g1.manifest.versions.res, g1.manifest.revision);
      const deps: ArtworkPublishDeps = {
        async listReleases() {
          return [
            {
              tag: g1Tag,
              res: g1.manifest.versions.res,
              revision: g1.manifest.revision,
              isDraft: false,
              isPrerelease: true, // Illegal for historical dependency!
              assets: g1.manifest.parts.map((p) => ({ name: p.asset, url: `https://example.test/${p.asset}` })),
            },
          ];
        },
        async downloadUrl() {
          throw new Error("should not download");
        },
        async createDraft() {},
        async setPrerelease() {},
        async promoteRegular() {},
        async deleteDraft() {},
        async fetchRelease() {
          return null;
        },
      };

      const res = await publishArtworkRelease({
        dir: g2.dir,
        repo: "3aKHP/endfield-data-pipeline",
        execute: false,
        deps,
      });
      expect(res.status).toBe("refused");
      expect(res.reason).toContain("non-regular");
    } finally {
      rmSync(g1.dir, { recursive: true, force: true });
      rmSync(g2.dir, { recursive: true, force: true });
    }
  });
});
