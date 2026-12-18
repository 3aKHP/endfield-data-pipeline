/**
 * Scene references and tracking coordinates inside a level or script file.
 *
 * These are recurring byte patterns, not a full parser for the level format.
 * Every hit keeps its offset, pool index and the pattern that recognized it,
 * so a reader can show why a scene was associated with a level.
 */

export interface Point {
  x: number;
  y: number;
  z: number;
}

export type ReferencePattern = "constant" | "caption" | "interaction" | "level-object";

export interface Reference {
  id: string;
  pos: number;
  poolIndex: number;
  pattern: ReferencePattern;
}

/** What `references()` skipped instead of recognizing. */
export interface ReferenceSkips {
  /** Reference positions whose level-object version word is none of the known ones. */
  unknownLevelObjectVersion: number;
}

const SCENE_ID = /^(dlg|radio|sns|envTalk|cutscene|remotecomm|black|rp_text)_[\w.-]+$/;

/** Encode a tracking position as the three little-endian floats it is stored as. */
export function coordinateKey(p: Point | null | undefined): Buffer | null {
  if (!p || ![p.x, p.y, p.z].every(Number.isFinite) || (!p.x && !p.y && !p.z)) {
    return null;
  }
  const bytes = Buffer.alloc(12);
  [p.x, p.y, p.z].forEach((n, i) => bytes.writeFloatLE(n, i * 4));
  return bytes;
}

export function references(
  b: Buffer,
  pool: string[],
  skipped?: ReferenceSkips,
): Reference[] {
  const hits: Reference[] = [];
  for (let i = 1; i + 16 <= b.length; i++) {
    const v = pool[b.readUInt32LE(i)];
    if (!v || !SCENE_ID.test(v)) continue;
    const a = b.readInt32LE(i + 4);
    const d = b.readInt32LE(i + 8);
    const f = b.readInt32LE(i + 12);
    let pattern: ReferencePattern | undefined;
    if (b[i - 1] === 4 && a === -1 && d === 0 && f === -2) {
      pattern = "constant";
    } else if (
      v.startsWith("black_") &&
      i >= 6 &&
      b[i - 1] === 1 &&
      b[i - 6] === 4 &&
      b.readUInt32LE(i - 5) === 1 &&
      a === -1 &&
      d === 0 &&
      f === -2
    ) {
      pattern = "caption";
    } else if (
      (v.startsWith("dlg_") || v.startsWith("rp_text_")) &&
      i >= 8 &&
      b.readUInt32LE(i - 8) === 0 &&
      b.readUInt32LE(i - 4) === 0
    ) {
      if (a === -1 && d === -1 && (f === -16777216 || f === -16777215)) {
        pattern = "interaction";
      } else if (a === 114 && d === 6) {
        // Upstream migrates the level-object encoding by bumping this version
        // word while the marker, the fields and the pool id stay put, so the
        // words seen so far are all accepted and any other one is counted
        // instead of being dropped silently.
        if (f === 0x04636702 || f === 0x0463dd02) {
          pattern = "level-object";
        } else if (skipped) {
          skipped.unknownLevelObjectVersion++;
        }
      }
    }
    if (pattern) hits.push({ id: v, pos: i, poolIndex: b.readUInt32LE(i), pattern });
  }
  return hits;
}

export interface PointMatch {
  pos: number;
  /** Largest per-axis discrepancy of an approximate match; `0` when exact. */
  error: number;
}

/**
 * Locate a tracking position inside a file. Quest coordinates are sometimes
 * rounded to four decimals, so approximate matches stay distinguishable.
 */
export function findPoint(b: Buffer, bytes: Buffer): PointMatch | undefined {
  const exact = b.indexOf(bytes);
  if (exact >= 0) return { pos: exact, error: 0 };
  const x = bytes.readFloatLE();
  const y = bytes.readFloatLE(4);
  const z = bytes.readFloatLE(8);
  const TOLERANCE = 0.00005;
  let best: PointMatch | undefined;
  for (let pos = 0; pos + 12 <= b.length; pos++) {
    const dx = Math.abs(b.readFloatLE(pos) - x);
    if (!(dx <= TOLERANCE)) continue;
    const error = Math.max(
      dx,
      Math.abs(b.readFloatLE(pos + 4) - y),
      Math.abs(b.readFloatLE(pos + 8) - z),
    );
    if (error <= TOLERANCE && (!best || error < best.error)) {
      best = { pos, error };
    }
  }
  return best;
}
