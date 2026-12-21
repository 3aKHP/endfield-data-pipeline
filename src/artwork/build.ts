/**
 * End-to-end offline artwork build orchestrator (`efdp-artwork/v1`).
 *
 * Reads ONLY from a read-only `StreamingAssets` root (never overlays stale
 * `Persistent/VFS`), unpacks obfuscated UnityFS bundles with isolated artwork
 * limits, delegates texture decoding/encoding to the restricted Python adapter,
 * packs deterministic `STORE` ZIPs with optional baseline reuse, and evaluates
 * the zero-tolerance regression gate.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadVfsKeyFromEnv } from "../config.js";
import { producerInfo } from "../reading/config.js";
import { parseBundleParams } from "../reading/formats/bundle.js";
import { BUNDLE_PREFIX, GROUPS } from "../reading/groups.js";
import { VfsDirectorySource } from "../reading/source.js";
import { BuildReader } from "../reading/tables.js";
import {
  runTexAdapterBatch,
  type TexAdapterJob,
  type TexAdapterJobResult,
  type TexAdapterOptions,
} from "./adapter.js";
import {
  loadLocalBaseline,
  writePrivateJsonReport,
  type BuildArtworkReport,
  type LoadedLocalBaseline,
} from "./buildCommon.js";
import { compactArtworkPackage, type CompactArtworkOptions } from "./compact.js";
import {
  ARTWORK_INITIAL_GROUPS,
  ARTWORK_MATCHED_INDEX_GROUPS,
  selectedArtworkFingerprint,
  type ArtworkPublishKind,
  type ArtworkReadingPairing,
  type ArtworkVersions,
} from "./contract.js";
import { DEFAULT_ELIGIBILITY_PATH, loadEligibilityConfig } from "./eligibility.js";
import { evaluateArtworkGate } from "./gate.js";
import { loadArtworkAssetIndex } from "./locator.js";
import {
  packArtworkRelease,
  writePackedArtworkRelease,
  type PackArtworkItem,
  type PackedArtworkRelease,
} from "./pack.js";
import { buildArtworkPlan } from "./plan.js";
import { ARTWORK_BUNDLE_LIMITS, createArtworkBundleUnpacker } from "./unityfs.js";

export {
  compactArtworkPackage,
  loadLocalBaseline,
  type BuildArtworkReport,
  type CompactArtworkOptions,
  type LoadedLocalBaseline,
};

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

export interface BuildArtworkResult {
  packed: PackedArtworkRelease;
  report: BuildArtworkReport;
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
    | { status: "ok"; unityfsPath: string; sourceAssetMd5: string }
    | { status: "locked_encrypted"; bflags: number; keyId: number }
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
      baselineTag: packed.diff.baselineTag,
      baselineManifestSha256: packed.diff.baselineManifestSha256,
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
      writePrivateJsonReport(options.reportPath, report);
    }
    return { packed, report };
  } finally {
    if (stageDir) rmSync(stageDir, { recursive: true, force: true });
  }
}
