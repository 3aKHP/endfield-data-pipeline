import type { Buffer } from "node:buffer";
import type { VfsCatalog } from "../formats/vfsCatalog.js";
import { DIALOG_ASSET, locate } from "./formats/locator.js";
import { GROUP_ORDER } from "./groups.js";
import {
  METADATA_FILES,
  bundleSelection,
  fixedSelection,
  metadataSelection,
  ofGroup,
  type Planned,
} from "./select.js";
import type { VfsDirectorySource } from "./source.js";
import type { Stager } from "./stage.js";

export interface PlanOptions {
  /**
   * Stage the table and JsonData inputs. The catalog check leaves them out:
   * its fingerprint needs nothing but the two path maps, which cost a
   * fraction of the bulk data.
   */
  data: boolean;
}

/** Read the two path maps through the source, in manifest order. */
export function readMetadata(
  source: VfsDirectorySource,
  plan: readonly Planned[],
): [Buffer, Buffer] {
  const metadata = plan.filter((p) => METADATA_FILES.some((m) => m.group === p.group));
  const first = metadata[0];
  const second = metadata[1];
  if (!first || !second) throw new Error("the two path maps must both be planned");
  return [
    source.read(first.group, first.entry.name),
    source.read(second.group, second.entry.name),
  ];
}

export async function completePlan(
  source: VfsDirectorySource,
  stager: Stager | null,
  options: PlanOptions = { data: true },
): Promise<Planned[]> {
  const catalogs = new Map<string, VfsCatalog>(
    GROUP_ORDER.map((group) => [group, source.catalog(group)]),
  );
  const fixed = fixedSelection(catalogs);
  const metadata = metadataSelection(catalogs);
  if (stager && options.data) {
    for (const group of new Set(fixed.map((p) => p.group))) {
      await stager.stage(group, ofGroup(fixed, group));
    }
  }
  if (stager) {
    for (const { group } of metadata) {
      await stager.stage(group, ofGroup(metadata, group));
    }
  }
  // Dialogue trees and playable tracks: everything the build reads from bundles.
  const [paths, manifest] = readMetadata(source, metadata);
  const location = locate(paths, manifest, DIALOG_ASSET);
  if (location.found.size !== location.wanted) {
    throw new Error(
      `asset mapping is incomplete: ${location.wanted} dialogue assets, ${location.found.size} located`,
    );
  }
  const bundles = bundleSelection(catalogs, location.found);
  if (stager && options.data) {
    for (const group of new Set(bundles.map((p) => p.group))) {
      await stager.stage(group, ofGroup(bundles, group));
    }
  }
  return [...fixed, ...metadata, ...bundles];
}
