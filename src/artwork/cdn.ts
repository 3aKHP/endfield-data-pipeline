/**
 * CDN staging helpers for `efdp-artwork/v1`.
 *
 * Reuses the strict HTTP `206` Range `CdnStager` from `src/reading/cdn.ts` so
 * artwork builds only download the 5 shared VFS catalogs, 5 planning tables,
 * path/bundle locator files, and whichever `.ab` bundles actually need lock
 * probing or fresh texture decoding.
 */
import type { VfsFileEntry } from "../formats/vfsCatalog.js";
import { BUNDLE_PREFIX, GROUPS } from "../reading/groups.js";
import type { VfsDirectorySource } from "../reading/source.js";
import type { Stager } from "../reading/stage.js";
import { ARTWORK_INDEX_GROUPS } from "./build.js";
import { ARTWORK_BUNDLE_LIMITS } from "./unityfs.js";

/** Tables read by `buildArtworkPackage` to plan character, SNS, and reading artworks. */
export const ARTWORK_PLAN_TABLES = [
  "CharacterTable",
  "I18nTextTable_CN",
  "I18nTextTable_EN",
  "SNSDialogTable",
  "RichContentTable",
] as const;

/** Stage the 5 VFS catalog `.blc` files shared with `efdp-reading/v1`. */
export async function stageArtworkCatalogs(stager: Stager): Promise<void> {
  for (const group of ARTWORK_INDEX_GROUPS) {
    await stager.putCatalog(group);
  }
}

/** Stage the 5 planning tables plus `StringPathHash.bin` and `manifest.hgmmap`. */
export async function stageArtworkPlanningInputs(
  source: VfsDirectorySource,
  stager: Stager,
): Promise<void> {
  const tableEntries: VfsFileEntry[] = [];
  for (const name of ARTWORK_PLAN_TABLES) {
    const vfsPath = `Data/TableCfg/${name}.bytes`;
    const entry = source.entry(GROUPS.tables, vfsPath);
    if (!entry) {
      throw new Error(`artwork planning table missing from catalog ${GROUPS.tables}: ${vfsPath}`);
    }
    tableEntries.push(entry);
  }
  await stager.stage(GROUPS.tables, tableEntries);

  const pathEntry =
    source.entryBySuffix(GROUPS.pathHash, "/StringPathHash.bin") ??
    source.entryBySuffix(GROUPS.pathHash, "StringPathHash.bin");
  if (!pathEntry) {
    throw new Error(`VFS group ${GROUPS.pathHash} has no StringPathHash.bin`);
  }
  await stager.stage(GROUPS.pathHash, [pathEntry]);

  const manifestEntry =
    source.entryBySuffix(GROUPS.bundleManifest, "/manifest.hgmmap") ??
    source.entryBySuffix(GROUPS.bundleManifest, "manifest.hgmmap");
  if (!manifestEntry) {
    throw new Error(`VFS group ${GROUPS.bundleManifest} has no manifest.hgmmap`);
  }
  await stager.stage(GROUPS.bundleManifest, [manifestEntry]);
}

/** Stage a specific list of logical `.ab` bundle paths (e.g. `main/<hash>.ab` or `initial/<hash>.ab`). */
export async function stageArtworkBundles(
  source: VfsDirectorySource,
  stager: Stager,
  bundleFiles: readonly string[],
): Promise<void> {
  const mainEntries: VfsFileEntry[] = [];
  const initialEntries: VfsFileEntry[] = [];
  const seen = new Set<string>();

  for (const bundleFile of bundleFiles) {
    if (seen.has(bundleFile)) continue;
    seen.add(bundleFile);
    const isMain = /^main\//i.test(bundleFile);
    const group = isMain ? GROUPS.mainBundles : GROUPS.initialBundles;
    const entry = source.entry(group, BUNDLE_PREFIX + bundleFile);
    if (!entry) {
      throw new Error(`artwork bundle missing from VFS catalog ${group}: ${bundleFile}`);
    }
    if (entry.length > ARTWORK_BUNDLE_LIMITS.maxBundleBytes) {
      throw new Error(
        `artwork bundle ${bundleFile} exceeds maxBundleBytes (${entry.length} > ${ARTWORK_BUNDLE_LIMITS.maxBundleBytes})`,
      );
    }
    if (isMain) mainEntries.push(entry);
    else initialEntries.push(entry);
  }

  if (mainEntries.length > 0) {
    await stager.stage(GROUPS.mainBundles, mainEntries);
  }
  if (initialEntries.length > 0) {
    await stager.stage(GROUPS.initialBundles, initialEntries);
  }
}
