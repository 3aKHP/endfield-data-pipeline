/** Paired `<image ...>...</image>` parser for `RichContentTable` / i18n text. */

/**
 * Paired `<image ...>inner</image>` matcher.
 * Strictly ignores inline emoji markers such as `<image=emoji_01>`.
 */
const PAIRED_IMAGE_TAG_RE = /<image(\s+[^>]*)?>([^<>]+)<\/image>/g;
const FRAME_COUNT_RE = /\bframeCount\s*=\s*"(\d+)"/i;
const FRAME_RATE_RE = /\bframeRate\s*=\s*"(\d+)"/i;

export interface ParsedImageTag {
  rawInner: string;
  frameCount: number | null;
  frameRate: number | null;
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
      frameCount: fcMatch ? Number(fcMatch[1]) : null,
      frameRate: frMatch ? Number(frMatch[1]) : null,
    });
  }
  return out;
}

const CHAR_ID_RE = /(chr_\d+_[a-z0-9]+)/i;

export function fileStem(assetPath: string): string {
  const base = assetPath.split("/").at(-1) ?? assetPath;
  return base.replace(/\.[^.]+$/, "");
}

export function normalizeIdStem(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "_");
}

export function extractPosterCharAndStem(
  filename: string,
  knownCharIds: ReadonlySet<string>,
): { charId: string; stem: string } | null {
  const base = filename.replace(/\.png$/i, "");
  // Prefer exact known charId substring match (handles pic_1_chr_0004_pelica and ex variants)
  for (const cid of knownCharIds) {
    const idx = base.toLowerCase().indexOf(cid.toLowerCase());
    if (idx === -1) continue;
    const before = base.slice(0, idx).replace(/_+$/, "");
    const after = base.slice(idx + cid.length).replace(/^_+/, "");
    const stem = [before, after].filter(Boolean).join("_") || "poster";
    return { charId: cid, stem: normalizeIdStem(stem) };
  }
  const m = CHAR_ID_RE.exec(base);
  if (!m) return null;
  const cid = m[1]!.toLowerCase();
  const idx = m.index;
  const before = base.slice(0, idx).replace(/_+$/, "");
  const after = base.slice(idx + cid.length).replace(/^_+/, "");
  const stem = [before, after].filter(Boolean).join("_") || "poster";
  return { charId: cid, stem: normalizeIdStem(stem) };
}
