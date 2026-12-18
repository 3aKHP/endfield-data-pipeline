/**
 * Decoded game tables and the two asset path maps, read through a
 * `VfsDirectorySource`. A handful of tables and the string pool are read by
 * several stages; those are parsed once per build.
 */
import {
  parseSparkTable,
  sparkTableToRecord,
} from "../formats/sparkBuffer.js";
import { strings as readStringPool, type StringPool } from "./formats/pool.js";
import type { Row } from "./json.js";
import { BUNDLE_PREFIX, GROUPS } from "./groups.js";
import type { PayloadReader } from "./formats/bundle.js";
import type { VfsFileEntry } from "../formats/vfsCatalog.js";
import type { VfsDirectorySource } from "./source.js";

/**
 * The sibling decoder expects a map root. Wrap a singleton bean in a
 * one-entry map appended to a private copy, preserving all original offsets.
 */
export function mapRoot(b: Buffer): Buffer {
  const root = b.readUInt32LE(4);
  if (b[root] !== 8) return b;
  const end = b.indexOf(0, root + 1);
  if (end < 0) throw new Error("invalid bean name");
  const hash = b.readUInt32LE((end + 4) & ~3);
  const pos = (b.length + 3) & ~3;
  const out = Buffer.alloc(pos + 28);
  b.copy(out);
  out.writeUInt32LE(pos, 4);
  out.writeUInt32LE(pos + 8, 8);
  out.set([10, 0, 2, 8], pos);
  out.writeUInt32LE(hash, pos + 4);
  out.writeUInt32LE(1, pos + 8);
  out.writeUInt32LE(pos + 20, pos + 12);
  out.writeUInt32LE(1, pos + 16);
  out.writeUInt32LE(b.readUInt32LE(8), pos + 24);
  return out;
}

const JSON_PATH = "Data/Json/";
const POOL_PATH = JSON_PATH + "StringPool/";

/** Everything the extraction stages need to read inputs. */
export class BuildReader {
  private readonly memo = new Map<string, Row>();
  private pool: StringPool | undefined;

  constructor(
    readonly source: VfsDirectorySource,
    private readonly payload: PayloadReader,
  ) {}

  /** Parse a `Data/TableCfg/<name>.bytes` table into a key-sorted record. */
  table(name: string): Row {
    const bytes = this.source.read(GROUPS.tables, `Data/TableCfg/${name}.bytes`);
    return sparkTableToRecord(parseSparkTable(mapRoot(bytes))) as Row;
  }

  /** `table`, parsed once per build. */
  cached(name: string): Row {
    let row = this.memo.get(name);
    if (!row) {
      row = this.table(name);
      this.memo.set(name, row);
    }
    return row;
  }

  /** Decode a JSON file of the JsonData group, given by its full logical path. */
  json(path: string): unknown {
    return JSON.parse(this.source.read(GROUPS.json, path).toString());
  }

  /** Every string constant a level script can refer to, parsed once per build. */
  strings(): StringPool {
    this.pool ??= readStringPool((name) => this.source.read(GROUPS.json, POOL_PATH + name));
    return this.pool;
  }

  /** Catalog entry of one bundle in the `main` or `initial` group. */
  bundleEntry(file: string): VfsFileEntry | undefined {
    const group = file.startsWith("main/") ? GROUPS.mainBundles : GROUPS.initialBundles;
    return this.source.entry(group, BUNDLE_PREFIX + file);
  }

  /** Unpacked contents of one bundle in the `main` or `initial` group. */
  bundle(file: string): Buffer {
    const group = file.startsWith("main/") ? GROUPS.mainBundles : GROUPS.initialBundles;
    const entry = this.source.entry(group, BUNDLE_PREFIX + file);
    if (!entry) throw new Error("missing bundle " + file);
    return this.payload(this.source.read(group, entry.name));
  }
}
