/**
 * The six VFS groups a text snapshot is built from, and the paths inside them.
 * Group identifiers are catalog names of the CN Windows client.
 */
export const GROUPS = {
  /** `Data/TableCfg/*.bytes`: game tables, including every language table. */
  tables: "42A8FCA6",
  /** `Data/Json/*`: missions, levels, scripts, the string pool and gameplay config. */
  json: "775A31D1",
  /** Asset path to hash list shared by both bundle groups. */
  pathHash: "D6E622F7",
  /** Hash to bundle map shared by both bundle groups. */
  bundleManifest: "1CDDBF1F",
  /** Bundles that arrived through hot updates. */
  mainBundles: "7064D8E2",
  /** Bundles shipped with the installation image. */
  initialBundles: "0CE8FA57",
} as const;

export type Group = (typeof GROUPS)[keyof typeof GROUPS];

/** Order in which catalog digests are recorded and listed. */
export const GROUP_ORDER: readonly Group[] = [
  GROUPS.tables,
  GROUPS.json,
  GROUPS.pathHash,
  GROUPS.bundleManifest,
  GROUPS.mainBundles,
  GROUPS.initialBundles,
];

/** The four groups whose data is staged range by range. */
export const STAGED_GROUPS: readonly Group[] = GROUP_ORDER.slice(0, 4);

export const BUNDLE_PREFIX = "Data/Bundles/Windows/";

export function catalogPath(root: string, group: string): string {
  return `${root}/VFS/${group}/${group}.blc`;
}

export function chunkPath(root: string, group: string, chunkMd5: string): string {
  return `${root}/VFS/${group}/${chunkMd5}.chk`;
}
