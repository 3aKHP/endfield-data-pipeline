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
  ARTWORK_VARIANTS,
  artworkTag,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  partBucketKey,
  sha256Hex,
  validateArtworkPackage,
  verifyStoreZip,
  type ArtworkCoverage,
  type ArtworkIndex,
  type ArtworkManifest,
  type StoreZipEntryInfo,
} from "./contract.js";
import { parseJsonNoDuplicateKeys } from "./strictJson.js";

function readBoundedFile(
  filePath: string,
  maxBytes: number,
  label: string,
  expectedBytes?: number,
): Buffer {
  const stat = statSync(filePath);
  if (stat.size > maxBytes) {
    throw new Error(`${label} exceeds ${maxBytes} bytes (${stat.size})`);
  }
  if (expectedBytes !== undefined && stat.size !== expectedBytes) {
    throw new Error(`${label} size ${stat.size} != manifest ${expectedBytes}`);
  }
  const raw = readFileSync(filePath);
  if (raw.length > maxBytes) {
    throw new Error(`${label} exceeds ${maxBytes} bytes (${raw.length})`);
  }
  if (expectedBytes !== undefined && raw.length !== expectedBytes) {
    throw new Error(`${label} byte length ${raw.length} != manifest ${expectedBytes}`);
  }
  return raw;
}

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

  const manifestRaw = readBoundedFile(manifestPath, ARTWORK_MANIFEST_MAX_BYTES, ARTWORK_FILES.manifest);
  const manifest = parseArtworkManifest(
    parseJsonNoDuplicateKeys(manifestRaw.toString("utf8"), ARTWORK_FILES.manifest),
  );
  const manifestSha256 = sha256Hex(manifestRaw);

  const indexGzRaw = readBoundedFile(
    indexGzPath,
    ARTWORK_INDEX_GZIP_MAX_BYTES,
    ARTWORK_FILES.indexGzip,
    manifest.index.gzipBytes,
  );
  if (sha256Hex(indexGzRaw) !== manifest.index.gzipSha256) {
    throw new Error("artwork.index.json.gz SHA-256 mismatch");
  }
  const indexRaw = gunzipSync(indexGzRaw, { maxOutputLength: ARTWORK_INDEX_MAX_BYTES });
  if (indexRaw.length !== manifest.index.bytes || sha256Hex(indexRaw) !== manifest.index.sha256) {
    throw new Error("uncompressed artwork.index.json length or SHA-256 mismatch");
  }
  const index = parseArtworkIndex(
    parseJsonNoDuplicateKeys(indexRaw.toString("utf8"), ARTWORK_FILES.index),
  );

  const coverageRaw = readBoundedFile(
    coveragePath,
    ARTWORK_COVERAGE_MAX_BYTES,
    ARTWORK_FILES.coverage,
    manifest.coverage.bytes,
  );
  if (sha256Hex(coverageRaw) !== manifest.coverage.sha256) {
    throw new Error("artwork.coverage.json SHA-256 mismatch");
  }
  const coverage = parseArtworkCoverage(
    parseJsonNoDuplicateKeys(coverageRaw.toString("utf8"), ARTWORK_FILES.coverage),
  );

  validateArtworkPackage(manifest, index, coverage);

  const tag = artworkTag(manifest.versions.res, manifest.revision);
  const uploadFiles = [manifestPath, indexGzPath, coveragePath];
  const localPartEntries = new Map<string, Map<string, StoreZipEntryInfo>>();

  for (const part of manifest.parts) {
    if (part.releaseTag !== tag) continue;
    const partPath = join(dir, part.asset);
    const zipBytes = new Uint8Array(
      readBoundedFile(partPath, ARTWORK_PART_MAX_BYTES, `part ${part.asset}`, part.bytes),
    );
    if (sha256Hex(zipBytes) !== part.sha256) {
      throw new Error(`part ${part.asset} SHA-256 mismatch`);
    }
    const entries = verifyStoreZip(zipBytes, { verifyPayloads: true });
    if (entries.length !== part.members) {
      throw new Error(`part ${part.asset} member count ${entries.length} != ${part.members}`);
    }
    const byMember = new Map<string, StoreZipEntryInfo>();
    for (const entry of entries) {
      byMember.set(entry.member, entry);
    }
    localPartEntries.set(partBucketKey(part.group, part.variant, part.sha256), byMember);
    uploadFiles.push(partPath);
  }

  for (const art of index.artworks) {
    for (const variantName of ARTWORK_VARIANTS) {
      const v = art.variants[variantName];
      const bucketKey = partBucketKey(art.group, variantName, v.partSha256);
      const entryMap = localPartEntries.get(bucketKey);
      if (!entryMap) continue;
      const entry = entryMap.get(v.member);
      if (!entry) {
        throw new Error(
          `artwork ${art.id} (${variantName}) member ${v.member} missing from local part ${bucketKey}`,
        );
      }
      if (entry.offset !== v.offset || entry.bytes !== v.bytes || entry.sha256 !== v.sha256) {
        throw new Error(
          `artwork ${art.id} (${variantName}) ZIP entry mismatch for ${v.member}: ` +
            `index(offset=${v.offset}, bytes=${v.bytes}, sha256=${v.sha256}) != ` +
            `zip(offset=${entry.offset}, bytes=${entry.bytes}, sha256=${entry.sha256})`,
        );
      }
    }
  }

  return { tag, manifest, manifestSha256, index, coverage, uploadFiles };
}
