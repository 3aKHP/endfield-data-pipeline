/**
 * End-to-end offline artwork build & compaction orchestrator (`efdp-artwork/v1`).
 *
 * Reads ONLY from a read-only `StreamingAssets` root (never overlays stale
 * `Persistent/VFS`), unpacks obfuscated UnityFS bundles with isolated artwork
 * limits, delegates texture decoding/encoding to the restricted Python adapter,
 * packs deterministic `STORE` ZIPs with optional baseline reuse, and evaluates
 * the zero-tolerance regression gate.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { loadVfsKeyFromEnv } from "../config.js";
import { parseBundleParams } from "../reading/formats/bundle.js";
import { BUNDLE_PREFIX, GROUPS } from "../reading/groups.js";
import { producerInfo } from "../reading/config.js";
import { VfsDirectorySource } from "../reading/source.js";
import { BuildReader } from "../reading/tables.js";
import { runTexAdapterBatch, type TexAdapterJob, type TexAdapterJobResult, type TexAdapterOptions } from "./adapter.js";
import {
  ARTWORK_COVERAGE_MAX_BYTES, ARTWORK_FILES, ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_INDEX_MAX_BYTES, ARTWORK_INITIAL_GROUPS, ARTWORK_MANIFEST_MAX_BYTES,
  ARTWORK_MATCHED_INDEX_GROUPS, ARTWORK_PART_MAX_BYTES, ARTWORK_VARIANTS,
  ArtworkContractError, artworkTag, parseArtworkCoverage, parseArtworkIndex,
  parseArtworkManifest, partBucketKey, selectedArtworkFingerprint, sha256Hex,
  sliceVerifiedMember, validateArtworkPackage, verifyStoreZip,
  type ArtworkCoverage, type ArtworkPartRecord, type ArtworkPublishKind,
  type ArtworkReadingPairing, type ArtworkVariantName, type ArtworkVersions,
} from "./contract.js";
import { DEFAULT_ELIGIBILITY_PATH, loadEligibilityConfig } from "./eligibility.js";
import { evaluateArtworkGate, type ArtworkGateVerdict } from "./gate.js";
import { loadArtworkAssetIndex } from "./locator.js";
import {
  packArtworkRelease, writePackedArtworkRelease,
  type BaselineReuseSource, type EncodedVariantInput, type PackArtworkItem, type PackedArtworkRelease,
} from "./pack.js";
import { buildArtworkPlan, type InternalPlanDiagnostic } from "./plan.js";
import { ARTWORK_BUNDLE_LIMITS, createArtworkBundleUnpacker } from "./unityfs.js";

/** VFS catalog groups shared with `efdp-reading/v1` (`provenance.indexes` keys). */
export const ARTWORK_INDEX_GROUPS = ARTWORK_MATCHED_INDEX_GROUPS;

export interface BuildArtworkOptions {
  /** Installed client `StreamingAssets` root (contains `VFS/`). */
  vfsRoot: string;
  /** Output directory (must not exist yet). */
  outDir: string;
  versions: ArtworkVersions;
  revision?: number;
  publishKind?: ArtworkPublishKind;
  eligibilityPath?: string;
  /** Optional local baseline release directory for incremental reuse & diffing. */
  baselineDir?: string;
  /** Optional paired `efdp-reading/v1` snapshot SHA-256 to record in `readingPairing`. */
  readingSnapshot?: string | null;
  /** Path to `EF_BUNDLE_FILE` (defaults to env). */
  bundleFile?: string;
  /** VFS key bytes (defaults to `EFDP_VFS_KEY` env). */
  vfsKey?: Uint8Array;
  adapter?: TexAdapterOptions;
  /** Optional path to write the private internal build report (mode 0600). */
  reportPath?: string;
  approvedRemovedIds?: ReadonlySet<string>;
}

export interface BuildArtworkReport {
  tag: string;
  publishKind: ArtworkPublishKind;
  generation: string;
  buildFingerprint: string;
  manifestSha256: string;
  gate: ArtworkGateVerdict;
  elapsedSec: number;
  totals: PackedArtworkRelease["coverage"]["totals"];
  groups: PackedArtworkRelease["coverage"]["groups"];
  skippedSummary: PackedArtworkRelease["coverage"]["skippedSummary"];
  sizeStats: PackedArtworkRelease["coverage"]["sizeStats"];
  diff: PackedArtworkRelease["diff"];
  diagnostics: InternalPlanDiagnostic[];
  decodeFailures: Array<{ id: string; errorCode: string; error: string }>;
  lockedReleased: Array<{ id: string; bundleFile: string; bflags: number; keyId: number }>;
}

export interface LoadedLocalBaseline extends BaselineReuseSource {
  coverage: ArtworkCoverage;
}

export interface BuildArtworkResult {
  packed: PackedArtworkRelease;
  report: BuildArtworkReport;
}

function readBoundedFile(filePath: string, maxBytes: number, label: string): Buffer {
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new ArtworkContractError(`${label} is not a regular file: ${filePath}`);
  }
  if (st.size > maxBytes) {
    throw new ArtworkContractError(`${label} exceeds size cap (${st.size} > ${maxBytes})`);
  }
  const raw = readFileSync(filePath);
  if (raw.length > maxBytes) {
    throw new ArtworkContractError(`${label} exceeds size cap (${raw.length} > ${maxBytes})`);
  }
  return raw;
}

function assertDigest(raw: Uint8Array, bytes: number, sha256: string, label: string): void {
  if (raw.length !== bytes || sha256Hex(raw) !== sha256) {
    throw new ArtworkContractError(`baseline ${label} digest or size mismatch`);
  }
}

/** Load and strictly validate an existing local artwork release directory as a baseline source. */
export function loadLocalBaseline(baselineDir: string): LoadedLocalBaseline {
  const manifestRaw = readBoundedFile(join(baselineDir, ARTWORK_FILES.manifest), ARTWORK_MANIFEST_MAX_BYTES, ARTWORK_FILES.manifest);
  const manifest = parseArtworkManifest(JSON.parse(manifestRaw.toString("utf8")));
  const tag = artworkTag(manifest.versions.res, manifest.revision);

  const indexGzRaw = readBoundedFile(join(baselineDir, ARTWORK_FILES.indexGzip), ARTWORK_INDEX_GZIP_MAX_BYTES, ARTWORK_FILES.indexGzip);
  assertDigest(indexGzRaw, manifest.index.gzipBytes, manifest.index.gzipSha256, ARTWORK_FILES.indexGzip);
  const indexRaw = gunzipSync(indexGzRaw, { maxOutputLength: ARTWORK_INDEX_MAX_BYTES });
  assertDigest(indexRaw, manifest.index.bytes, manifest.index.sha256, ARTWORK_FILES.index);
  const index = parseArtworkIndex(JSON.parse(indexRaw.toString("utf8")));

  const coverageRaw = readBoundedFile(join(baselineDir, ARTWORK_FILES.coverage), ARTWORK_COVERAGE_MAX_BYTES, ARTWORK_FILES.coverage);
  assertDigest(coverageRaw, manifest.coverage.bytes, manifest.coverage.sha256, ARTWORK_FILES.coverage);
  const coverage = parseArtworkCoverage(JSON.parse(coverageRaw.toString("utf8")));

  validateArtworkPackage(manifest, index, coverage);
  return { tag, manifest, manifestSha256: sha256Hex(manifestRaw), index, coverage };
}

/** Build an artwork package offline from a local read-only `StreamingAssets` directory. */
export async function buildArtworkPackage(
  options: BuildArtworkOptions,
): Promise<BuildArtworkResult> {
  const t0 = performance.now();
  const revision = options.revision ?? 1;
  const publishKind = options.publishKind ?? "new_version";
  if (existsSync(options.outDir)) {
    throw new Error(`output directory already exists: ${options.outDir}`);
  }

  const vfsKey = options.vfsKey ?? loadVfsKeyFromEnv();
  const bundleFile = options.bundleFile ?? process.env.EF_BUNDLE_FILE;
  if (!bundleFile) {
    throw new Error("Missing EF_BUNDLE_FILE (path to bundle parameters)");
  }
  const bundleParams = parseBundleParams(readFileSync(bundleFile, "utf8"));
  const unpackBundle = createArtworkBundleUnpacker(bundleParams);
  const eligibility = loadEligibilityConfig(options.eligibilityPath ?? DEFAULT_ELIGIBILITY_PATH);
  const baseline = options.baselineDir ? loadLocalBaseline(options.baselineDir) : null;

  const source = new VfsDirectorySource(options.vfsRoot, vfsKey);
  const dummyPayload = () => {
    throw new Error("artwork build uses unpackBundle, not reading payload reader");
  };
  const reader = new BuildReader(source, dummyPayload);

  // Load tables required for planning (recorded automatically in source.selection())
  const characterTable = reader.cached("CharacterTable");
  const i18nCN = reader.cached("I18nTextTable_CN");
  const i18nEN = reader.cached("I18nTextTable_EN");
  const snsDialogTable = reader.cached("SNSDialogTable");
  const richContentTable = reader.cached("RichContentTable");
  const assetIndex = loadArtworkAssetIndex(source);

  const bundleCache = new Map<
    string,
    { status: "ok"; unityfsPath: string; sourceAssetMd5: string } | { status: "locked_encrypted"; bflags: number; keyId: number }
  >();
  let stageDir: string | null = null;

  try {
    stageDir = mkdtempSync(join(tmpdir(), "efdp-artwork-stage-"));
    const unityDir = join(stageDir, "unityfs");
    const encodedDir = join(stageDir, "encoded");
    mkdirSync(unityDir, { recursive: true });
    mkdirSync(encodedDir, { recursive: true });

    const ensureUnpacked = (bundlePath: string) => {
      const cached = bundleCache.get(bundlePath);
      if (cached) return cached;
      const group = bundlePath.startsWith("main/") ? GROUPS.mainBundles : GROUPS.initialBundles;
      const entry = source.entry(group, BUNDLE_PREFIX + bundlePath);
      if (!entry) throw new Error(`bundle missing from VFS catalog: ${bundlePath}`);
      if (entry.length > ARTWORK_BUNDLE_LIMITS.maxBundleBytes) {
        throw new Error(
          `bundle ${bundlePath} exceeds maxBundleBytes (${entry.length} > ${ARTWORK_BUNDLE_LIMITS.maxBundleBytes})`,
        );
      }
      const raw = source.read(group, entry.name);
      const res = unpackBundle(raw);
      if (res.status === "locked_encrypted") {
        const rec = { status: "locked_encrypted" as const, bflags: res.bflags, keyId: res.keyId };
        bundleCache.set(bundlePath, rec);
        return rec;
      }
      const hash = createHash("sha256").update(bundlePath).digest("hex");
      const unityfsPath = join(unityDir, `${hash}.unityfs`);
      writeFileSync(unityfsPath, res.unityfs);
      const rec = { status: "ok" as const, unityfsPath, sourceAssetMd5: entry.dataMd5 };
      bundleCache.set(bundlePath, rec);
      return rec;
    };

    const plan = buildArtworkPlan({
      characterTable,
      i18nCN,
      i18nEN,
      snsDialogTable,
      richContentTable,
      assetIndex,
      eligibility,
      isBundleLocked: (bundlePath) => ensureUnpacked(bundlePath).status === "locked_encrypted",
    });

    const lockedReleased: BuildArtworkReport["lockedReleased"] = [];
    const jobs: TexAdapterJob[] = [];
    const plannedById = new Map<string, { plan: (typeof plan.artworks)[number]; md5: string }>();

    for (const art of plan.artworks) {
      const unpacked = ensureUnpacked(art.bundleFile);
      if (unpacked.status === "locked_encrypted") {
        lockedReleased.push({
          id: art.id,
          bundleFile: art.bundleFile,
          bflags: unpacked.bflags,
          keyId: unpacked.keyId,
        });
        continue;
      }
      jobs.push({
        id: art.id,
        unityfsPath: unpacked.unityfsPath,
        assetPath: art.assetPath,
      });
      plannedById.set(art.id, { plan: art, md5: unpacked.sourceAssetMd5 });
    }

    const adapterOut = await runTexAdapterBatch(jobs, encodedDir, options.adapter);
    if (!adapterOut.encoder) {
      const sample = adapterOut.results
        .filter((r): r is Extract<TexAdapterJobResult, { ok: false }> => !r.ok)
        .slice(0, 3)
        .map((r) => `${r.id}: ${r.errorCode} (${r.error})`)
        .join("; ");
      throw new Error(
        `tex-adapter produced no valid encoder metadata (all ${jobs.length} job(s) failed): ${sample || "no chunk succeeded"}`,
      );
    }
    const decodeFailures: BuildArtworkReport["decodeFailures"] = [];
    const packItems: PackArtworkItem[] = [];
    let charDecoded = 0;

    for (const res of adapterOut.results) {
      if (!res.ok) {
        decodeFailures.push({ id: res.id, errorCode: res.errorCode, error: res.error });
        continue;
      }
      const meta = plannedById.get(res.id)!;
      if (meta.plan.group === "character") charDecoded++;
      packItems.push({
        id: meta.plan.id,
        group: meta.plan.group,
        kind: meta.plan.kind,
        title: meta.plan.title,
        subject: meta.plan.subject,
        variantHint: meta.plan.variantHint,
        sequence: meta.plan.sequence,
        references: meta.plan.references,
        source: {
          assetPath: meta.plan.assetPath,
          sourceAssetMd5: meta.md5,
          width: res.source.width,
          height: res.source.height,
          hasAlpha: res.source.hasAlpha,
          textureFormat: res.source.textureFormat,
        },
        variants: {
          preview: res.variants.preview,
          large: res.variants.large,
          original: res.variants.original,
        },
      });
    }

    const indexDigests = source.indexDigests(ARTWORK_INDEX_GROUPS);
    const readingPairing: ArtworkReadingPairing = {
      readingSchema: "efdp-reading/v1",
      readingRules: 2,
      readingSnapshot: options.readingSnapshot ?? null,
      matchedIndexGroups: [...ARTWORK_INDEX_GROUPS],
      indexDigests: { ...indexDigests },
    };

    const packed = packArtworkRelease({
      publishKind,
      versions: options.versions,
      revision,
      selected: selectedArtworkFingerprint(source.selection()),
      indexDigests,
      readingPairing,
      eligibility: eligibility.meta,
      encoder: adapterOut.encoder,
      producer: producerInfo(),
      groups: [...ARTWORK_INITIAL_GROUPS],
      items: packItems,
      baseline,
      compact: publishKind === "compaction",
      characterStats: {
        expectedEligible: plan.characterStats.expectedEligible,
        located: plan.characterStats.located,
        decoded: charDecoded,
      },
      snsStats: plan.snsStats,
      readingStats: plan.readingStats,
      skippedSummary: {
        preloadExcluded: plan.preloadExcluded,
        unknownEligibility: plan.unknownEligibility,
        lockedEncryptedReleased: lockedReleased.length,
        decodeErrors: decodeFailures.length,
      },
    });

    const gate = evaluateArtworkGate(packed.manifest, packed.coverage, {
      baseline,
      approvedRemovedIds: options.approvedRemovedIds,
      removedIds: packed.diff.removedIds,
    });

    writePackedArtworkRelease(options.outDir, packed);

    const report: BuildArtworkReport = {
      tag: packed.tag,
      publishKind,
      generation: packed.manifest.generation,
      buildFingerprint: packed.manifest.buildFingerprint,
      manifestSha256: packed.manifestSha256,
      gate,
      elapsedSec: Number(((performance.now() - t0) / 1000).toFixed(2)),
      totals: packed.coverage.totals,
      groups: packed.coverage.groups,
      skippedSummary: packed.coverage.skippedSummary,
      sizeStats: packed.coverage.sizeStats,
      diff: packed.diff,
      diagnostics: plan.diagnostics,
      decodeFailures,
      lockedReleased,
    };

    if (options.reportPath) {
      writeFileSync(options.reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    }
    return { packed, report };
  } finally {
    if (stageDir) rmSync(stageDir, { recursive: true, force: true });
  }
}

function readVerifiedPartZip(part: ArtworkPartRecord, searchDirs: ReadonlyArray<string>): Uint8Array {
  for (const dir of searchDirs) {
    const candidate = join(dir, part.asset);
    if (!existsSync(candidate)) continue;
    const raw = readBoundedFile(candidate, ARTWORK_PART_MAX_BYTES, part.asset);
    if (raw.length !== part.bytes || sha256Hex(raw) !== part.sha256) {
      throw new ArtworkContractError(`part ${candidate} size or SHA-256 mismatch during compaction`);
    }
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    verifyStoreZip(bytes, { verifyPayloads: false });
    return bytes;
  }
  throw new ArtworkContractError(`historical part ${part.asset} not found in search dirs`);
}

/**
 * Pure compaction: repack all live members from an existing baseline directory
 * (plus any historical part directories) into fresh `STORE` ZIPs at a higher
 * revision, guaranteeing byte-identical `generation`.
 */
export function compactArtworkPackage(options: {
  baselineDir: string;
  /** Directories searched for historical reused parts (defaults to `[baselineDir]`). */
  partSearchDirs?: string[];
  outDir: string;
  revision: number;
}): PackedArtworkRelease {
  const baseline = loadLocalBaseline(options.baselineDir);
  if (options.revision <= baseline.manifest.revision) {
    throw new Error(
      `compaction revision (${options.revision}) must exceed baseline r${baseline.manifest.revision}`,
    );
  }
  const searchDirs = options.partSearchDirs ?? [options.baselineDir];
  const partsByBucket = new Map(
    baseline.manifest.parts.map((p) => [partBucketKey(p.group, p.variant, p.sha256), p]),
  );

  // Load and slice at most one part ZIP at a time per (group, variant) bucket
  const extractedByKey = new Map<string, Uint8Array>();
  for (const group of baseline.manifest.groups) {
    for (const variantName of ARTWORK_VARIANTS) {
      const membersByPart = new Map<
        string,
        Map<string, { member: string; offset: number; bytes: number }>
      >();
      for (const art of baseline.index.artworks) {
        if (art.group !== group) continue;
        const v = art.variants[variantName];
        const bucketKey = partBucketKey(group, variantName, v.partSha256);
        let partMembers = membersByPart.get(bucketKey);
        if (!partMembers) {
          partMembers = new Map();
          membersByPart.set(bucketKey, partMembers);
        }
        if (!partMembers.has(v.member)) {
          partMembers.set(v.member, { member: v.member, offset: v.offset, bytes: v.bytes });
        }
      }
      for (const [bucketKey, partMembers] of membersByPart) {
        const part = partsByBucket.get(bucketKey);
        if (!part) {
          throw new ArtworkContractError(`missing baseline part record for ${bucketKey}`);
        }
        const zipBytes = readVerifiedPartZip(part, searchDirs);
        for (const desc of partMembers.values()) {
          extractedByKey.set(
            `${group}:${variantName}:${desc.member}`,
            sliceVerifiedMember(zipBytes, desc.member, desc.offset, desc.bytes),
          );
        }
      }
    }
  }

  const items: PackArtworkItem[] = baseline.index.artworks.map((art) => {
    const variants = {} as Record<ArtworkVariantName, EncodedVariantInput>;
    for (const variantName of ARTWORK_VARIANTS) {
      const v = art.variants[variantName];
      const data = extractedByKey.get(`${art.group}:${variantName}:${v.member}`);
      if (!data) {
        throw new ArtworkContractError(`missing extracted payload for ${art.id} (${variantName})`);
      }
      variants[variantName] = { mime: v.mime, width: v.width, height: v.height, bytes: v.bytes, sha256: v.sha256, hasAlpha: v.hasAlpha, data };
    }
    return { ...art, variants };
  });

  const cov = baseline.coverage;
  const packed = packArtworkRelease({
    publishKind: "compaction",
    versions: baseline.manifest.versions,
    revision: options.revision,
    selected: baseline.manifest.inputs.selected,
    indexDigests: baseline.manifest.inputs.indexes,
    readingPairing: baseline.manifest.readingPairing,
    eligibility: baseline.manifest.eligibility,
    encoder: baseline.manifest.encoder,
    producer: producerInfo(),
    groups: baseline.manifest.groups,
    items,
    baseline,
    compact: true,
    characterStats: cov.groups.character,
    snsStats: cov.groups.sns,
    readingStats: cov.groups.reading,
    skippedSummary: cov.skippedSummary,
  });

  writePackedArtworkRelease(options.outDir, packed);
  return packed;
}
