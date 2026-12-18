/**
 * Complete the selection plan: what the catalogs alone select, plus the
 * bundles the two path maps point at. With a stager, each part is staged as
 * soon as it is known; without one, the plan is only computed.
 */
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
): Promise<Planned[]> {
  const catalogs = new Map<string, VfsCatalog>(
    GROUP_ORDER.map((group) => [group, source.catalog(group)]),
  );
  const fixed = fixedSelection(catalogs);
  const metadata = metadataSelection(catalogs);
  if (stager) {
    for (const group of new Set(fixed.map((p) => p.group))) {
      await stager.stage(group, ofGroup(fixed, group));
    }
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
  if (stager) {
    for (const group of new Set(bundles.map((p) => p.group))) {
      await stager.stage(group, ofGroup(bundles, group));
    }
  }
  return [...fixed, ...metadata, ...bundles];
}
