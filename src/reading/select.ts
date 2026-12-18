/**
 * Which logical resources a text snapshot is built from.
 *
 * Selection is a pure function of the catalogs and, for bundles, of the asset
 * path maps. The build asserts at the end that it read exactly this set, which
 * is what lets a catalog-only check decide whether anything relevant changed.
 */
import type { VfsCatalog, VfsFileEntry } from "../formats/vfsCatalog.js";
import type { SelectedEntry } from "./contract.js";
import { GROUPS, STAGED_GROUPS } from "./groups.js";

/**
 * JsonData inputs: missions, levels and scripts, the string pool and the four
 * gameplay tables the level evidence needs. Mission metadata files are excluded.
 */
export const JSON_SELECTION =
  /^Data\/Json\/(?:(?:MissionRuntimeAsset|LevelData|LevelScriptData)\/|StringPool\/StringPool\d+\.byte$|GameplayConfig\/(?:LevelBasicInfoTable|MissionAreaTable|NpcProxyTable|NpcProxyExDataTable)\.json$)/;

export function isJsonInput(name: string): boolean {
  return JSON_SELECTION.test(name) && !name.endsWith("_meta.json");
}

/** The two small path maps that decide which bundles are needed. */
export const METADATA_FILES: ReadonlyArray<{ group: string; suffix: string }> = [
  { group: GROUPS.pathHash, suffix: "/StringPathHash.bin" },
  { group: GROUPS.bundleManifest, suffix: "/manifest.hgmmap" },
];

/** One planned input: the catalog entry and the group it lives in. */
export interface Planned {
  group: string;
  entry: VfsFileEntry;
}

type Catalogs = ReadonlyMap<string, VfsCatalog>;

function requireCatalog(catalogs: Catalogs, group: string): VfsCatalog {
  const catalog = catalogs.get(group);
  if (!catalog) throw new Error(`catalog for VFS group ${group} is not loaded`);
  return catalog;
}

/** Everything selected from the table and JsonData groups: all tables, the JsonData rule. */
export function fixedSelection(catalogs: Catalogs): Planned[] {
  const out: Planned[] = [];
  for (const entry of requireCatalog(catalogs, GROUPS.tables).files.values()) {
    out.push({ group: GROUPS.tables, entry });
  }
  for (const entry of requireCatalog(catalogs, GROUPS.json).files.values()) {
    if (isJsonInput(entry.name)) out.push({ group: GROUPS.json, entry });
  }
  return out;
}

/** The path maps, located by file name suffix in catalog order as the build reads them. */
export function metadataSelection(catalogs: Catalogs): Planned[] {
  return METADATA_FILES.map(({ group, suffix }) => {
    const entry = [...requireCatalog(catalogs, group).files.values()].find((e) =>
      e.name.endsWith(suffix),
    );
    if (!entry) throw new Error(`VFS group ${group} has no ${suffix}`);
    return { group, entry };
  });
}

/**
 * The bundles holding the located assets. `found` maps an asset path to a
 * bundle file in the `main/` or `initial/` group.
 */
export function bundleSelection(catalogs: Catalogs, found: ReadonlyMap<string, string>): Planned[] {
  const out: Planned[] = [];
  for (const file of new Set(found.values())) {
    const group = file.startsWith("main/") ? GROUPS.mainBundles : GROUPS.initialBundles;
    const entry = requireCatalog(catalogs, group).files.get("Data/Bundles/Windows/" + file);
    if (!entry) throw new Error(`bundle ${file} is not in the catalog of ${group}`);
    out.push({ group, entry });
  }
  return out;
}

/** The planned inputs of one group, as a stager needs them. */
export function ofGroup(selection: readonly Planned[], group: string): VfsFileEntry[] {
  return selection.filter((p) => p.group === group).map((p) => p.entry);
}

/** Groups that are staged range by range. */
export function isStagedGroup(group: string): boolean {
  return (STAGED_GROUPS as readonly string[]).includes(group);
}

/** The fingerprint view of a plan. */
export function plannedEntries(selection: readonly Planned[]): SelectedEntry[] {
  return selection.map(({ group, entry }) => ({
    group,
    name: entry.name,
    md5: entry.dataMd5,
    length: entry.length,
  }));
}

/** Key by which selections are compared and sorted. */
export function entryKey(entry: SelectedEntry): string {
  return `${entry.group} ${entry.name}`;
}

/** Compare two selections entry by entry; MD5 and length decide whether an entry changed. */
export function diffSelection(
  before: readonly SelectedEntry[],
  after: readonly SelectedEntry[],
): { added: SelectedEntry[]; removed: SelectedEntry[]; changed: SelectedEntry[] } {
  const old = new Map(before.map((e) => [entryKey(e), e]));
  const current = new Map(after.map((e) => [entryKey(e), e]));
  const added: SelectedEntry[] = [];
  const changed: SelectedEntry[] = [];
  for (const entry of after) {
    const previous = old.get(entryKey(entry));
    if (!previous) added.push(entry);
    else if (previous.md5 !== entry.md5 || previous.length !== entry.length) changed.push(entry);
  }
  const removed = before.filter((e) => !current.has(entryKey(e)));
  return { added, removed, changed };
}
