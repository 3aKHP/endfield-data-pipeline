/**
 * Timed dialogue clips inside a `dlgtl_*_Actor.playable` asset.
 *
 * These are recurring byte patterns of the serialized Unity file, not a full
 * parser for the playable format. Anything that does not match exactly is
 * counted as unmatched so the reader can report the gap.
 */

export interface Clip {
  /** Seconds from the start of the track. */
  start: number;
  end: number;
  /** `DialogTextTable` key of the spoken line. */
  key: string;
  /** `DialogOptionTable` keys offered with the line. */
  options: string[];
  offset: number;
}

export interface TimedOption {
  uid: string;
  start: number;
  duration: number;
  values: string[];
}

export interface ClipsResult {
  timed: TimedOption[];
  clips: Clip[];
  unmatched: number;
  optionCount: number;
  unlinked: string[];
}

const MAX_SECONDS = 86400;
const MAX_KEY_LENGTH = 256;
const KEY = /^[\w.-]+$/;

function tagged(b: Buffer, match: RegExpMatchArray, base: number): boolean {
  // The string must be preceded by its own length, as Unity serializes it.
  const index = match.index!;
  return !(index < base + 32 || b.readUInt32LE(index - 4) !== match[0].length);
}

/** Extract timed lines and options from the payload of one playable asset. */
export function clips(b: Buffer): ClipsResult {
  if (b.readUInt32BE(8) !== 22) throw new Error("unsupported serialized file");
  const base = b.readUInt32BE(36);
  if (base < 48 || base >= b.length) throw new Error("bad object section");
  const meta = b.subarray(0, base);
  const text = b.toString("latin1");
  const timed: TimedOption[] = [];
  const options = new Map<string, string[]>();
  const out: Clip[] = [];
  let unmatched = 0;
  let optionCount = 0;
  const linked = new Set<string>();
  for (const m of text.matchAll(/DialogOptionPlayableAsset(?:\(Clone\))*/g)) {
    if (!tagged(b, m, base)) continue;
    const offset = m.index - 32;
    const needle = Buffer.alloc(8);
    needle.writeUInt32LE(offset - base);
    const index = meta.indexOf(needle);
    if (index < 8 || index + 12 > meta.length || meta.indexOf(needle, index + 1) >= 0) {
      unmatched++;
      continue;
    }
    const size = b.readUInt32LE(index + 8);
    const uid = b.subarray(index - 8, index).toString("hex");
    const p = (m.index + m[0].length + 3) & ~3;
    const values = [...text.slice(p, offset + size).matchAll(/option_[\w.-]+/g)]
      .filter((r) => b.readUInt32LE(p + r.index - 4) === r[0].length)
      .map((r) => r[0]);
    if (values.length !== b.readUInt32LE(p)) {
      unmatched++;
      continue;
    }
    const key = b.subarray(index - 8, index);
    let j = base;
    while ((j = b.indexOf(key, j)) >= 0) {
      if (j + 24 <= b.length && b.readDoubleLE(j + 16) === 1 && b.readUInt32LE(j - 4) === 0) {
        const t = b.readDoubleLE(j - 20);
        const duration = b.readDoubleLE(j + 8);
        if (t >= 0 && t < MAX_SECONDS && duration > 0 && duration < MAX_SECONDS) {
          timed.push({ uid, start: t, duration, values });
        }
      }
      j += 8;
    }
    options.set(uid, values);
    optionCount += values.length;
  }
  for (const m of text.matchAll(/DialogTrunkPlayableAsset(?:\(Clone\))*/g)) {
    if (!tagged(b, m, base)) continue;
    const p = (m.index + m[0].length + 3) & ~3;
    const start = b.readFloatLE(p);
    const end = b.readFloatLE(p + 4);
    const len = b.readUInt32LE(p + 12);
    const key = text.slice(p + 16, p + 16 + len);
    if (!(start >= 0 && end >= start && end < MAX_SECONDS && len <= MAX_KEY_LENGTH && KEY.test(key))) {
      unmatched++;
      continue;
    }
    const after = (p + 16 + len + 3) & ~3;
    const uid = b.subarray(after + 28, after + 36).toString("hex");
    const choices = options.get(uid) ?? [];
    if (choices.length) linked.add(uid);
    out.push({ start, end, key, options: choices, offset: m.index });
  }
  return {
    timed,
    clips: out.sort((x, y) => x.start - y.start || x.offset - y.offset),
    unmatched,
    optionCount,
    unlinked: [...options].filter(([k]) => !linked.has(k)).flatMap(([, v]) => v),
  };
}
