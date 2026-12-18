/**
 * Asset path to bundle mapping, and the dialogue tree inside a bundle.
 *
 * `StringPathHash.bin` lists every asset path with its 64-bit hash;
 * `manifest.hgmmap` maps each hash to a bundle. Both are read with the layout
 * measured on the installed CN client, and record sizes are checked so a
 * changed layout fails loudly instead of mislocating assets.
 */
import { brotliDecompressSync } from "node:zlib";

/** Dialogue trees and playable tracks: everything the text snapshot reads from bundles. */
export const DIALOG_ASSET =
  /\/Dialog\/Json\/(?:.*\/)?dlg_[^/]+\.json$|\/dlgtl_[^/]+_Actor\.playable$/i;
export const DIALOG_TREE = /\/Dialog\/Json\/(?:.*\/)?dlg_[^/]+\.json$/i;
export const PLAYABLE_TRACK = /\/dlgtl_[^/]+_Actor\.playable$/i;

export interface Location {
  /** Paths matching the pattern. */
  wanted: number;
  /** Matching path → bundle file such as `main/<hash>.ab`. */
  found: Map<string, string>;
}

function wide(b: Buffer, p: number): string {
  const n = b.readUInt32LE(p);
  if (n % 2 || n > 8192 || b.readUInt16LE(p + 4 + n) !== 0) {
    throw new Error("invalid path record");
  }
  return b.toString("utf16le", p + 4, p + 4 + n);
}

/** Map asset paths matching `match` to the bundles that hold them. */
export function locate(paths: Buffer, manifest: Buffer, match: RegExp = DIALOG_TREE): Location {
  const table = brotliDecompressSync(manifest);
  const names = paths.readUInt32LE(0);
  const count = paths.readUInt32LE(4);
  if (names !== 8 + count * 24 || table.readUInt32LE() !== 0xff11ff11) {
    throw new Error("unknown format");
  }
  let at = 156;
  function section(size: number): { start: number; n: number } {
    const bytes = table.readUInt32LE(at);
    const n = table.readUInt32LE(at + 4);
    if (bytes !== 4 + n * size || at + 4 + bytes > table.length) {
      throw new Error("unexpected map shape");
    }
    const start = at + 8;
    at += 4 + bytes;
    return { start, n };
  }
  const assets = section(32);
  const bundles = section(56);
  const list = section(48);
  const base = at + 4;
  if (list.n !== bundles.n || base + table.readUInt32LE(at) > table.length) {
    throw new Error("invalid directory");
  }
  const wanted = new Map<bigint, string>();
  for (let i = 0; i < count; i++) {
    const pos = 8 + count * 8 + 16 * i;
    const path = wide(paths, names + paths.readUInt32LE(pos + 8));
    if (match.test(path)) wanted.set(paths.readBigUInt64LE(pos), path);
  }
  const found = new Map<string, string>();
  for (let i = 0; i < assets.n; i++) {
    const pos = assets.start + 8 * assets.n + 24 * i;
    const path = wanted.get(table.readBigUInt64LE(pos));
    if (!path) continue;
    const index = table.readUInt32LE(pos + 12);
    const row = list.start + 48 * index;
    if (index >= list.n || table.readUInt32LE(row) !== index) {
      throw new Error("bad bundle index");
    }
    const file = wide(table, base + table.readUInt32LE(row + 4));
    if (!/^(main|initial)\/[a-f0-9]{24}\.ab$/i.test(file)) {
      throw new Error("bad bundle name");
    }
    found.set(path, file);
  }
  return { wanted: wanted.size, found };
}

export interface DialogTree {
  /** Dialogue ID, the part of the file name after `dlg_`. */
  name: string;
  tree: DialogTreeJson;
}

export interface DialogTreeJson {
  type?: unknown;
  nodes: unknown;
  connections: unknown;
}

/** Bundle size above which a payload is no longer the single dialogue asset we expect. */
export const MAX_BUNDLE = 2 * 1024 * 1024;

/** Find the TextAsset called `name` inside an unpacked bundle and parse its tree. */
export function dialogTree(contents: Buffer, path: string): DialogTree {
  if (!contents.includes(path.toLowerCase())) throw new Error("asset path mismatch");
  const name = path.split("/").at(-1)!.slice(0, -5);
  let i = 0;
  while ((i = contents.indexOf(name, i)) !== -1) {
    const offset = i++;
    if (offset < 4 || contents.readUInt32LE(offset - 4) !== Buffer.byteLength(name)) {
      continue;
    }
    const p = (offset + Buffer.byteLength(name) + 3) & ~3;
    const size = contents.readUInt32LE(p);
    if (p + 4 + size > contents.length) continue;
    const tree = parseTree(
      contents.toString("utf8", p + 4, p + 4 + size).replace(/^\uFEFF/, ""),
    );
    return { name, tree };
  }
  throw new Error("missing TextAsset");
}

// Unity can emit non-finite animation curve tangents. Restrict the repair
// to those numeric fields and keep quoted material intact.
function parseTree(s: string): DialogTreeJson {
  try {
    return JSON.parse(s) as DialogTreeJson;
  } catch (err) {
    const fixed = s.replace(
      /"(?:inTangent|outTangent)"\s*:\s*-?Infinity(?=\s*[,}])|"(?:[^"\\]|\\.)*"/g,
      (token) => token.replace(/-?Infinity$/, "null"),
    );
    if (fixed === s) throw err;
    return JSON.parse(fixed) as DialogTreeJson;
  }
}
