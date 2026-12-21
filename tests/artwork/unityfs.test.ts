import { describe, expect, test } from "bun:test";
import { brotliCompressSync } from "node:zlib";
import { ARTWORK_ASSET_PREFIXES, buildArtworkAssetIndex, loadArtworkAssetIndex } from "../../src/artwork/locator.js";
import { ARTWORK_BUNDLE_LIMITS, assembleStandardUnityFS, createArtworkBundleUnpacker, type DirectoryNode } from "../../src/artwork/unityfs.js";
import { createBlockStream, createPayloadReader, DEFAULT_BUNDLE_LIMITS, type BundleParams } from "../../src/reading/formats/bundle.js";
import { GROUPS } from "../../src/reading/groups.js";
import type { SelectedEntry } from "../../src/reading/contract.js";
import type { VfsDirectorySource } from "../../src/reading/source.js";
import type { VfsFileEntry } from "../../src/formats/vfsCatalog.js";

/** Synthetic deterministic parameters (not real game keys). */
function dummyParams(): BundleParams {
  const sbox = Buffer.alloc(256);
  for (let i = 0; i < 256; i++) sbox[i] = (i * 37 + 19) & 0xff;
  return {
    sbox,
    iv: Buffer.from("00112233445566778899aabbccddeeff", "hex"),
    xor: Buffer.from("0123456789abcdef", "hex"),
    key: Buffer.from("fedcba98765432100123456789abcdef", "hex"),
  };
}

const rol32 = (v: number, n: number): number => ((v << n) | (v >>> (32 - n))) >>> 0;

function encodeLength(val: number): [number, number] {
  const t = rol32((val ^ 0xf74324ee) >>> 0, 18);
  const b = t & 0xffff;
  return [(((t >>> 16) & 0xffff) ^ b ^ 0xa121) & 0xffff, b];
}

function encodeBlockCount(count: number): number {
  const y = rol32((count ^ 0x91ce0a4f) >>> 0, 18);
  return ((y ^ (y << 16)) ^ 0x23f77b8a) >>> 0;
}

function encodeBlockEntry(size: number, compressed: number, bflags: number, keyId?: number): Buffer {
  const [u0, u4] = encodeLength(size);
  const [u2, u8] = encodeLength(compressed);
  const s = (bflags ^ u4 ^ 0x523f) & 0xffff;
  const r = ((s << 2) | (s >>> 14)) & 0xffff;
  const u6 = ((r ^ (r << 8)) ^ 0x9cd6) & 0xffff;
  const hasExtra = (bflags & 0x80) !== 0;
  const out = Buffer.alloc(hasExtra ? 14 : 10);
  out.writeUInt16BE(u0, 0);
  out.writeUInt16BE(u2, 2);
  out.writeUInt16BE(u4, 4);
  out.writeUInt16BE(u6, 6);
  out.writeUInt16BE(u8, 8);
  if (hasExtra) {
    const [k0, k1] = encodeLength(keyId ?? 0);
    out.writeUInt16BE(k0, 10);
    out.writeUInt16BE(k1, 12);
  }
  return out;
}

function encodeDirectoryNodes(nodes: ReadonlyArray<DirectoryNode>): Buffer {
  const cnt = Buffer.alloc(4);
  cnt.writeUInt32BE(rol32((nodes.length ^ 0x9d96a7f1) >>> 0, 18), 0);
  const parts: Buffer[] = [cnt];
  for (const node of nodes) {
    const head = Buffer.alloc(16);
    const w0 =
      (rol32(node.flags >>> 0, 18) ^
        0x6bfd453f ^
        ((node.size << 4) >>> 0) ^
        ((node.size << 20) >>> 0)) >>>
      0;
    head.writeUInt32BE(w0, 0);
    head.writeUInt32BE((rol32(node.size >>> 0, 18) ^ 0xca08e58b) >>> 0, 4);
    head.writeUInt32BE((rol32(node.offset >>> 0, 18) ^ 0xca08e58b) >>> 0, 12);
    const utf8 = Buffer.from(node.path, "utf8");
    const obfPath = Buffer.alloc(utf8.length + 5);
    for (let k = 0; k < utf8.length; k++) obfPath[k] = utf8[k]! ^ (0x97 ^ (k & 0xff));
    parts.push(head, obfPath);
  }
  return Buffer.concat(parts);
}

function literalsLz4(data: Buffer, inverted = false): Buffer {
  const len = data.length;
  const token = len < 15 ? len << 4 : 0xf0;
  const rawToken = inverted
    ? ((token >> 4) & 3) | ((token & 3) << 2) | ((token >> 2) & 48) | ((token & 12) << 4)
    : token;
  const head: number[] = [rawToken];
  if (len >= 15) {
    let rest = len - 15;
    while (rest >= 255) {
      head.push(255);
      rest -= 255;
    }
    head.push(rest);
  }
  return Buffer.concat([Buffer.from(head), data]);
}

function xorChunk(stream: Buffer, plain: Buffer): Buffer {
  const data = Buffer.from(plain);
  if (data.length <= 256) {
    for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ stream[i]!;
  } else {
    const rows = Math.min(256, data.length >> 4);
    const width = Math.floor(256 / rows);
    for (let i = 0; i < rows; i++) {
      for (let j = 0; j < width; j++) {
        data[i * 16 + j] = data[i * 16 + j]! ^ stream[i * width + j]!;
      }
    }
  }
  return data;
}

interface SyntheticBlockSpec {
  data: Buffer;
  bflags: number;
  keyId?: number;
}

function buildObfuscatedBundle(options: {
  params: BundleParams;
  blocks: SyntheticBlockSpec[];
  nodes?: DirectoryNode[];
  flags?: number;
  ver?: number;
  compressInfo?: boolean;
}): Buffer {
  const stream = createBlockStream(options.params);
  const ver = options.ver ?? 6;
  const flags = options.flags ?? 0;
  const blockEntries: Buffer[] = [];
  const blockPayloads: Buffer[] = [];
  for (const blk of options.blocks) {
    if (blk.bflags === 5) {
      const packed = xorChunk(stream, literalsLz4(blk.data, true));
      blockEntries.push(encodeBlockEntry(blk.data.length, packed.length, 5));
      blockPayloads.push(packed);
    } else {
      blockEntries.push(encodeBlockEntry(blk.data.length, blk.data.length, blk.bflags, blk.keyId));
      blockPayloads.push(blk.data);
    }
  }

  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32BE(encodeBlockCount(options.blocks.length), 0);
  const infoParts = [countBuf, ...blockEntries];
  if (options.nodes !== undefined) infoParts.push(encodeDirectoryNodes(options.nodes));
  const clearInfo = Buffer.concat(infoParts);
  const packedInfo = options.compressInfo
    ? xorChunk(stream, literalsLz4(clearInfo, false))
    : clearInfo;

  const hdr = Buffer.alloc(ver >= 7 ? 48 : 40);
  const w10 = 0x13572468;
  hdr.writeUInt32BE(w10, 10);
  hdr.writeUInt32BE((w10 ^ ver) >>> 0, 14);
  hdr.writeUInt32BE((w10 ^ flags ^ 0xa7f49310) >>> 0, 22);
  const [pA, pB] = encodeLength(packedInfo.length);
  hdr.writeUInt16BE(pA, 38);
  hdr.writeUInt16BE(pB, 8);
  const [cA, cB] = encodeLength(clearInfo.length);
  hdr.writeUInt16BE(cA, 26);
  hdr.writeUInt16BE(cB, 32);

  const payload = Buffer.concat(blockPayloads);
  if (flags & 128) return Buffer.concat([hdr, payload, packedInfo]);
  const padLen = flags & 512 ? ((packedInfo.length + 15) & ~15) - packedInfo.length : 0;
  return Buffer.concat([hdr, packedInfo, Buffer.alloc(padLen), payload]);
}

function readCString(buf: Buffer, offset: number): { value: string; next: number } {
  const nul = buf.indexOf(0, offset);
  if (nul === -1) throw new Error("unterminated cstring");
  return { value: buf.toString("utf8", offset, nul), next: nul + 1 };
}

describe("artwork UnityFS bundle unpacker", () => {
  const params = dummyParams();

  test("unpacks uncompressed block and DirectoryInfo into byte-verified standard UnityFS v6", () => {
    const payload = Buffer.from("CAB-ASSET-PAYLOAD-0123456789abcdef", "ascii");
    const nodes: DirectoryNode[] = [
      { offset: 0, size: 17, flags: 4, path: "CAB-test01" },
      { offset: 17, size: payload.length - 17, flags: 0, path: "CAB-test01.resS" },
    ];
    const raw = buildObfuscatedBundle({ params, blocks: [{ data: payload, bflags: 0 }], nodes });
    const result = createArtworkBundleUnpacker(params)(raw);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("expected ok");

    expect(result.blockCount).toBe(1);
    expect(result.payloadBytes).toBe(payload.length);
    expect(result.nodes).toEqual(nodes);
    expect(result.unityfs.equals(assembleStandardUnityFS(payload, nodes))).toBe(true);

    const fs = result.unityfs;
    const sig = readCString(fs, 0);
    expect(sig.value).toBe("UnityFS");
    expect(fs.readUInt32BE(sig.next)).toBe(6);
    const player = readCString(fs, sig.next + 4);
    expect(player.value).toBe("5.x.x");
    const engine = readCString(fs, player.next);
    expect(engine.value).toBe("2021.3.45f1");

    let p = engine.next;
    expect(Number(fs.readBigInt64BE(p))).toBe(fs.length);
    const compInfoSize = fs.readUInt32BE(p + 8);
    expect(compInfoSize).toBe(fs.readUInt32BE(p + 12));
    expect(fs.readUInt32BE(p + 16)).toBe(0x40);
    p += 20;

    const infoEnd = p + compInfoSize;
    expect(fs.subarray(p, p + 16).equals(Buffer.alloc(16))).toBe(true);
    p += 16;
    expect(fs.readInt32BE(p)).toBe(1);
    expect(fs.readUInt32BE(p + 4)).toBe(payload.length);
    expect(fs.readUInt32BE(p + 8)).toBe(payload.length);
    expect(fs.readUInt16BE(p + 12)).toBe(0);
    p += 14;

    expect(fs.readInt32BE(p)).toBe(2);
    p += 4;
    for (const expected of nodes) {
      expect(Number(fs.readBigInt64BE(p))).toBe(expected.offset);
      expect(Number(fs.readBigInt64BE(p + 8))).toBe(expected.size);
      expect(fs.readUInt32BE(p + 16)).toBe(expected.flags);
      const parsedPath = readCString(fs, p + 20);
      expect(parsedPath.value).toBe(expected.path);
      p = parsedPath.next;
    }
    expect(p).toBe(infoEnd);
    expect(fs.subarray(p).equals(payload)).toBe(true);
  });

  test("unpacks compressed header and inverted-LZ4 blocks with trailing info flag", () => {
    const partA = Buffer.from("first-compressed-chunk-");
    const partB = Buffer.from("second-compressed-chunk");
    const full = Buffer.concat([partA, partB]);
    const nodes: DirectoryNode[] = [{ offset: 0, size: full.length, flags: 4, path: "CAB-lz4" }];
    const raw = buildObfuscatedBundle({
      params,
      blocks: [{ data: partA, bflags: 5 }, { data: partB, bflags: 5 }],
      nodes,
      flags: 128,
      ver: 7,
      compressInfo: true,
    });

    const result = createArtworkBundleUnpacker(params)(raw);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.blockCount).toBe(2);
    expect(result.payloadBytes).toBe(full.length);
    expect(result.nodes).toEqual(nodes);
    expect(result.unityfs.subarray(result.unityfs.length - full.length).equals(full)).toBe(true);
  });

  test("classifies bflags=0x85 with 4-byte extra keyId as locked_encrypted without throwing", () => {
    const raw = buildObfuscatedBundle({
      params,
      blocks: [
        { data: Buffer.from("ok-block"), bflags: 0 },
        { data: Buffer.from("locked-block"), bflags: 0x85, keyId: 0x12345678 },
      ],
      nodes: [{ offset: 0, size: 20, flags: 4, path: "CAB-locked" }],
    });
    expect(createArtworkBundleUnpacker(params)(raw)).toEqual({
      status: "locked_encrypted",
      bflags: 0x85,
      keyId: 0x12345678,
      blockIndex: 1,
    });
  });

  test("enforces maxBundleBytes, maxUncompressedBytes, and node payload bounds", () => {
    expect(ARTWORK_BUNDLE_LIMITS).toEqual({
      maxBlocks: 2048,
      maxPlainBlock: 2 * 1024 * 1024,
      maxBundleBytes: 64 * 1024 * 1024,
      maxUncompressedBytes: 128 * 1024 * 1024,
    });

    const payload = Buffer.alloc(64, 0x41);
    const raw = buildObfuscatedBundle({
      params,
      blocks: [{ data: payload, bflags: 0 }],
      nodes: [{ offset: 0, size: 64, flags: 4, path: "CAB-ok" }],
    });

    expect(() => createArtworkBundleUnpacker(params, { maxBundleBytes: raw.length - 1 })(raw)).toThrow(
      "maxBundleBytes",
    );
    expect(() => createArtworkBundleUnpacker(params, { maxUncompressedBytes: 32 })(raw)).toThrow(
      "maxUncompressedBytes",
    );

    const badNodeRaw = buildObfuscatedBundle({
      params,
      blocks: [{ data: payload, bflags: 0 }],
      nodes: [{ offset: 32, size: 40, flags: 4, path: "CAB-oob" }],
    });
    expect(() => createArtworkBundleUnpacker(params)(badNodeRaw)).toThrow("out of payload bounds");
  });

  test("reading bundle.ts default MAX_BLOCKS=128 still rejects 129 blocks", () => {
    expect(DEFAULT_BUNDLE_LIMITS).toEqual({ maxBlocks: 128, maxPlainBlock: 2 ** 20 });
    const makeBlocks = (n: number): SyntheticBlockSpec[] =>
      Array.from({ length: n }, () => ({ data: Buffer.from("x"), bflags: 0 }));

    const ok128 = buildObfuscatedBundle({ params, blocks: makeBlocks(128) });
    const bad129 = buildObfuscatedBundle({ params, blocks: makeBlocks(129) });

    const defaultReader = createPayloadReader(params);
    expect(defaultReader(ok128).length).toBe(128);
    expect(() => defaultReader(bad129)).toThrow("invalid block count 129");
    expect(createPayloadReader(params, { maxBlocks: 200 })(bad129).length).toBe(129);
  });
});

describe("artwork asset locator", () => {
  function encodeWide(s: string): Buffer {
    const body = Buffer.from(s, "utf16le");
    const out = Buffer.alloc(4 + body.length + 2);
    out.writeUInt32LE(body.length, 0);
    body.copy(out, 4);
    return out;
  }

  function makeMaps(assets: Array<[path: string, hash: bigint, bundle: string]>): { paths: Buffer; manifest: Buffer } {
    const count = assets.length;
    const paths = Buffer.alloc(8 + 24 * count);
    paths.writeUInt32LE(8 + 24 * count, 0);
    paths.writeUInt32LE(count, 4);
    const names: Buffer[] = [];
    assets.forEach(([assetPath, hash], i) => {
      const pos = 8 + count * 8 + 16 * i;
      paths.writeBigUInt64LE(hash, pos);
      paths.writeUInt32LE(names.reduce((acc, b) => acc + b.length, 0), pos + 8);
      names.push(encodeWide(assetPath));
    });
    const section = (size: number, record: number, fill?: (i: number, at: number, b: Buffer) => void): Buffer => {
      const b = Buffer.alloc(8 + count * size);
      b.writeUInt32LE(4 + count * size, 0);
      b.writeUInt32LE(count, 4);
      for (let i = 0; i < count; i++) fill?.(i, 8 + (size - record) * count + record * i, b);
      return b;
    };
    const directory: Buffer[] = [];
    const head = Buffer.alloc(156);
    head.writeUInt32LE(0xff11ff11, 0);
    const assetsSection = section(32, 24, (i, at, b) => {
      b.writeBigUInt64LE(assets[i]![1], at);
      b.writeUInt32LE(i, at + 12);
    });
    const bundlesSection = section(56, 56);
    const listSection = section(48, 48, (i, at, b) => {
      b.writeUInt32LE(i, at);
      b.writeUInt32LE(directory.reduce((acc, x) => acc + x.length, 0), at + 4);
      directory.push(encodeWide(assets[i]![2]));
    });
    const dirSize = Buffer.alloc(4);
    dirSize.writeUInt32LE(directory.reduce((acc, x) => acc + x.length, 0), 0);
    return {
      paths: Buffer.concat([paths, ...names]),
      manifest: brotliCompressSync(Buffer.concat([head, assetsSection, bundlesSection, listSection, dirSize, ...directory])),
    };
  }

  test("resolves exact, case-insensitive, and deterministically sorted prefix listings", () => {
    const pZ = `${ARTWORK_ASSET_PREFIXES.portrait}chr_0025_ardelia.png`;
    const pA = `${ARTWORK_ASSET_PREFIXES.portrait}chr_0004_pelica.png`;
    const poster = `${ARTWORK_ASSET_PREFIXES.poster}pic_5_chr_0004_pelica.png`;
    const sns = `${ARTWORK_ASSET_PREFIXES.sns}sns_image_c13m1_2.png`;
    const reading = `${ARTWORK_ASSET_PREFIXES.reading}reading_c16m2_notebook.png`;
    const ignored = "Assets/Beyond/DynamicAssets/Gameplay/Dialog/Json/dlg_demo_1.json";

    const { paths, manifest } = makeMaps([
      [pZ, 0x101n, "main/0123456789abcdef01234567.ab"],
      [ignored, 0x102n, "main/aaaaaaaaaaaaaaaaaaaaaaaa.ab"],
      [poster, 0x103n, "initial/89abcdef0123456789abcdef.ab"],
      [pA, 0x104n, "main/111111111111111111111111.ab"],
      [sns, 0x105n, "main/222222222222222222222222.ab"],
      [reading, 0x106n, "initial/333333333333333333333333.ab"],
    ]);

    const index = buildArtworkAssetIndex(paths, manifest);
    expect(index.byPath.size).toBe(5);
    expect(index.byLowerPath.size).toBe(5);
    expect(index.resolve(ignored)).toBeNull();
    expect(index.resolve(pA)).toEqual({ assetPath: pA, bundleFile: "main/111111111111111111111111.ab" });
    expect(index.resolve(pZ.toUpperCase())).toEqual({
      assetPath: pZ,
      bundleFile: "main/0123456789abcdef01234567.ab",
    });
    expect(index.listByPrefix(ARTWORK_ASSET_PREFIXES.portrait.toLowerCase())).toEqual([
      { assetPath: pA, bundleFile: "main/111111111111111111111111.ab" },
      { assetPath: pZ, bundleFile: "main/0123456789abcdef01234567.ab" },
    ]);
    expect(index.listByPrefix(ARTWORK_ASSET_PREFIXES.poster)).toHaveLength(1);
    expect(index.listByPrefix(ARTWORK_ASSET_PREFIXES.sns)).toHaveLength(1);
    expect(index.listByPrefix(ARTWORK_ASSET_PREFIXES.reading)).toHaveLength(1);
  });

  test("loadArtworkAssetIndex reads both metadata files through VfsDirectorySource", () => {
    const pA = `${ARTWORK_ASSET_PREFIXES.portrait}chr_0004_pelica.png`;
    const { paths, manifest } = makeMaps([[pA, 0x201n, "main/111111111111111111111111.ab"]]);
    const mkEntry = (name: string, length: number, md5Char: string): VfsFileEntry => ({
      name, chunkMd5: md5Char.repeat(32), dataMd5: md5Char.repeat(32), offset: 0, length, blockType: 0, ivSeed: null,
    });
    const files = new Map<string, { entry: VfsFileEntry; data: Buffer }>([
      [`${GROUPS.pathHash}/Data/StringPathHash.bin`, { entry: mkEntry("Data/StringPathHash.bin", paths.length, "1"), data: paths }],
      [`${GROUPS.bundleManifest}/Data/manifest.hgmmap`, { entry: mkEntry("Data/manifest.hgmmap", manifest.length, "2"), data: manifest }],
    ]);

    const recorded: SelectedEntry[] = [];
    const stubSource = {
      entryBySuffix(group: string, suffix: string): VfsFileEntry | undefined {
        for (const [k, v] of files) {
          if (k.startsWith(`${group}/`) && v.entry.name.endsWith(suffix)) return v.entry;
        }
        return undefined;
      },
      read(group: string, name: string): Buffer {
        const hit = files.get(`${group}/${name}`);
        if (!hit) throw new Error(`missing ${group}/${name}`);
        recorded.push({ group, name, md5: hit.entry.dataMd5, length: hit.entry.length });
        return hit.data;
      },
      selection: (): SelectedEntry[] => [...recorded],
    } as unknown as VfsDirectorySource;

    const index = loadArtworkAssetIndex(stubSource);
    expect(index.resolve(pA)).toEqual({ assetPath: pA, bundleFile: "main/111111111111111111111111.ab" });
    expect(stubSource.selection().map((s) => `${s.group}/${s.name}`)).toEqual([
      `${GROUPS.pathHash}/Data/StringPathHash.bin`,
      `${GROUPS.bundleManifest}/Data/manifest.hgmmap`,
    ]);
  });
});
