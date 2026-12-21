/** Strict parser for `artwork.manifest.json` (`efdp-artwork/v1` §4). */
import {
  ARTWORK_COVERAGE_MAX_BYTES,
  ARTWORK_GROUP_PATTERN,
  ARTWORK_INDEX_GROUP_ID_PATTERN,
  ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_INDEX_MAX_BYTES,
  ARTWORK_PART_ASSET_PATTERN,
  ARTWORK_PART_MAX_BYTES,
  ARTWORK_PART_MAX_MEMBERS,
  ARTWORK_PUBLISH_KINDS,
  ARTWORK_REGION,
  ARTWORK_SCHEMA,
  ARTWORK_VARIANTS,
  ARTWORK_VERSION_KEYS,
  ArtworkContractError,
  SUPPORTED_ARTWORK_RULES,
  artworkTag,
  deriveBuildFingerprint,
  parseArtworkTag,
  partBucketKey,
  type ArtworkEligibilityMeta,
  type ArtworkEncoderMeta,
  type ArtworkManifest,
  type ArtworkPartRecord,
  type ArtworkPublishKind,
  type ArtworkReadingPairing,
  type ArtworkVariantName,
  type ArtworkVersions,
} from "./contract.js";
import {
  COMMIT40,
  HEX64,
  asRecord,
  boolField,
  field,
  hex64,
  intRange,
  nonEmptyString,
  parseHexMap,
} from "./parseHelpers.js";

function parseReadingPairing(
  raw: unknown,
  inputIndexes: Record<string, string>,
): ArtworkReadingPairing {
  const rec = asRecord(raw, "manifest.readingPairing");
  const readingSchema = nonEmptyString(rec, "readingSchema", "manifest.readingPairing");
  const readingRules = intRange(rec, "readingRules", "manifest.readingPairing", 1);
  const rawSnap = field(rec, "readingSnapshot", "manifest.readingPairing");
  if (rawSnap !== null && (typeof rawSnap !== "string" || !HEX64.test(rawSnap))) {
    throw new ArtworkContractError(
      "manifest.readingPairing.readingSnapshot must be null or 64-char lowercase SHA-256",
    );
  }
  const rawGroups = field(rec, "matchedIndexGroups", "manifest.readingPairing");
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    throw new ArtworkContractError("manifest.readingPairing.matchedIndexGroups must be a non-empty array");
  }
  const seen = new Set<string>();
  const matchedIndexGroups: string[] = [];
  for (const g of rawGroups) {
    if (typeof g !== "string" || !ARTWORK_INDEX_GROUP_ID_PATTERN.test(g) || seen.has(g)) {
      throw new ArtworkContractError(
        "manifest.readingPairing.matchedIndexGroups contains invalid/duplicate 8-hex group ID",
      );
    }
    seen.add(g);
    matchedIndexGroups.push(g);
  }
  const indexDigests = parseHexMap(
    field(rec, "indexDigests", "manifest.readingPairing"),
    "manifest.readingPairing.indexDigests",
    true,
  );
  // Contract §4 invariant #4: exact subset projection of inputs.indexes over matchedIndexGroups
  const digestKeys = Object.keys(indexDigests);
  if (digestKeys.length !== matchedIndexGroups.length) {
    throw new ArtworkContractError(
      "manifest.readingPairing.indexDigests keys must exactly match matchedIndexGroups",
    );
  }
  for (const g of matchedIndexGroups) {
    if (!Object.hasOwn(inputIndexes, g) || !Object.hasOwn(indexDigests, g)) {
      throw new ArtworkContractError(
        `manifest.readingPairing group ${g} missing from inputs.indexes or indexDigests`,
      );
    }
    if (indexDigests[g] !== inputIndexes[g]) {
      throw new ArtworkContractError(
        `manifest.readingPairing.indexDigests.${g} does not match inputs.indexes.${g}`,
      );
    }
  }
  return {
    readingSchema,
    readingRules,
    readingSnapshot: rawSnap as string | null,
    matchedIndexGroups,
    indexDigests,
  };
}

function parseEncoder(raw: unknown): ArtworkEncoderMeta {
  const rec = asRecord(raw, "manifest.encoder");
  const colorSpace = nonEmptyString(rec, "colorSpace", "manifest.encoder");
  if (colorSpace !== "sRGB") {
    throw new ArtworkContractError(`unsupported encoder.colorSpace ${colorSpace}`);
  }
  const stripMetadata = boolField(rec, "stripMetadata", "manifest.encoder");
  if (!stripMetadata) {
    throw new ArtworkContractError("manifest.encoder.stripMetadata must be true");
  }
  const variantsRaw = asRecord(field(rec, "variants", "manifest.encoder"), "manifest.encoder.variants");
  const parseWebp = (name: "preview" | "large") => {
    const v = asRecord(field(variantsRaw, name, "manifest.encoder.variants"), `manifest.encoder.variants.${name}`);
    if (field(v, "format", `manifest.encoder.variants.${name}`) !== "webp") {
      throw new ArtworkContractError(`manifest.encoder.variants.${name}.format must be "webp"`);
    }
    return {
      maxEdge: intRange(v, "maxEdge", `manifest.encoder.variants.${name}`, 1, 16384),
      format: "webp" as const,
      quality: intRange(v, "quality", `manifest.encoder.variants.${name}`, 1, 100),
      method: intRange(v, "method", `manifest.encoder.variants.${name}`, 0, 6),
      alphaQuality: intRange(v, "alphaQuality", `manifest.encoder.variants.${name}`, 0, 100),
    };
  };
  const origRaw = asRecord(
    field(variantsRaw, "original", "manifest.encoder.variants"),
    "manifest.encoder.variants.original",
  );
  if (field(origRaw, "maxEdge", "manifest.encoder.variants.original") !== null) {
    throw new ArtworkContractError("manifest.encoder.variants.original.maxEdge must be null");
  }
  if (field(origRaw, "format", "manifest.encoder.variants.original") !== "png") {
    throw new ArtworkContractError("manifest.encoder.variants.original.format must be \"png\"");
  }
  if (field(origRaw, "optimize", "manifest.encoder.variants.original") !== false) {
    throw new ArtworkContractError("manifest.encoder.variants.original.optimize must be false");
  }
  return {
    adapter: nonEmptyString(rec, "adapter", "manifest.encoder"),
    runtime: nonEmptyString(rec, "runtime", "manifest.encoder"),
    unitypy: nonEmptyString(rec, "unitypy", "manifest.encoder"),
    texture2ddecoder: nonEmptyString(rec, "texture2ddecoder", "manifest.encoder"),
    pillow: nonEmptyString(rec, "pillow", "manifest.encoder"),
    libwebp: nonEmptyString(rec, "libwebp", "manifest.encoder"),
    colorSpace: "sRGB",
    stripMetadata: true,
    resample: nonEmptyString(rec, "resample", "manifest.encoder"),
    rounding: nonEmptyString(rec, "rounding", "manifest.encoder"),
    variants: {
      preview: parseWebp("preview"),
      large: parseWebp("large"),
      original: {
        maxEdge: null,
        format: "png",
        compressLevel: intRange(origRaw, "compressLevel", "manifest.encoder.variants.original", 0, 9),
        optimize: false,
      },
    },
  };
}

function parsePartRecord(raw: unknown, idx: number, allowedGroups: ReadonlySet<string>): ArtworkPartRecord {
  const label = `manifest.parts[${idx}]`;
  const rec = asRecord(raw, label);
  const sha256 = hex64(rec, "sha256", label);
  const releaseTag = nonEmptyString(rec, "releaseTag", label);
  if (!parseArtworkTag(releaseTag)) {
    throw new ArtworkContractError(`${label}.releaseTag is not a valid artwork tag: ${releaseTag}`);
  }
  const asset = nonEmptyString(rec, "asset", label);
  const group = nonEmptyString(rec, "group", label);
  if (!ARTWORK_GROUP_PATTERN.test(group) || !allowedGroups.has(group)) {
    throw new ArtworkContractError(`${label}.group ${group} is not declared in manifest.groups`);
  }
  const variant = nonEmptyString(rec, "variant", label) as ArtworkVariantName;
  if (!(ARTWORK_VARIANTS as readonly string[]).includes(variant)) {
    throw new ArtworkContractError(`${label}.variant invalid: ${variant}`);
  }
  const assetMatch = ARTWORK_PART_ASSET_PATTERN.exec(asset);
  if (!assetMatch) {
    throw new ArtworkContractError(`${label}.asset does not match part filename convention: ${asset}`);
  }
  if (assetMatch[1] !== group || assetMatch[2] !== variant || !sha256.startsWith(assetMatch[3]!)) {
    throw new ArtworkContractError(`${label}.asset does not match group/variant/sha256`);
  }
  const bytes = intRange(rec, "bytes", label, 1, ARTWORK_PART_MAX_BYTES);
  const members = intRange(rec, "members", label, 1, ARTWORK_PART_MAX_MEMBERS);
  const liveMembers = intRange(rec, "liveMembers", label, 1, members);
  return { sha256, releaseTag, asset, bytes, group, variant, members, liveMembers };
}

/** Validate `artwork.manifest.json`. Throws `ArtworkContractError` on any violation. */
export function parseArtworkManifest(input: unknown): ArtworkManifest {
  const rec = asRecord(input, "manifest");
  if (rec.schema !== ARTWORK_SCHEMA) {
    throw new ArtworkContractError(`unsupported manifest schema ${JSON.stringify(rec.schema)}`);
  }
  const rules = intRange(rec, "rules", "manifest", 1);
  if (!SUPPORTED_ARTWORK_RULES.includes(rules)) {
    throw new ArtworkContractError(`unsupported manifest rules ${rules}`);
  }
  const region = nonEmptyString(rec, "region", "manifest");
  if (region !== ARTWORK_REGION) {
    throw new ArtworkContractError(`unsupported manifest region ${region}`);
  }
  const publishKind = nonEmptyString(rec, "publishKind", "manifest") as ArtworkPublishKind;
  if (!(ARTWORK_PUBLISH_KINDS as readonly string[]).includes(publishKind)) {
    throw new ArtworkContractError(`unsupported manifest publishKind ${publishKind}`);
  }
  const rawVersions = asRecord(field(rec, "versions", "manifest"), "manifest.versions");
  const versions = Object.fromEntries(
    ARTWORK_VERSION_KEYS.map((k) => [k, nonEmptyString(rawVersions, k, "manifest.versions")]),
  ) as ArtworkVersions;
  const revision = intRange(rec, "revision", "manifest", 1);
  // Ensure tag derivation succeeds for versions.res + revision
  artworkTag(versions.res, revision);

  const generation = hex64(rec, "generation", "manifest");
  const buildFingerprint = hex64(rec, "buildFingerprint", "manifest");

  const rawInputs = asRecord(field(rec, "inputs", "manifest"), "manifest.inputs");
  const selected = hex64(rawInputs, "selected", "manifest.inputs");
  const indexes = parseHexMap(field(rawInputs, "indexes", "manifest.inputs"), "manifest.inputs.indexes", true);

  const readingPairing = parseReadingPairing(field(rec, "readingPairing", "manifest"), indexes);

  const rawElig = asRecord(field(rec, "eligibility", "manifest"), "manifest.eligibility");
  const eligibility: ArtworkEligibilityMeta = {
    rulesVersion: intRange(rawElig, "rulesVersion", "manifest.eligibility", 1),
    allowlistSha256: hex64(rawElig, "allowlistSha256", "manifest.eligibility"),
  };

  const encoder = parseEncoder(field(rec, "encoder", "manifest"));

  const expectedBuildFp = deriveBuildFingerprint({
    rules,
    region,
    selected,
    eligibility,
    encoder,
  });
  if (expectedBuildFp !== buildFingerprint) {
    throw new ArtworkContractError(
      `manifest buildFingerprint mismatch: expected ${expectedBuildFp}, got ${buildFingerprint}`,
    );
  }

  const rawProducer = asRecord(field(rec, "producer", "manifest"), "manifest.producer");
  const commit = field(rawProducer, "commit", "manifest.producer");
  if (commit !== null && (typeof commit !== "string" || !COMMIT40.test(commit))) {
    throw new ArtworkContractError("manifest.producer.commit must be a 40-char lowercase commit hash or null");
  }

  const rawGroups = field(rec, "groups", "manifest");
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    throw new ArtworkContractError("manifest.groups must be a non-empty array");
  }
  const groups: string[] = [];
  const groupSet = new Set<string>();
  for (const g of rawGroups) {
    if (typeof g !== "string" || !ARTWORK_GROUP_PATTERN.test(g) || groupSet.has(g)) {
      throw new ArtworkContractError(`invalid or duplicate group in manifest.groups: ${String(g)}`);
    }
    groupSet.add(g);
    groups.push(g);
  }

  const rawIndex = asRecord(field(rec, "index", "manifest"), "manifest.index");
  const index = {
    bytes: intRange(rawIndex, "bytes", "manifest.index", 1, ARTWORK_INDEX_MAX_BYTES),
    sha256: hex64(rawIndex, "sha256", "manifest.index"),
    gzipBytes: intRange(rawIndex, "gzipBytes", "manifest.index", 1, ARTWORK_INDEX_GZIP_MAX_BYTES),
    gzipSha256: hex64(rawIndex, "gzipSha256", "manifest.index"),
  };

  const rawCoverage = asRecord(field(rec, "coverage", "manifest"), "manifest.coverage");
  const coverage = {
    bytes: intRange(rawCoverage, "bytes", "manifest.coverage", 1, ARTWORK_COVERAGE_MAX_BYTES),
    sha256: hex64(rawCoverage, "sha256", "manifest.coverage"),
  };

  const rawParts = field(rec, "parts", "manifest");
  if (!Array.isArray(rawParts) || rawParts.length === 0) {
    throw new ArtworkContractError("manifest.parts must be a non-empty array");
  }
  const parts: ArtworkPartRecord[] = [];
  const partBucketSet = new Set<string>();
  const tagAssetSet = new Set<string>();
  for (let i = 0; i < rawParts.length; i++) {
    const part = parsePartRecord(rawParts[i], i, groupSet);
    const bucketKey = partBucketKey(part.group, part.variant, part.sha256);
    if (partBucketSet.has(bucketKey)) {
      throw new ArtworkContractError(`duplicate part in manifest.parts for ${bucketKey}`);
    }
    const tagAssetKey = `${part.releaseTag}/${part.asset}`;
    if (tagAssetSet.has(tagAssetKey)) {
      throw new ArtworkContractError(`duplicate part asset name within release: ${tagAssetKey}`);
    }
    partBucketSet.add(bucketKey);
    tagAssetSet.add(tagAssetKey);
    parts.push(part);
  }

  return {
    schema: ARTWORK_SCHEMA,
    rules,
    region,
    publishKind,
    versions,
    revision,
    generation,
    buildFingerprint,
    inputs: { selected, indexes },
    readingPairing,
    eligibility,
    encoder,
    producer: {
      name: nonEmptyString(rawProducer, "name", "manifest.producer"),
      version: nonEmptyString(rawProducer, "version", "manifest.producer"),
      commit: commit as string | null,
    },
    groups,
    index,
    coverage,
    parts,
  };
}
