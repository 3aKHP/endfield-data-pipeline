/**
 * The CDN as an input: resolve where the six VFS groups live for the current
 * upstream version, then stage exactly the selected ranges.
 *
 * The launcher API names one resource version. Both resource indexes must
 * agree with it and with each other before anything is downloaded, so a
 * version change in the middle of a build cannot mix inputs.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  fetchLatestCnGame,
  fetchLatestCnResources,
  type GameResourceEntry,
} from "../cdn/launcher.js";
import { fetchResIndex, type ResIndexFileEntry, type ResIndexManifest } from "../cdn/resIndex.js";
import { StrictFetcher, mapLimit } from "../cdn/strictRange.js";
import type { VfsFileEntry } from "../formats/vfsCatalog.js";
import type { ReadingVersions } from "./contract.js";
import { split } from "./formats/ranges.js";
import { GROUP_ORDER, catalogPath } from "./groups.js";
import {
  StageFiles,
  rangesFor,
  type StageMetrics,
  type Stager,
} from "./stage.js";

/** Catalogs are small; anything this large is not one. */
const MAX_CATALOG_BYTES = 128 * 1024 * 1024;
const RESOURCE_NAMES = ["main", "initial"] as const;
type ResourceName = (typeof RESOURCE_NAMES)[number];

export interface CdnGroup {
  /** Resource tree that holds the group. */
  resource: ResourceName;
  /** Directory of the group's files, without a trailing slash. */
  base: string;
  blc: ResIndexFileEntry;
  /** Full size of every chunk file, to check `Content-Range` against. */
  chunks: Map<string, number>;
}

export interface CdnLayout {
  versions: ReadingVersions;
  groups: Map<string, CdnGroup>;
}

function findResource(list: GameResourceEntry[], name: ResourceName): GameResourceEntry {
  const matches = list.filter((r) => r.name === name);
  if (matches.length !== 1) {
    throw new Error(`upstream resources list ${matches.length} entries named ${name}`);
  }
  return matches[0]!;
}

/** Ask the launcher API where everything is and check that the versions compose. */
export async function resolveCdn(): Promise<CdnLayout> {
  const game = await fetchLatestCnGame();
  const resources = await fetchLatestCnResources(game);
  const owners = Object.fromEntries(
    RESOURCE_NAMES.map((name) => [name, findResource(resources.resources, name)]),
  ) as Record<ResourceName, GameResourceEntry>;
  const composed = `initial_${owners.initial.version}_main_${owners.main.version}`;
  if (resources.resVersion !== composed) {
    throw new Error(
      `resource versions do not compose res_version: ${composed} versus ${resources.resVersion}`,
    );
  }
  const indexes = new Map<ResourceName, ResIndexManifest>();
  for (const name of RESOURCE_NAMES) {
    indexes.set(name, await fetchResIndex(owners[name].path, `index_${name}.json`));
  }

  const groups = new Map<string, CdnGroup>();
  for (const group of GROUP_ORDER) {
    const suffix = `/${group}/${group}.blc`;
    const prefix = `VFS/${group}/`;
    // A group must live in exactly one index; two would mean the trees disagree.
    const holders = RESOURCE_NAMES.filter((name) =>
      indexes.get(name)!.files.some((f) => f.name.endsWith(suffix)),
    );
    if (holders.length !== 1) {
      throw new Error(
        `catalog of VFS group ${group} appears in ${holders.length} resource indexes; expected exactly one`,
      );
    }
    const resource = holders[0]!;
    const files = indexes.get(resource)!.files;
    const blc = files.find((f) => f.name.endsWith(suffix))!;
    if (blc.size > MAX_CATALOG_BYTES) {
      throw new Error(`catalog of VFS group ${group} is ${blc.size} bytes`);
    }
    const chunks = new Map(
      files
        .filter((f) => f.name.startsWith(prefix) && f.name.endsWith(".chk"))
        .map((f) => [f.name.slice(prefix.length, -".chk".length), f.size]),
    );
    groups.set(group, { resource, base: `${owners[resource].path}/VFS/${group}`, blc, chunks });
  }
  return {
    versions: {
      launcher: game.version,
      game: game.gameVersion,
      res: resources.resVersion,
      main: owners.main.version,
      initial: owners.initial.version,
    },
    groups,
  };
}

function groupOf(layout: CdnLayout, group: string): CdnGroup {
  const spec = layout.groups.get(group);
  if (!spec) throw new Error(`VFS group ${group} is not part of the resolved layout`);
  return spec;
}

/** Stage selected ranges straight from the CDN into a private directory. */
export class CdnStager implements Stager {
  readonly metrics: StageMetrics = { ranges: 0, pieces: 0, bytes: 0, catalogBytes: 0 };
  private readonly files: StageFiles;

  constructor(
    stageRoot: string,
    private readonly layout: CdnLayout,
    private readonly fetcher: StrictFetcher,
    private readonly concurrency: number,
  ) {
    this.files = new StageFiles(stageRoot);
  }

  async putCatalog(group: string): Promise<void> {
    const spec = groupOf(this.layout, group);
    const bytes = await this.fetcher.whole(`${spec.base}/${group}.blc`, {
      size: spec.blc.size,
      md5: spec.blc.md5,
    });
    const target = catalogPath(this.files.root, group);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
    this.metrics.catalogBytes += bytes.length;
  }

  async stage(group: string, entries: readonly VfsFileEntry[]): Promise<void> {
    const spec = groupOf(this.layout, group);
    const ranges = rangesFor(entries);
    // `split` takes the cap as its second argument, so it cannot be handed to `flatMap` directly.
    const pieces = ranges.flatMap((range) => split(range));
    this.metrics.ranges += ranges.length;
    this.metrics.pieces += pieces.length;
    this.metrics.bytes += pieces.reduce((sum, piece) => sum + piece.length, 0);
    await mapLimit(pieces, this.concurrency, async (piece) => {
      const total = spec.chunks.get(piece.chunkMd5);
      if (total === undefined) {
        throw new Error(
          `chunk ${piece.chunkMd5} of VFS group ${group} is not listed in the resource index`,
        );
      }
      const bytes = await this.fetcher.range(
        `${spec.base}/${piece.chunkMd5}.chk`,
        piece.offset,
        piece.length,
        total,
      );
      this.files.write(group, piece.chunkMd5, piece.offset, bytes);
    });
  }

  close(): void {
    this.files.close();
  }
}
