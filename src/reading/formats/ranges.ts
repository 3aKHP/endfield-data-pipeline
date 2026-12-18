/**
 * Merge the slices a build needs into as few HTTP Range requests as possible.
 * Pure planning: no I/O.
 */

export interface Slice {
  chunkMd5: string;
  offset: number;
  length: number;
}

/** Gaps up to this size inside one chunk are fetched rather than split. */
export const DEFAULT_GAP = 65536;
/** No merged request grows beyond this, so a failure costs little to retry. */
export const DEFAULT_CAP = 8 * 1024 * 1024;

/**
 * Sort by chunk and offset, then merge neighbours that sit in the same chunk,
 * at most `gap` bytes apart and within `cap` bytes in total.
 */
export function plan(
  files: readonly Slice[],
  gap = DEFAULT_GAP,
  cap = DEFAULT_CAP,
): Slice[] {
  const ranges: Slice[] = [];
  for (const row of [...files].sort(
    (a, b) => a.chunkMd5.localeCompare(b.chunkMd5) || a.offset - b.offset,
  )) {
    if (
      !Number.isSafeInteger(row.offset) ||
      row.offset < 0 ||
      !Number.isSafeInteger(row.length) ||
      row.length <= 0 ||
      !Number.isSafeInteger(row.offset + row.length)
    ) {
      throw new Error("invalid slice");
    }
    const prev = ranges.at(-1);
    if (
      prev?.chunkMd5 === row.chunkMd5 &&
      row.offset - prev.offset - prev.length <= gap &&
      row.offset + row.length - prev.offset <= cap
    ) {
      prev.length = Math.max(prev.length, row.offset + row.length - prev.offset);
      continue;
    }
    ranges.push({ chunkMd5: row.chunkMd5, offset: row.offset, length: row.length });
  }
  return ranges;
}

/** Split a range into consecutive requests of at most `cap` bytes. */
export function split(range: Slice, cap = DEFAULT_CAP): Slice[] {
  if (!Number.isSafeInteger(cap) || cap < 1) throw new Error("invalid request cap");
  const out: Slice[] = [];
  for (let pos = range.offset; pos < range.offset + range.length; pos += cap) {
    out.push({
      chunkMd5: range.chunkMd5,
      offset: pos,
      length: Math.min(cap, range.offset + range.length - pos),
    });
  }
  return out;
}

export function totalBytes(ranges: readonly Slice[]): number {
  return ranges.reduce((sum, r) => sum + r.length, 0);
}
