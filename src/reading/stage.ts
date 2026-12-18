/**
 * Staging: materialize just the selected slices of a VFS group inside a
 * private directory with the VFS layout, so the build can read a sparse copy
 * through the same code path as an installed client.
 *
 * A `Stager` is either a local copy of selected ranges (replay, a diagnostic)
 * or the CDN client (the formal input). Both write the same pieces, so the
 * request plan of one is a faithful rehearsal of the other.
 *
 * Every chunk keeps a ledger of the ranges that already hold data. Staging is
 * therefore idempotent and resumable: a rerun fetches only what an earlier,
 * interrupted run left out.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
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
  /** Pieces and bytes this run had to transfer. */
  bytes: number;
  /** Pieces a previous run had already staged. */
  reused: number;
  reusedBytes: number;
  /** Bytes of catalog files copied or downloaded. */
  catalogBytes: number;
  /** Catalogs found already in place and reused. */
  reusedCatalogs: number;
}

export interface Stager {
  /** Place the catalog of `group` where the build expects it. */
  putCatalog(group: string): Promise<void>;
  /** Write the merged ranges of the group's selected entries into the staging directory. */
  stage(group: string, entries: readonly VfsFileEntry[]): Promise<void>;
  readonly metrics: StageMetrics;
}

export function emptyMetrics(): StageMetrics {
  return {
    ranges: 0,
    pieces: 0,
    bytes: 0,
    reused: 0,
    reusedBytes: 0,
    catalogBytes: 0,
    reusedCatalogs: 0,
  };
}

type Span = [offset: number, length: number];

/**
 * Which byte ranges of each staged chunk already hold data. Kept beside the
 * chunk as `<chunk>.chk.ranges.json` and rewritten atomically after every piece.
 */
export class Ledger {
  private readonly spans = new Map<string, Span[]>();

  constructor(private readonly root: string) {}

  private path(group: string, chunkMd5: string): string {
    return `${chunkPath(this.root, group, chunkMd5)}.ranges.json`;
  }

  private load(group: string, chunkMd5: string): Span[] {
    const key = `${group}/${chunkMd5}`;
    const cached = this.spans.get(key);
    if (cached) return cached;
    const spans: Span[] = [];
    const file = this.path(group, chunkMd5);
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!Array.isArray(parsed)) throw new Error(`staging ledger of ${key} is corrupt`);
      let end = 0;
      for (const entry of parsed) {
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw new Error(`staging ledger of ${key} is corrupt`);
        }
        const [offset, length] = entry as Span;
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length < 1 || offset < end) {
          throw new Error(`staging ledger of ${key} is corrupt`);
        }
        spans.push([offset, length]);
        end = offset + length;
      }
    }
    this.spans.set(key, spans);
    return spans;
  }

  /** Parts of `[offset, offset + length)` that hold no data yet. */
  missing(group: string, chunkMd5: string, offset: number, length: number): Span[] {
    const spans = this.load(group, chunkMd5);
    const out: Span[] = [];
    let at = offset;
    const limit = offset + length;
    for (const [start, size] of spans) {
      if (start >= limit) break;
      if (start > at) out.push([at, Math.min(start, limit) - at]);
      at = Math.max(at, start + size);
      if (at >= limit) return out;
    }
    if (at < limit) out.push([at, limit - at]);
    return out;
  }

  /** Note that `[offset, offset + length)` now holds data. */
  record(group: string, chunkMd5: string, offset: number, length: number): void {
    const key = `${group}/${chunkMd5}`;
    const sorted = [...this.load(group, chunkMd5), [offset, length] as Span].sort((a, b) => a[0] - b[0]);
    const merged: Span[] = [];
    for (const span of sorted) {
      const last = merged.at(-1);
      const reach = last ? Math.max(last[0] + last[1], span[0] + span[1]) : 0;
      if (last && span[0] <= last[0] + last[1]) last[1] = reach - last[0];
      else merged.push([span[0], span[1]]);
    }
    this.spans.set(key, merged);
    const file = this.path(group, chunkMd5);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(merged), { mode: 0o600 });
    renameSync(temporary, file);
  }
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

/** Bytes the ranges of a plan cover, staged or not. */
export function plannedBytes(entries: readonly VfsFileEntry[]): number {
  return rangesFor(entries).reduce((sum, range) => sum + range.length, 0);
}

/**
 * The plan of one group, cut into request pieces and split into what is
 * already staged and what this run has to transfer.
 */
export function divide(entries: readonly VfsFileEntry[], ledger: Ledger, group: string): { pieces: Slice[]; pending: Slice[] } {
  const pieces = rangesFor(entries).flatMap((range) => split(range));
  // A piece with any gap in it is transferred whole; partial pieces are rare.
  const pending = pieces.filter((piece) => ledger.missing(group, piece.chunkMd5, piece.offset, piece.length).length > 0);
  return { pieces, pending };
}

/** Copy a catalog file into the staging directory unless it is already there. */
export function copyCatalog(from: string, root: string, group: string): boolean {
  const target = catalogPath(root, group);
  if (existsSync(target)) return false;
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  copyFileSync(catalogPath(from, group), target);
  return true;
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

/** Copy selected ranges from an installed VFS tree, in the same pieces the CDN sends. */
export class LocalStager implements Stager {
  readonly metrics: StageMetrics = emptyMetrics();
  private readonly files: StageFiles;
  private readonly ledger: Ledger;

  constructor(
    readonly from: string,
    stageRoot: string,
  ) {
    this.files = new StageFiles(stageRoot);
    this.ledger = new Ledger(stageRoot);
  }

  async putCatalog(group: string): Promise<void> {
    if (copyCatalog(this.from, this.files.root, group)) {
      this.metrics.catalogBytes += statSync(catalogPath(this.files.root, group)).size;
    } else {
      this.metrics.reusedCatalogs++;
    }
  }

  async stage(group: string, entries: readonly VfsFileEntry[]): Promise<void> {
    const { pieces, pending } = divide(entries, this.ledger, group);
    this.metrics.ranges += rangesFor(entries).length;
    this.metrics.pieces += pieces.length;
    this.metrics.reused += pieces.length - pending.length;
    for (const piece of pending) {
      this.metrics.bytes += piece.length;
      this.files.write(group, piece.chunkMd5, piece.offset, this.read(group, piece));
      this.ledger.record(group, piece.chunkMd5, piece.offset, piece.length);
    }
    this.metrics.reusedBytes += pieces.reduce((sum, piece) => sum + piece.length, 0) - pending.reduce((sum, piece) => sum + piece.length, 0);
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
