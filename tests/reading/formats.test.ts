import { describe, expect, test } from "bun:test";
import { brotliCompressSync } from "node:zlib";
import { clips } from "../../src/reading/formats/clips.js";
import { coordinateKey, findPoint, references } from "../../src/reading/formats/evidence.js";
import { decode, inside, trace } from "../../src/reading/formats/flow.js";
import { DIALOG_ASSET, DIALOG_TREE, dialogTree, locate } from "../../src/reading/formats/locator.js";
import { strings, unpack } from "../../src/reading/formats/pool.js";
import { plan, split, totalBytes } from "../../src/reading/formats/ranges.js";

describe("block unpacking and the string pool", () => {
  test("normal and inverse LZ4 support overlapping terminal copies", () => {
    expect(unpack(Buffer.from([16, 65, 1, 0]), 5).toString()).toBe("AAAAA");
    expect(unpack(Buffer.from([1, 65, 0, 1]), 5, true).toString()).toBe("AAAAA");
    expect(() => unpack(Buffer.from([0, 1, 0]), 4)).toThrow();
    expect(() => unpack(Buffer.alloc(1), -1)).toThrow();
  });

  /** A literals-only LZ4 block, enough to exercise the pool reader. */
  function literals(data: Buffer): Buffer {
    const length = data.length;
    const out: number[] = [];
    if (length < 15) {
      out.push(length << 4);
    } else {
      out.push(0xf0);
      let rest = length - 15;
      while (rest >= 255) {
        out.push(255);
        rest -= 255;
      }
      out.push(rest);
    }
    return Buffer.concat([Buffer.from(out), data]);
  }

  function poolBlock(entries: string[]): Buffer {
    const bodies = entries.map((s) => {
      const text = Buffer.from(s, "utf8");
      const b = Buffer.alloc(4 + text.length);
      b.writeUInt32LE(text.length, 0);
      text.copy(b, 4);
      return b;
    });
    const base = 4 + 4 * entries.length;
    const offsets = Buffer.alloc(base);
    offsets.writeUInt32LE(entries.length, 0);
    let at = base;
    bodies.forEach((body, i) => {
      offsets.writeUInt32LE(at - base, 4 + 4 * i);
      at += body.length;
    });
    const data = Buffer.concat([offsets, ...bodies]);
    const packed = literals(data);
    const block = Buffer.alloc(24);
    block.write("USPC", 0, "ascii");
    block.writeUInt32LE(1, 4);
    block.writeUInt32LE(1, 8);
    block.writeUInt32LE(entries.length, 12);
    block.writeUInt32LE(data.length, 16);
    block.writeUInt32LE(packed.length, 20);
    return Buffer.concat([block, packed]);
  }

  test("the pool is decoded block by block with a shared stride", () => {
    const blocks = [poolBlock(["a", "dlg_x", ""]), poolBlock(["c", "d", "e"])];
    const read = (name: string): Buffer => {
      const index = Number(/StringPool(\d+)/.exec(name)![1]);
      const block = blocks[index];
      if (!block) throw new Error("missing " + name);
      // The first file starts with the index of the last block.
      return index === 0 ? Buffer.concat([Buffer.from([1, 0, 0, 0]), block]) : block;
    };
    expect(strings(read)).toEqual({ all: ["a", "dlg_x", "", "c", "d", "e"], stride: 3 });
    const short = (name: string): Buffer => read(name.replace("StringPool0", "StringPool1"));
    expect(() => strings(short)).toThrow("pool count");
    // Only the last block may be shorter than the stride.
    const uneven = [poolBlock(["a", "b"]), poolBlock(["c", "d", "e"])];
    expect(() =>
      strings((name) => {
        const index = Number(/StringPool(\d+)/.exec(name)![1]);
        return index === 0 ? Buffer.concat([Buffer.from([1, 0, 0, 0]), uneven[0]!]) : uneven[1]!;
      }),
    ).toThrow("bad pool header 1");
  });
});

describe("scene references and tracking points", () => {
  test("pool hits require a known surrounding pattern", () => {
    const b = Buffer.alloc(28);
    b.writeUInt32LE(1, 8);
    const pool = ["", "dlg_demo_2"];
    expect(references(b, pool)).toHaveLength(0);
    b.fill(255, 12, 20);
    b[23] = 255;
    expect(references(b, pool)[0]?.pattern).toBe("interaction");
    b[7] = 4;
    expect(references(b, pool)).toHaveLength(0);
    b.writeInt32LE(0, 16);
    b.writeInt32LE(-2, 20);
    expect(references(b, pool)[0]?.pattern).toBe("constant");
  });

  test("the level-object form accepts both version words and counts others", () => {
    const pool = ["", "dlg_demo_2"];
    const levelObject = (word: number): Buffer => {
      const b = Buffer.alloc(24);
      b.writeUInt32LE(1, 8);
      b.writeInt32LE(114, 12);
      b.writeInt32LE(6, 16);
      b.writeInt32LE(word, 20);
      return b;
    };
    const hit = { id: "dlg_demo_2", pos: 8, poolIndex: 1, pattern: "level-object" } as const;
    expect(references(levelObject(0x04636702), pool)).toEqual([hit]);
    // The current game build carries a bumped version word at the same position.
    expect(references(levelObject(0x0463dd02), pool)).toEqual([hit]);
    // Any other word there is not a reference; it is counted, never dropped silently.
    const skipped = { unknownLevelObjectVersion: 0 };
    expect(references(levelObject(0x04649999), pool, skipped)).toHaveLength(0);
    expect(skipped.unknownLevelObjectVersion).toBe(1);
  });

  test("coordinates reject defaults and keep rounding error", () => {
    expect(coordinateKey({ x: 0, y: 0, z: 0 })).toBeNull();
    expect(coordinateKey({ x: NaN, y: 1, z: 1 })).toBeNull();
    const key = coordinateKey({ x: 1, y: 2, z: 3 })!;
    const b = Buffer.concat([Buffer.alloc(3), key]);
    expect(findPoint(b, key)).toEqual({ pos: 3, error: 0 });
    b.writeFloatLE(1.00004, 3);
    expect(findPoint(b, key)?.error).toBeGreaterThan(0);
    b.writeFloatLE(1.00006, 3);
    expect(findPoint(b, key)).toBeUndefined();
  });
});

describe("script action flow", () => {
  test("event paths handle forks, cycles and independent entries", () => {
    const nodes = [
      { id: 4, next: -1, branches: [5, 6, -1] },
      { id: 5, next: 4, branches: [] },
      { id: 6, next: -1, branches: [] },
      { id: 7, next: -1, branches: [] },
    ];
    expect([...trace(nodes, 4)].sort()).toEqual([4, 5, 6]);
    expect([...trace(nodes, 7)]).toEqual([7]);
    expect(() => trace(nodes, 8)).toThrow();
  });

  test("oriented box and sphere tests use three axes", () => {
    const box = { uid: "abc", pos: 0, kind: 1, center: [0, 0, 0], angles: [0, 90, 0], size: [10, 2, 1], radius: 4 };
    expect(inside(box, coordinateKey({ x: 0, y: 0, z: 4 }))).toBe(true);
    expect(inside(box, coordinateKey({ x: 4, y: 0, z: 0 }))).toBe(false);
    expect(inside({ ...box, kind: 2 }, coordinateKey({ x: 4, y: 1, z: 0 }))).toBe(false);
    expect(inside(box, null)).toBe(false);
  });

  test("reject malformed or incomplete script sections", () => {
    expect(decode(Buffer.alloc(0), [])).toBe("format");
    const b = Buffer.alloc(64);
    b.set([28, 2, 3, 1]);
    expect(decode(b, [])).toBe("count");
  });

  test("a clip list reports unmatched assets instead of guessing", () => {
    expect(() => clips(Buffer.alloc(64))).toThrow("unsupported serialized file");
  });
});

describe("range planning", () => {
  const file = (offset: number, length: number, chunkMd5 = "a") => ({ offset, length, chunkMd5 });

  test("merge nearby spans only inside the same chunk and budget", () => {
    expect(plan([file(3, 2), file(0, 2), file(5, 3), file(1, 2, "b")], 1, 6)).toEqual([
      file(0, 5),
      file(5, 3),
      file(1, 2, "b"),
    ]);
    expect(() => plan([file(-1, 2)])).toThrow();
    expect(() => plan([file(0, 0)])).toThrow();
  });

  test("a large range is fetched in pieces of at most the cap", () => {
    const pieces = split(file(10, 3 * 16 + 1), 16);
    expect(pieces.map((p) => p.length)).toEqual([16, 16, 16, 1]);
    expect(pieces.at(-1)?.offset).toBe(58);
    expect(totalBytes(pieces)).toBe(49);
    expect(split(file(0, 16), 16)).toHaveLength(1);
  });
});

describe("asset path maps", () => {
  function wide(s: string): Buffer {
    const body = Buffer.from(s, "utf16le");
    const out = Buffer.alloc(4 + body.length + 2);
    out.writeUInt32LE(body.length, 0);
    body.copy(out, 4);
    return out;
  }

  function maps(assets: Array<[path: string, hash: bigint, bundle: string]>, listed = assets.length): { paths: Buffer; manifest: Buffer } {
    const count = assets.length;
    const paths = Buffer.alloc(8 + 24 * count);
    paths.writeUInt32LE(8 + 24 * count, 0);
    paths.writeUInt32LE(count, 4);
    const names: Buffer[] = [];
    assets.forEach(([, hash], i) => {
      const pos = 8 + count * 8 + 16 * i;
      paths.writeBigUInt64LE(hash, pos);
      // Name offsets are relative to the name area the first word points at.
      paths.writeUInt32LE(names.reduce((n, b) => n + b.length, 0), pos + 8);
      names.push(wide(assets[i]![0]));
    });
    // A section is `[size][count][records]`. The asset section spends its first
    // eight bytes per asset on hashes and keeps 24-byte records after them.
    const section = (size: number, record: number, fill?: (i: number, at: number, b: Buffer) => void): Buffer => {
      const b = Buffer.alloc(8 + listed * size);
      b.writeUInt32LE(4 + listed * size, 0);
      b.writeUInt32LE(listed, 4);
      for (let i = 0; i < listed; i++) {
        fill?.(i, 8 + (size - record) * listed + record * i, b);
      }
      return b;
    };
    const directory: Buffer[] = [];
    const head = Buffer.alloc(156);
    head.writeUInt32LE(0xff11ff11, 0);
    const assetsSection = section(32, 24, (i, at, b) => {
      if (i < 0) return;
      b.writeBigUInt64LE(assets[i]![1], at);
      b.writeUInt32LE(i, at + 12);
    });
    const bundlesSection = section(56, 56);
    const listSection = section(48, 48, (i, at, b) => {
      if (i < 0) return;
      b.writeUInt32LE(i, at);
      b.writeUInt32LE(directory.reduce((n, x) => n + x.length, 0), at + 4);
      directory.push(wide(assets[i]![2]));
    });
    const size = Buffer.alloc(4);
    size.writeUInt32LE(directory.reduce((n, x) => n + x.length, 0), 0);
    return {
      paths: Buffer.concat([paths, ...names]),
      manifest: brotliCompressSync(Buffer.concat([head, assetsSection, bundlesSection, listSection, size, ...directory])),
    };
  }

  // Asset paths are rooted, as the client's path list stores them.
  const tree = "/Dialog/Json/dlg_demo_1.json";
  const playable = "/Timeline/dlgtl_demo_Actor.playable";

  test("asset paths resolve to their bundles", () => {
    const { paths, manifest } = maps([
      [tree, 0x11n, "main/0123456789abcdef01234567.ab"],
      [playable, 0x22n, "initial/89abcdef0123456789abcdef.ab"],
    ]);
    const all = locate(paths, manifest, DIALOG_ASSET);
    expect(all.wanted).toBe(2);
    expect([...all.found]).toEqual([
      [tree, "main/0123456789abcdef01234567.ab"],
      [playable, "initial/89abcdef0123456789abcdef.ab"],
    ]);
    expect(locate(paths, manifest, DIALOG_TREE).wanted).toBe(1);
  });

  test("an asset without a bundle and a strange bundle name both fail", () => {
    const listed = maps([[tree, 0x11n, "main/0123456789abcdef01234567.ab"]], 1);
    const extra = maps(
      [
        [tree, 0x11n, "main/0123456789abcdef01234567.ab"],
        [playable, 0x22n, "initial/89abcdef0123456789abcdef.ab"],
      ],
      1,
    );
    expect(locate(extra.paths, extra.manifest, DIALOG_ASSET)).toMatchObject({ wanted: 2, found: { size: 1 } });
    expect(() => locate(listed.paths, Buffer.alloc(10))).toThrow();
    const bad = maps([[tree, 0x11n, "../escape.ab"]]);
    expect(() => locate(bad.paths, bad.manifest, DIALOG_TREE)).toThrow("bad bundle name");
  });

  test("the dialogue tree is read from its TextAsset", () => {
    const json = Buffer.from(JSON.stringify({ type: 1, nodes: [{ $id: "a" }], connections: [] }));
    const name = "dlg_demo_1";
    // The asset name is length-prefixed; its JSON follows, aligned to four bytes.
    const offset = tree.length + 4;
    const pad = (-(offset + name.length)) & 3;
    const u32 = (n: number): Buffer => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n, 0);
      return b;
    };
    const contents = Buffer.concat([
      Buffer.from(tree.toLowerCase()),
      u32(name.length),
      Buffer.from(name),
      Buffer.alloc(pad),
      u32(json.length),
      json,
    ]);
    expect(dialogTree(contents, tree)).toEqual({ name, tree: { type: 1, nodes: [{ $id: "a" }], connections: [] } });
    expect(() => dialogTree(contents, "/Dialog/Json/dlg_other_1.json")).toThrow("asset path mismatch");
    // The bundle names the asset path but carries no matching length-prefixed name.
    expect(() => dialogTree(Buffer.from(tree.toLowerCase()), tree)).toThrow("missing TextAsset");
  });
});
