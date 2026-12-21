/** Paired `<image ...>...</image>` parser for `RichContentTable` / i18n text. */

/**
 * Paired `<image ...>inner</image>` matcher.
 * Strictly ignores inline emoji markers such as `<image=emoji_01>`.
 */
const PAIRED_IMAGE_TAG_RE = /<image(\s+[^>]*)?>([^<>]+)<\/image>/g;
const FRAME_COUNT_RE = /\bframeCount\s*=\s*"([^"]*)"/i;
const FRAME_RATE_RE = /\bframeRate\s*=\s*"([^"]*)"/i;

export const MAX_SEQUENCE_FRAME_COUNT = 256;
export const MAX_SEQUENCE_FRAME_RATE = 240;

export interface ParsedImageTag {
  rawInner: string;
  frameCount: number | null;
  frameRate: number | null;
}

/** Return an error detail string if a tag's frameCount/frameRate attributes are invalid. */
export function validateImageTagAttrs(tag: ParsedImageTag): string | null {
  if (
    tag.frameCount !== null &&
    (!Number.isSafeInteger(tag.frameCount) ||
      tag.frameCount < 1 ||
      tag.frameCount > MAX_SEQUENCE_FRAME_COUNT)
  ) {
    return `reading tag ${tag.rawInner} has invalid frameCount ${String(tag.frameCount)}`;
  }
  if (
    tag.frameRate !== null &&
    (!Number.isSafeInteger(tag.frameRate) ||
      tag.frameRate < 1 ||
      tag.frameRate > MAX_SEQUENCE_FRAME_RATE)
  ) {
    return `reading tag ${tag.rawInner} has invalid frameRate ${String(tag.frameRate)}`;
  }
  return null;
}

function parseAttrUint(raw: string): number {
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

/** Extract all paired `<image ...>...</image>` tags from text (ignoring `<image=...>`). */
export function extractPairedImageTags(text: string): ParsedImageTag[] {
  const out: ParsedImageTag[] = [];
  PAIRED_IMAGE_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PAIRED_IMAGE_TAG_RE.exec(text)) !== null) {
    const attrs = m[1] ?? "";
    const inner = m[2]!.trim();
    if (!inner) continue;
    const fcMatch = FRAME_COUNT_RE.exec(attrs);
    const frMatch = FRAME_RATE_RE.exec(attrs);
    out.push({
      rawInner: inner,
      frameCount: fcMatch ? parseAttrUint(fcMatch[1]!) : null,
      frameRate: frMatch ? parseAttrUint(frMatch[1]!) : null,
    });
  }
  return out;
}

const CHAR_ID_TOKEN_RE = /^chr_\d+_[a-z0-9_]+$/i;
const PIC_PREFIX_EX_RE = /^(pic_\d+_ex\d+)_([a-z0-9_]+)$/i;
const PIC_PREFIX_RE = /^(pic_\d+)_([a-z0-9_]+?)(?:_(ex\d+))?$/i;
const PIC_SUFFIX_RE = /^([a-z0-9_]+)_(pic_\d+(?:_ex\d+)?)$/i;

export function fileStem(assetPath: string): string {
  const base = assetPath.split("/").at(-1) ?? assetPath;
  return base.replace(/\.[^.]+$/, "");
}

export function normalizeIdStem(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "_");
}

function buildKnownCharLookup(knownCharIds: ReadonlySet<string>): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const cid of knownCharIds) {
    const key = cid.toLowerCase();
    if (map.has(key) && map.get(key) !== cid) {
      map.set(key, null);
    } else {
      map.set(key, cid);
    }
  }
  return map;
}

function resolveCanonicalCharId(
  candidate: string,
  knownByLower: ReadonlyMap<string, string | null>,
): string | null {
  const lower = candidate.toLowerCase();
  if (knownByLower.has(lower)) {
    return knownByLower.get(lower) ?? null;
  }
  return CHAR_ID_TOKEN_RE.test(lower) ? lower : null;
}

/**
 * Parse a poster filename into `{ charId, stem }` using strict filename-boundary
 * rules (`pic_N_<charId>`, `pic_N_exM_<charId>`, `pic_N_<charId>_exM`,
 * `<charId>_pic_N[_exM]`, or exact `<charId>`). Never performs unrestricted
 * substring matching, so prefix-colliding IDs (`chr_0001_foo_extra` vs
 * `chr_0001_foo`) and unexplained filenames are never misattributed.
 */
export function extractPosterCharAndStem(
  filename: string,
  knownCharIds: ReadonlySet<string>,
): { charId: string; stem: string } | null {
  const base = filename.replace(/\.png$/i, "");
  if (!base || base.includes("/") || base.includes("\\")) return null;
  const knownByLower = buildKnownCharLookup(knownCharIds);

  const prefixEx = PIC_PREFIX_EX_RE.exec(base);
  if (prefixEx) {
    const charId = resolveCanonicalCharId(prefixEx[2]!, knownByLower);
    return charId ? { charId, stem: normalizeIdStem(prefixEx[1]!) } : null;
  }

  const prefix = PIC_PREFIX_RE.exec(base);
  if (prefix) {
    const picPart = prefix[1]!;
    const midPart = prefix[2]!;
    const exPart = prefix[3];
    if (exPart) {
      const fullLower = `${midPart}_${exPart}`.toLowerCase();
      const shortLower = midPart.toLowerCase();
      const hasFull = knownByLower.has(fullLower);
      const hasShort = knownByLower.has(shortLower);
      if (hasFull && hasShort) return null;
      if (hasFull) {
        const canonical = knownByLower.get(fullLower);
        return canonical ? { charId: canonical, stem: normalizeIdStem(picPart) } : null;
      }
      const charId = resolveCanonicalCharId(midPart, knownByLower);
      return charId ? { charId, stem: normalizeIdStem(`${picPart}_${exPart}`) } : null;
    }
    const charId = resolveCanonicalCharId(midPart, knownByLower);
    return charId ? { charId, stem: normalizeIdStem(picPart) } : null;
  }

  const suffix = PIC_SUFFIX_RE.exec(base);
  if (suffix) {
    const charId = resolveCanonicalCharId(suffix[1]!, knownByLower);
    return charId ? { charId, stem: normalizeIdStem(suffix[2]!) } : null;
  }

  const exactCharId = resolveCanonicalCharId(base, knownByLower);
  if (exactCharId) {
    return { charId: exactCharId, stem: "poster" };
  }

  return null;
}
