/**
 * Read-only access to a VFS directory tree, either an installed client or a
 * private staged copy. Every logical file read is verified against its catalog
 * entry and recorded, so the selected-input fingerprint falls out of what the
 * build actually consumed.
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import {
  decryptVfsFileInPlace,
  parseVfsCatalog,
  type VfsCatalog,
  type VfsFileEntry,
} from "../formats/vfsCatalog.js";
import type { SelectedEntry } from "./contract.js";
import { GROUP_ORDER, catalogPath, chunkPath } from "./groups.js";

interface CatalogState {
  catalog: VfsCatalog;
  /** SHA-256 and MD5 of the catalog file itself. */
  sha256: string;
  md5: string;
}

export class VfsDirectorySource {
  private readonly catalogs = new Map<string, CatalogState>();
  private readonly selected = new Map<string, SelectedEntry>();

  constructor(
    readonly root: string,
    private readonly key: Uint8Array,
  ) {}

  private load(group: string): CatalogState {
    let state = this.catalogs.get(group);
    if (!state) {
      const bytes = readFileSync(catalogPath(this.root, group));
      state = {
        catalog: parseVfsCatalog(bytes, this.key),
        sha256: createHash("sha256").update(bytes).digest("hex"),
        md5: createHash("md5").update(bytes).digest("hex").toUpperCase(),
      };
      this.catalogs.set(group, state);
    }
    return state;
  }

  catalog(group: string): VfsCatalog {
    return this.load(group).catalog;
  }

  sha256(group: string): string {
    return this.load(group).sha256;
  }

  md5(group: string): string {
    return this.load(group).md5;
  }

  /** Catalog digests in manifest order. Only groups already loaded are included. */
  indexDigests(groups: readonly string[] = GROUP_ORDER): Record<string, string> {
    const out: Record<string, string> = {};
    for (const group of groups) out[group] = this.sha256(group);
    return out;
  }

  entry(group: string, name: string): VfsFileEntry | undefined {
    return this.catalog(group).files.get(name);
  }

  /** The first entry whose name ends with `suffix`, in catalog order. */
  entryBySuffix(group: string, suffix: string): VfsFileEntry | undefined {
    for (const entry of this.catalog(group).files.values()) {
      if (entry.name.endsWith(suffix)) return entry;
    }
    return undefined;
  }

  /** Logical paths in catalog order. */
  names(group: string): string[] {
    return [...this.catalog(group).files.keys()];
  }

  has(group: string, name: string): boolean {
    return this.catalog(group).files.has(name);
  }

  /** Read, decrypt and verify one logical file. */
  read(group: string, name: string): Buffer {
    const entry = this.entry(group, name);
    if (!entry) throw new Error(`logical file is not in the catalog: ${group}/${name}`);
    const bytes = Buffer.alloc(entry.length);
    const fd = openSync(chunkPath(this.root, group, entry.chunkMd5), "r");
    try {
      if (readSync(fd, bytes, 0, bytes.length, entry.offset) !== bytes.length) {
        throw new Error(`short read: ${group}/${name}`);
      }
    } finally {
      closeSync(fd);
    }
    decryptVfsFileInPlace(bytes, this.load(group).catalog.version, entry, this.key);
    const md5 = createHash("md5").update(bytes).digest("hex").toUpperCase();
    if (md5 !== entry.dataMd5) throw new Error(`digest mismatch: ${group}/${name}`);
    this.selected.set(`${group}/${name}`, {
      group,
      name,
      md5: entry.dataMd5,
      length: entry.length,
    });
    return bytes;
  }

  /** Record a catalog entry as selected without reading its chunk payload (e.g. verified incremental reuse). */
  recordSelected(group: string, name: string): VfsFileEntry {
    const entry = this.entry(group, name);
    if (!entry) throw new Error(`logical file is not in the catalog: ${group}/${name}`);
    this.selected.set(`${group}/${name}`, {
      group,
      name,
      md5: entry.dataMd5,
      length: entry.length,
    });
    return entry;
  }

  /** Every logical file read so far, each once. */
  selection(): SelectedEntry[] {
    return [...this.selected.values()];
  }
}
