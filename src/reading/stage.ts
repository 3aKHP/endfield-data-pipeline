/**
 * Staging: materialize just the selected slices of a VFS group inside a
 * private directory with the VFS layout, so the build can read a sparse copy
 * through the same code path as an installed client.
 *
 * A `Stager` is either a local copy of selected ranges (replay, a diagnostic)
 * or the CDN client (the formal input). Both write the same pieces, so the
 * request plan of one is a faithful rehearsal of the other.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import type { VfsFileEntry } from "../formats/vfsCatalog.js";
import { plan, split, type Slice } from "./formats/ranges.js";
import { catalogPath, chunkPath } from "./groups.js";
import { requireFreeSpace } from "./fs.js";

export interface StageMetrics {
  /** Ranges after merging, i.e. what one request each would cost. */
  ranges: number;
  /** Pieces of at most 8 MiB the ranges are fetched in. */
  pieces: number;
  bytes: number;
  /** Bytes of catalog files copied or downloaded. */
  catalogBytes: number;
}

export interface Stager {
  /** Place the catalog of `group` where the build expects it. */
  putCatalog(group: string): Promise<void>;
  /** Write the merged ranges of the group's selected entries into the staging directory. */
  stage(group: string, entries: readonly VfsFileEntry[]): Promise<void>;
  readonly metrics: StageMetrics;
}

/** Open handles for staged chunk files; several pieces may share one file. */
export class StageFiles {
  private readonly handles = new Map<string, number>();

  constructor(readonly root: string) {}

  private open(group: string, chunkMd5: string): number {
    const path = chunkPath(this.root, group, chunkMd5);
    const key = `${group}/${chunkMd5}`;
    let fd = this.handles.get(key);
    if (fd === undefined) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      fd = openSync(path, existsSync(path) ? "r+" : "wx", 0o600);
      this.handles.set(key, fd);
    }
    return fd;
  }

  write(group: string, chunkMd5: string, offset: number, bytes: Buffer): void {
    const fd = this.open(group, chunkMd5);
    if (writeSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) {
      throw new Error(`short staging write: ${group}/${chunkMd5}@${offset}`);
    }
  }

  close(): void {
    for (const fd of this.handles.values()) closeSync(fd);
    this.handles.clear();
  }
}

/** Merge the selected entries of one group into ranges. */
export function rangesFor(entries: readonly VfsFileEntry[]): Slice[] {
  return plan(entries);
}

/** Bytes the ranges of a plan will write. */
export function plannedBytes(entries: readonly VfsFileEntry[]): number {
  return rangesFor(entries).reduce((sum, range) => sum + range.length, 0);
}

function track(metrics: StageMetrics, ranges: readonly Slice[]): void {
  metrics.ranges += ranges.length;
  metrics.pieces += ranges.reduce((sum, range) => sum + split(range).length, 0);
  metrics.bytes += ranges.reduce((sum, range) => sum + range.length, 0);
}

/** Copy selected ranges from an installed VFS tree, in the same pieces the CDN sends. */
export class LocalStager implements Stager {
  readonly metrics: StageMetrics = { ranges: 0, pieces: 0, bytes: 0, catalogBytes: 0 };
  private readonly files: StageFiles;

  constructor(
    readonly from: string,
    stageRoot: string,
  ) {
    this.files = new StageFiles(stageRoot);
  }

  async putCatalog(group: string): Promise<void> {
    const source = catalogPath(this.from, group);
    const target = catalogPath(this.files.root, group);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(source, target);
    this.metrics.catalogBytes += statSync(target).size;
  }

  async stage(group: string, entries: readonly VfsFileEntry[]): Promise<void> {
    const ranges = rangesFor(entries);
    track(this.metrics, ranges);
    for (const piece of ranges.flatMap((range) => split(range))) {
      this.files.write(group, piece.chunkMd5, piece.offset, this.read(group, piece));
    }
  }

  private read(group: string, piece: Slice): Buffer {
    const bytes = Buffer.alloc(piece.length);
    const fd = openSync(chunkPath(this.from, group, piece.chunkMd5), "r");
    try {
      if (readSync(fd, bytes, 0, bytes.length, piece.offset) !== bytes.length) {
        throw new Error(`short read from ${group}/${piece.chunkMd5}@${piece.offset}`);
      }
    } finally {
      closeSync(fd);
    }
    return bytes;
  }

  close(): void {
    this.files.close();
  }
}

/**
 * Refuse to stage onto a disk that cannot hold the result. The check runs
 * before every group, so a plan that grows in phases is still covered.
 */
export class GuardedStager implements Stager {
  constructor(
    private readonly inner: Stager,
    private readonly root: string,
  ) {}

  putCatalog(group: string): Promise<void> {
    return this.inner.putCatalog(group);
  }

  async stage(group: string, entries: readonly VfsFileEntry[]): Promise<void> {
    requireFreeSpace(this.root, plannedBytes(entries), `staging VFS group ${group}`);
    await this.inner.stage(group, entries);
  }

  get metrics(): StageMetrics {
    return this.inner.metrics;
  }
}
