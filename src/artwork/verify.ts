/** Local artwork release package verifier (`efdp-artwork/v1` §4, §5, §6, §8.3). */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ARTWORK_COVERAGE_MAX_BYTES,
  ARTWORK_FILES,
  ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_INDEX_MAX_BYTES,
  ARTWORK_MANIFEST_MAX_BYTES,
  ARTWORK_PART_MAX_BYTES,
  artworkTag,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  sha256Hex,
  validateArtworkPackage,
  verifyStoreZip,
  type ArtworkCoverage,
  type ArtworkIndex,
  type ArtworkManifest,
} from "./contract.js";

/** Verify a local artwork package directory (manifest, index.gz, coverage, and all new part ZIPs). */
export function verifyLocalArtworkDir(dir: string): {
  tag: string;
  manifest: ArtworkManifest;
  manifestSha256: string;
  index: ArtworkIndex;
  coverage: ArtworkCoverage;
  uploadFiles: string[];
} {
  const manifestPath = join(dir, ARTWORK_FILES.manifest);
  const indexGzPath = join(dir, ARTWORK_FILES.indexGzip);
  const coveragePath = join(dir, ARTWORK_FILES.coverage);

  const manifestRaw = readFileSync(manifestPath);
  if (manifestRaw.length > ARTWORK_MANIFEST_MAX_BYTES) {
    throw new Error(`manifest exceeds ${ARTWORK_MANIFEST_MAX_BYTES} bytes`);
  }
  const manifest = parseArtworkManifest(JSON.parse(manifestRaw.toString("utf8")));
  const manifestSha256 = sha256Hex(manifestRaw);

  const indexGzRaw = readFileSync(indexGzPath);
  if (indexGzRaw.length > ARTWORK_INDEX_GZIP_MAX_BYTES || indexGzRaw.length !== manifest.index.gzipBytes) {
    throw new Error("artwork.index.json.gz byte length mismatch");
  }
  if (sha256Hex(indexGzRaw) !== manifest.index.gzipSha256) {
    throw new Error("artwork.index.json.gz SHA-256 mismatch");
  }
  const indexRaw = gunzipSync(indexGzRaw, { maxOutputLength: ARTWORK_INDEX_MAX_BYTES });
  if (indexRaw.length !== manifest.index.bytes || sha256Hex(indexRaw) !== manifest.index.sha256) {
    throw new Error("uncompressed artwork.index.json length or SHA-256 mismatch");
  }
  const index = parseArtworkIndex(JSON.parse(indexRaw.toString("utf8")));

  const coverageRaw = readFileSync(coveragePath);
  if (
    coverageRaw.length > ARTWORK_COVERAGE_MAX_BYTES ||
    coverageRaw.length !== manifest.coverage.bytes ||
    sha256Hex(coverageRaw) !== manifest.coverage.sha256
  ) {
    throw new Error("artwork.coverage.json length or SHA-256 mismatch");
  }
  const coverage = parseArtworkCoverage(JSON.parse(coverageRaw.toString("utf8")));

  validateArtworkPackage(manifest, index, coverage);

  const tag = artworkTag(manifest.versions.res, manifest.revision);
  const uploadFiles = [manifestPath, indexGzPath, coveragePath];

  for (const part of manifest.parts) {
    if (part.releaseTag !== tag) continue;
    const partPath = join(dir, part.asset);
    const stat = statSync(partPath);
    if (stat.size !== part.bytes || stat.size > ARTWORK_PART_MAX_BYTES) {
      throw new Error(`part ${part.asset} size ${stat.size} != manifest ${part.bytes}`);
    }
    const zipBytes = new Uint8Array(readFileSync(partPath));
    if (sha256Hex(zipBytes) !== part.sha256) {
      throw new Error(`part ${part.asset} SHA-256 mismatch`);
    }
    const entries = verifyStoreZip(zipBytes, { verifyPayloads: true });
    if (entries.length !== part.members) {
      throw new Error(`part ${part.asset} member count ${entries.length} != ${part.members}`);
    }
    uploadFiles.push(partPath);
  }

  return { tag, manifest, manifestSha256, index, coverage, uploadFiles };
}
