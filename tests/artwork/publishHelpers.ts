/** Shared fixture/mock-store helpers for artwork publish & gate tests. */
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gunzipSync } from "node:zlib";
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
import type { ArtworkPublishDeps, PublishedArtworkRelease } from "../../src/artwork/publish.js";

export const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
export const REPO = "3aKHP/endfield-data-pipeline";
export const G1_TO_G2_REMOVED_ID = "art:character:potential:chr_0000_fixture:pic_3";

export interface FixtureCopy {
  dir: string;
  tag: string;
  manifest: ArtworkManifest;
  manifestSha256: string;
  coverage: ArtworkCoverage;
  index: ArtworkIndex;
}

export function copyFixture(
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

export function writeBuildReport(
  dir: string,
  pkg: FixtureCopy,
  overrides: Record<string, unknown> = {},
): string {
  const path = join(dir, "build-report.json");
  writeFileSync(
    path,
    JSON.stringify({
      tag: pkg.tag,
      publishKind: pkg.manifest.publishKind,
      generation: pkg.manifest.generation,
      buildFingerprint: pkg.manifest.buildFingerprint,
      manifestSha256: pkg.manifestSha256,
      baselineTag: pkg.coverage.diff.baselineTag,
      baselineManifestSha256: pkg.coverage.diff.baselineManifestSha256,
      diff: {
        baselineTag: pkg.coverage.diff.baselineTag,
        baselineManifestSha256: pkg.coverage.diff.baselineManifestSha256,
      },
      ...overrides,
    }),
  );
  return path;
}

export function writeAcceptanceReport(
  dir: string,
  pkg: Pick<FixtureCopy, "tag" | "manifest" | "manifestSha256" | "coverage">,
  overrides: Record<string, unknown> = {},
  filename = "acceptance.json",
): string {
  const path = join(dir, filename);
  writeFileSync(
    path,
    JSON.stringify({
      ok: true,
      tag: pkg.tag,
      generation: pkg.manifest.generation,
      manifestSha256: pkg.manifestSha256,
      baselineTag: pkg.coverage.diff.baselineTag,
      baselineManifestSha256: pkg.coverage.diff.baselineManifestSha256,
      ...overrides,
    }),
  );
  return path;
}

export function makeMemoryStore() {
  const steps: string[] = [];
  const releases = new Map<string, PublishedArtworkRelease>();
  const filesByUrl = new Map<string, Buffer>();
  const existingTags = new Set<string>();
  let nextReleaseId = 100;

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
      const databaseId = ++nextReleaseId;
      releases.set(tag, {
        tag,
        res: manifest.versions.res,
        revision: manifest.revision,
        isDraft: true,
        isPrerelease: false,
        isLatest: false,
        databaseId,
        assets,
      });
      existingTags.add(tag);
      return databaseId;
    },
    async setPrerelease(_repo, tag, databaseId) {
      steps.push("setPrerelease");
      const rel = releases.get(tag);
      if (!rel || String(rel.databaseId) !== String(databaseId)) {
        throw new Error(`setPrerelease target id ${String(databaseId)} not found`);
      }
      rel.isDraft = false;
      rel.isPrerelease = true;
    },
    async promoteRegular(_repo, tag, databaseId) {
      steps.push("promoteRegular");
      const rel = releases.get(tag);
      if (!rel || String(rel.databaseId) !== String(databaseId)) {
        throw new Error(`promoteRegular target id ${String(databaseId)} not found`);
      }
      rel.isDraft = false;
      rel.isPrerelease = false;
      rel.isLatest = false;
    },
    async deleteDraft(_repo, tag, databaseId) {
      steps.push(`deleteDraft:${String(databaseId)}`);
      const rel = releases.get(tag);
      if (rel && String(rel.databaseId) === String(databaseId)) {
        releases.delete(tag);
        existingTags.delete(tag);
      }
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
