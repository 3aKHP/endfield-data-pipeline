import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, openSync, readSync, closeSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StrictFetcher, type StrictFetchOptions } from "../../src/cdn/strictRange.js";
import type { VfsFileEntry } from "../../src/formats/vfsCatalog.js";
import { CdnStager, type CdnLayout } from "../../src/reading/cdn.js";
import { GROUPS } from "../../src/reading/groups.js";
import { GuardedStager, LocalStager } from "../../src/reading/stage.js";

const CHUNK = "A".repeat(32);
const OTHER = "B".repeat(32);

function entry(name: string, chunkMd5: string, offset: number, length: number): VfsFileEntry {
  return {
    name,
    chunkMd5,
    dataMd5: createHash("md5").update(name).digest("hex").toUpperCase(),
    offset,
    length,
    blockType: 0,
    ivSeed: null,
  };
}

function slice(path: string, offset: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try {
    readSync(fd, out, 0, length, offset);
  } finally {
    closeSync(fd);
  }
  return out;
}

function temp(): string {
  return mkdtempSync(join(tmpdir(), "efdp-stage-"));
}

describe("staging a local copy", () => {
  test("copies merged ranges piece by piece and leaves the rest of the chunk empty", async () => {
    const root = temp();
    try {
      const from = join(root, "from");
      const source = Buffer.alloc(70010);
      for (let i = 0; i < 5000; i++) source[100 + i] = (i * 7) & 255;
      const chunk = join(from, "VFS", GROUPS.tables, `${CHUNK}.chk`);
      mkdirSync(dirname(chunk), { recursive: true });
      writeFileSync(chunk, source);
      writeFileSync(join(from, "VFS", GROUPS.tables, `${GROUPS.tables}.blc`), "catalog");
      const stager = new LocalStager(from, join(root, "stage"));
      await stager.putCatalog(GROUPS.tables);
      await stager.stage(GROUPS.tables, [
        entry("b", CHUNK, 200, 30),
        entry("a", CHUNK, 100, 50),
        entry("far", CHUNK, 70000, 10),
      ]);
      stager.close();
      const staged = join(root, "stage", "VFS", GROUPS.tables);
      expect(slice(join(staged, `${CHUNK}.chk`), 100, 50).equals(source.subarray(100, 150))).toBe(true);
      expect(slice(join(staged, `${CHUNK}.chk`), 200, 30).equals(source.subarray(200, 230))).toBe(true);
      // The gap between the two neighbours was copied too; everything else is a hole.
      expect(slice(join(staged, `${CHUNK}.chk`), 0, 100).every((b) => b === 0)).toBe(true);
      expect(slice(join(staged, `${CHUNK}.chk`), 230, 69770).every((b) => b === 0)).toBe(true);
      expect(slice(join(staged, `${CHUNK}.chk`), 70000, 10).equals(source.subarray(70000, 70010))).toBe(true);
      expect(stager.metrics).toEqual({ ranges: 2, pieces: 2, bytes: 140, catalogBytes: 7 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a guarded stager checks free space before every group and passes metrics through", async () => {
    const root = temp();
    try {
      const from = join(root, "from");
      mkdirSync(join(from, "VFS", GROUPS.json), { recursive: true });
      writeFileSync(join(from, "VFS", GROUPS.json, `${GROUPS.json}.blc`), "catalog");
      const inner = new LocalStager(from, join(root, "stage"));
      const guarded = new GuardedStager(inner, root);
      await guarded.putCatalog(GROUPS.json);
      expect(guarded.metrics).toBe(inner.metrics);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("staging from the CDN", () => {
  const MIB = 2 ** 20;

  function layout(chunkSize: number): CdnLayout {
    return {
      versions: { launcher: "0", game: "0", res: "r", main: "0", initial: "0" },
      groups: new Map([
        [
          GROUPS.tables,
          {
            resource: "main",
            base: "https://cdn.example/VFS/" + GROUPS.tables,
            blc: { name: `VFS/${GROUPS.tables}/${GROUPS.tables}.blc`, md5: "", size: 0 },
            chunks: new Map([[CHUNK, chunkSize]]),
          },
        ],
      ]),
    };
  }

  test("a large slice is requested in pieces of at most 8 MiB and written at its offset", async () => {
    const root = temp();
    try {
      const source = Buffer.alloc(20 * MIB + 1000, 7);
      const ranges: string[] = [];
      const options: StrictFetchOptions = {
        sleep: async () => {},
        fetcher: (async (input: string | URL | Request, init: RequestInit = {}) => {
          const header = new Headers(init.headers).get("Range")!;
          ranges.push(header);
          const [start, end] = header.replace("bytes=", "").split("-").map(Number) as [number, number];
          return new Response(source.subarray(start, end + 1), {
            status: 206,
            headers: { "content-range": `bytes ${start}-${end}/${source.length}` },
          });
        }) as unknown as typeof fetch,
      };
      const stager = new CdnStager(join(root, "stage"), layout(source.length), new StrictFetcher(options), 3);
      await stager.stage(GROUPS.tables, [entry("big", CHUNK, 500, 20 * MIB)]);
      stager.close();
      expect(ranges).toHaveLength(3);
      // 8 MiB is 8,388,608 bytes: the first piece ends 8,388,607 bytes after its start.
      expect(ranges[0]).toBe("bytes=500-8389107");
      expect(ranges.at(-1)).toBe(`bytes=${500 + 2 * 8 * MIB}-${500 + 20 * MIB - 1}`);
      const staged = join(root, "stage", "VFS", GROUPS.tables, `${CHUNK}.chk`);
      expect(slice(staged, 500, 20 * MIB).equals(source.subarray(500, 500 + 20 * MIB))).toBe(true);
      expect(slice(staged, 0, 500).every((b) => b === 0)).toBe(true);
      expect(stager.metrics).toEqual({ ranges: 1, pieces: 3, bytes: 20 * MIB, catalogBytes: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a chunk missing from the resource index is refused before any request", async () => {
    const root = temp();
    try {
      let requests = 0;
      const options: StrictFetchOptions = {
        fetcher: (async () => {
          requests++;
          return new Response("", { status: 500 });
        }) as unknown as typeof fetch,
      };
      const stager = new CdnStager(join(root, "stage"), layout(1000), new StrictFetcher(options), 1);
      await expect(stager.stage(GROUPS.tables, [entry("x", OTHER, 0, 10)])).rejects.toThrow("not listed");
      expect(requests).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("catalogs are checked against the index and placed for the build", async () => {
    const root = temp();
    try {
      const bytes = Buffer.from("catalog-bytes");
      const spec = layout(1000);
      spec.groups.get(GROUPS.tables)!.blc = {
        name: "VFS/x.blc",
        size: bytes.length,
        md5: createHash("md5").update(bytes).digest("hex").toUpperCase(),
      };
      const options: StrictFetchOptions = {
        fetcher: (async () => new Response(bytes)) as unknown as typeof fetch,
      };
      const stager = new CdnStager(join(root, "stage"), spec, new StrictFetcher(options), 1);
      await stager.putCatalog(GROUPS.tables);
      expect(slice(join(root, "stage", "VFS", GROUPS.tables, `${GROUPS.tables}.blc`), 0, bytes.length).equals(bytes)).toBe(true);
      expect(stager.metrics.catalogBytes).toBe(bytes.length);
      await expect(stager.putCatalog(GROUPS.json)).rejects.toThrow("not part of the resolved layout");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
