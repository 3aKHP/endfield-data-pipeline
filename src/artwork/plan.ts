/**
 * Artwork discovery, eligibility filtering, and fine-grained text binding
 * planner for `efdp-artwork/v1`.
 *
 * Covers the three initial groups:
 * - `character`: `portrait` (CharacterPortrait) + `potential` (ImagePoster/LargeSize)
 * - `sns`: `message_image` (SNSDialogTable contentType===2 contentParam bindings)
 * - `reading`: `illustration` (paired `<image ...>...</image>` tags in RichContentTable;
 *   never matches inline `<image=...>` emoji markers)
 */
import { at, entriesOf, str, valuesOf, wordOf, type Row } from "../reading/json.js";
import {
  ArtworkContractError,
  canonicalJson,
  compareCodeUnits,
  sortArtworkReferences,
  type ArtworkReference,
  type ArtworkSequenceMeta,
  type ArtworkSubject,
} from "./contract.js";
import {
  classifyCharacterEligibility,
  type ArtworkEligibilityConfig,
} from "./eligibility.js";
import { ARTWORK_ASSET_PREFIXES, type ArtworkAssetIndex } from "./locator.js";

import {
  extractPairedImageTags,
  extractPosterCharAndStem,
  fileStem,
  normalizeIdStem,
  validateImageTagAttrs,
} from "./planTags.js";
export { extractPairedImageTags, type ParsedImageTag } from "./planTags.js";

export interface PlannedArtwork {
  id: string;
  group: "character" | "sns" | "reading";
  kind: "portrait" | "potential" | "message_image" | "illustration";
  title: string;
  subject: ArtworkSubject | null;
  variantHint: "m" | "f" | null;
  sequence: ArtworkSequenceMeta | null;
  references: ArtworkReference[];
  assetPath: string;
  bundleFile: string;
}

export interface InternalPlanDiagnostic {
  category: "preload_excluded" | "unknown_eligibility" | "unbound_sns_ref" | "unbound_reading_tag";
  subject: string;
  detail: string;
}

export interface ArtworkPlan {
  artworks: PlannedArtwork[];
  characterStats: {
    expectedEligible: number;
    located: number;
  };
  snsStats: {
    expectedRefs: number;
    boundRefs: number;
    unboundTextRefs: number;
    orphanAssetsExcluded: number;
  };
  readingStats: {
    expectedTags: number;
    boundTags: number;
    expandedCandidates: number;
  };
  preloadExcluded: number;
  unknownEligibility: number;
  /** Private internal diagnostics — NEVER written to public `artwork.coverage.json`. */
  diagnostics: InternalPlanDiagnostic[];
}

export interface ArtworkPlanInputs {
  characterTable: Row;
  i18nCN: Row;
  i18nEN: Row;
  snsDialogTable: Row;
  richContentTable: Row;
  assetIndex: ArtworkAssetIndex;
  eligibility: ArtworkEligibilityConfig;
  /**
   * Optional bundle lock probe (`true` if the bundle carries `bflags & 0x80`).
   * Used during eligibility classification so preloaded encrypted characters
   * are classified as `preload` (excluded before decode) rather than `unknown`.
   */
  isBundleLocked?: (bundleFile: string) => boolean;
}

function characterNames(
  charRow: unknown,
  i18nCN: Row,
  i18nEN: Row,
): Record<string, string> {
  const nameKey = at(charRow, "name.id");
  const names: Record<string, string> = {};
  const cn = wordOf(i18nCN, nameKey);
  const en = wordOf(i18nEN, nameKey);
  if (cn) names.CN = cn;
  if (en) names.EN = en;
  return names;
}

function registerOrMergeArtwork(
  artworksById: Map<string, PlannedArtwork>,
  candidate: PlannedArtwork,
): void {
  const existing = artworksById.get(candidate.id);
  if (!existing) {
    artworksById.set(candidate.id, candidate);
    return;
  }
  if (
    existing.assetPath.toLowerCase() !== candidate.assetPath.toLowerCase() ||
    existing.bundleFile !== candidate.bundleFile ||
    existing.group !== candidate.group ||
    existing.kind !== candidate.kind ||
    existing.variantHint !== candidate.variantHint ||
    canonicalJson(existing.sequence) !== canonicalJson(candidate.sequence)
  ) {
    throw new ArtworkContractError(
      `conflicting distinct assets resolve to artwork ID ${candidate.id}: ${existing.assetPath} vs ${candidate.assetPath}`,
    );
  }
  existing.references.push(...candidate.references);
}

export function collectUnclassifiedCharacterBundles(
  inputs: Pick<ArtworkPlanInputs, "characterTable" | "assetIndex" | "eligibility">,
): string[] {
  const portraitFiles = inputs.assetIndex.listByPrefix(ARTWORK_ASSET_PREFIXES.portrait);
  const posterFiles = inputs.assetIndex.listByPrefix(ARTWORK_ASSET_PREFIXES.poster);
  const excludedPostersLower = new Set(
    [...inputs.eligibility.excludedPosterFiles].map((f) => f.toLowerCase()),
  );
  const knownCharIds = new Set<string>([
    ...entriesOf(inputs.characterTable).map(([k]) => k),
    ...inputs.eligibility.releasedCharacters,
  ]);
  const portraitByChar = new Map<string, string>();
  for (const item of portraitFiles) {
    const cid = fileStem(item.assetPath);
    portraitByChar.set(cid, item.bundleFile);
    knownCharIds.add(cid);
  }
  const knownForPosters = new Set(knownCharIds);
  for (const item of posterFiles) {
    const baseName = item.assetPath.split("/").at(-1) ?? "";
    if (
      inputs.eligibility.excludedPosterFiles.has(baseName) ||
      excludedPostersLower.has(baseName.toLowerCase())
    ) {
      continue;
    }
    const prelim = extractPosterCharAndStem(baseName, knownForPosters);
    if (prelim) knownForPosters.add(prelim.charId);
  }
  const postersByChar = new Map<string, string[]>();
  for (const item of posterFiles) {
    const baseName = item.assetPath.split("/").at(-1) ?? "";
    if (
      inputs.eligibility.excludedPosterFiles.has(baseName) ||
      excludedPostersLower.has(baseName.toLowerCase())
    ) {
      continue;
    }
    const parsed = extractPosterCharAndStem(baseName, knownForPosters);
    if (!parsed) continue;
    knownCharIds.add(parsed.charId);
    const list = postersByChar.get(parsed.charId) ?? [];
    list.push(item.bundleFile);
    postersByChar.set(parsed.charId, list);
  }

  const bundles = new Set<string>();
  for (const charId of [...knownCharIds].sort(compareCodeUnits)) {
    if (
      inputs.eligibility.excludedCharacterIds.has(charId) ||
      inputs.eligibility.releasedCharacters.has(charId)
    ) {
      continue;
    }
    const portrait = portraitByChar.get(charId);
    if (portrait) bundles.add(portrait);
    for (const poster of postersByChar.get(charId) ?? []) {
      bundles.add(poster);
    }
  }
  return [...bundles].sort(compareCodeUnits);
}

/**
 * Build the complete deterministic artwork plan across `character`, `sns`,
 * and `reading` groups without decoding any textures yet.
 */
export function buildArtworkPlan(inputs: ArtworkPlanInputs): ArtworkPlan {
  const artworksById = new Map<string, PlannedArtwork>();
  const diagnostics: InternalPlanDiagnostic[] = [];
  const addDiag = (category: InternalPlanDiagnostic["category"], subject: string, detail: string) =>
    diagnostics.push({ category, subject, detail });
  let preloadExcluded = 0;
  let unknownEligibility = 0;

  const isLocked = inputs.isBundleLocked ?? (() => false);

  // -------------------------------------------------------------------------
  // 1. Character group (portrait + potential)
  // -------------------------------------------------------------------------
  const portraitFiles = inputs.assetIndex.listByPrefix(ARTWORK_ASSET_PREFIXES.portrait);
  const posterFiles = inputs.assetIndex.listByPrefix(ARTWORK_ASSET_PREFIXES.poster);
  const charTableEntries = new Map(entriesOf(inputs.characterTable));
  const excludedPostersLower = new Set(
    [...inputs.eligibility.excludedPosterFiles].map((f) => f.toLowerCase()),
  );

  const allKnownCharIds = new Set<string>([
    ...charTableEntries.keys(),
    ...inputs.eligibility.releasedCharacters,
  ]);

  const portraitByChar = new Map<string, { assetPath: string; bundleFile: string }>();
  for (const item of portraitFiles) {
    const cid = fileStem(item.assetPath);
    const prev = portraitByChar.get(cid);
    if (prev && prev.assetPath.toLowerCase() !== item.assetPath.toLowerCase()) {
      throw new ArtworkContractError(
        `conflicting portrait assets for ${cid}: ${prev.assetPath} vs ${item.assetPath}`,
      );
    }
    portraitByChar.set(cid, item);
    allKnownCharIds.add(cid);
  }

  const knownCharIdsForPosters = new Set(allKnownCharIds);
  // Pass 1 (B6): collect character IDs independently established by explicit
  // prefix/suffix poster filenames before resolving ambiguous bare filenames.
  for (const item of posterFiles) {
    const baseName = item.assetPath.split("/").at(-1) ?? "";
    if (
      inputs.eligibility.excludedPosterFiles.has(baseName) ||
      excludedPostersLower.has(baseName.toLowerCase())
    ) {
      continue;
    }
    const prelim = extractPosterCharAndStem(baseName, knownCharIdsForPosters);
    if (prelim) {
      knownCharIdsForPosters.add(prelim.charId);
    }
  }
  const postersByChar = new Map<
    string,
    Array<{ assetPath: string; bundleFile: string; stem: string }>
  >();
  for (const item of posterFiles) {
    const baseName = item.assetPath.split("/").at(-1) ?? "";
    if (
      inputs.eligibility.excludedPosterFiles.has(baseName) ||
      excludedPostersLower.has(baseName.toLowerCase())
    ) {
      continue;
    }
    const parsed = extractPosterCharAndStem(baseName, knownCharIdsForPosters);
    if (!parsed) {
      unknownEligibility += 1;
      addDiag("unknown_eligibility", baseName, `unexplained or ambiguous poster filename not in excludedPosterFiles: ${item.assetPath}`);
      continue;
    }
    allKnownCharIds.add(parsed.charId);
    const list = postersByChar.get(parsed.charId) ?? [];
    list.push({ assetPath: item.assetPath, bundleFile: item.bundleFile, stem: parsed.stem });
    postersByChar.set(parsed.charId, list);
  }

  let charExpectedEligible = 0;
  let charLocated = 0;

  for (const charId of [...allKnownCharIds].sort(compareCodeUnits)) {
    const portrait = portraitByChar.get(charId);
    const posters = (postersByChar.get(charId) ?? []).sort((a, b) =>
      compareCodeUnits(a.assetPath, b.assetPath),
    );
    const assetBundles = [
      ...(portrait ? [portrait.bundleFile] : []),
      ...posters.map((p) => p.bundleFile),
    ];
    const needsLockProbe =
      !inputs.eligibility.excludedCharacterIds.has(charId) &&
      !inputs.eligibility.releasedCharacters.has(charId);
    const allAssetsLocked =
      needsLockProbe && assetBundles.length > 0 && assetBundles.every((bundle) => isLocked(bundle));
    const status = classifyCharacterEligibility(inputs.eligibility, charId, allAssetsLocked);

    if (status === "excluded_placeholder") continue;
    if (status === "preload") {
      preloadExcluded += assetBundles.length;
      addDiag("preload_excluded", charId, `excluded ${assetBundles.length} preloaded character assets`);
      continue;
    }
    if (status === "unknown") {
      unknownEligibility += 1;
      addDiag("unknown_eligibility", charId, "character not in versioned eligibility allowlist and not fully embargo-encrypted");
      continue;
    }

    // Released eligible character
    const names = characterNames(charTableEntries.get(charId), inputs.i18nCN, inputs.i18nEN);
    const displayName = names.CN ?? names.EN ?? charId;
    const subject: ArtworkSubject = Object.keys(names).length > 0 ? { charId, names } : { charId };

    charExpectedEligible += 1 + posters.length;
    if (portrait) {
      charLocated += 1;
      registerOrMergeArtwork(artworksById, {
        id: `art:character:portrait:${charId}`,
        group: "character",
        kind: "portrait",
        title: `${displayName} · 全身立绘`,
        subject,
        variantHint: null,
        sequence: null,
        references: [{ scheme: "character_id", charId, kind: "portrait" }],
        assetPath: portrait.assetPath,
        bundleFile: portrait.bundleFile,
      });
    }

    for (const poster of posters) {
      charLocated += 1;
      registerOrMergeArtwork(artworksById, {
        id: `art:character:potential:${charId}:${poster.stem}`,
        group: "character",
        kind: "potential",
        title: `${displayName} · 潜能插画 ${poster.stem}`,
        subject,
        variantHint: null,
        sequence: null,
        references: [{ scheme: "character_id", charId, kind: "potential" }],
        assetPath: poster.assetPath,
        bundleFile: poster.bundleFile,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 2. SNS group (message_image)
  // -------------------------------------------------------------------------
  const snsFiles = inputs.assetIndex.listByPrefix(ARTWORK_ASSET_PREFIXES.sns);
  const usedSnsPaths = new Set<string>();
  let snsExpectedRefs = 0;
  let snsBoundRefs = 0;
  let snsUnboundTextRefs = 0;

  for (const [scene, thread] of entriesOf(inputs.snsDialogTable).sort((a, b) =>
    compareCodeUnits(a[0], b[0]),
  )) {
    const contentData = at(thread, "dialogContentData");
    for (const [nodeId, node] of entriesOf(contentData).sort((a, b) =>
      compareCodeUnits(a[0], b[0]),
    )) {
      if (at(node, "contentType") !== 2) continue;
      const params = valuesOf(at(node, "contentParam"));
      for (let refIndex = 0; refIndex < params.length; refIndex++) {
        const rawRef = str(params[refIndex])?.trim();
        if (!rawRef) continue;
        snsExpectedRefs++;
        const candidatePath = `${ARTWORK_ASSET_PREFIXES.sns}${rawRef}.png`;
        const located = inputs.assetIndex.resolve(candidatePath);
        if (!located) {
          snsUnboundTextRefs++;
          addDiag("unbound_sns_ref", `${scene}#${nodeId}[${refIndex}]`, `SNS media ref ${rawRef} not found in asset index`);
          continue;
        }
        snsBoundRefs++;
        usedSnsPaths.add(located.assetPath.toLowerCase());

        const stem = normalizeIdStem(fileStem(located.assetPath));
        const hint: "m" | "f" | null = stem.endsWith("_m")
          ? "m"
          : stem.endsWith("_f")
            ? "f"
            : null;
        registerOrMergeArtwork(artworksById, {
          id: `art:sns:message_image:${stem}`,
          group: "sns",
          kind: "message_image",
          title: `通讯配图 · ${fileStem(located.assetPath)}`,
          subject: null,
          variantHint: hint,
          sequence: null,
          references: [{ scheme: "sns_node", scene, at: nodeId, refIndex, rawRef }],
          assetPath: located.assetPath,
          bundleFile: located.bundleFile,
        });
      }
    }
  }

  const snsOrphanAssetsExcluded = snsFiles.filter(
    (f) => !usedSnsPaths.has(f.assetPath.toLowerCase()),
  ).length;

  // -------------------------------------------------------------------------
  // 3. Reading group (RichContentTable paired <image ...>...</image> tags)
  // -------------------------------------------------------------------------
  let readingExpectedTags = 0;
  let readingBoundTags = 0;
  let readingExpandedCandidates = 0;

  for (const [richContentId, entry] of entriesOf(inputs.richContentTable).sort((a, b) =>
    compareCodeUnits(a[0], b[0]),
  )) {
    const contentList = valuesOf(at(entry, "contentList"));
    for (let segIndex = 0; segIndex < contentList.length; segIndex++) {
      const seg = contentList[segIndex];
      const textKeyVal = at(seg, "content.id");
      if (textKeyVal === undefined || textKeyVal === null) continue;
      const textKey = String(textKeyVal);
      const body = wordOf(inputs.i18nCN, textKey);
      if (!body || !body.includes("<image")) continue;

      const tags = extractPairedImageTags(body);
      for (const tag of tags) {
        readingExpectedTags++;
        const ref: ArtworkReference = {
          scheme: "reading_tag",
          richContentId,
          segIndex,
          textKey,
          rawTag: tag.rawInner,
        };

        const attrErr = validateImageTagAttrs(tag);
        if (attrErr) {
          addDiag("unbound_reading_tag", `${richContentId}#${segIndex}`, attrErr);
          continue;
        }

        const isGenderPair = tag.rawInner.startsWith("fm//");
        const cleanBody = isGenderPair ? tag.rawInner.slice(4) : tag.rawInner;
        const relStem = cleanBody.replace(/^Reading\//i, "");

        if (isGenderPair) {
          const mLoc = inputs.assetIndex.resolve(`${ARTWORK_ASSET_PREFIXES.reading}${relStem}_m.png`);
          const fLoc = inputs.assetIndex.resolve(`${ARTWORK_ASSET_PREFIXES.reading}${relStem}_f.png`);
          if (!mLoc || !fLoc) {
            const missing = !mLoc && !fLoc ? "_m and _f" : !mLoc ? "_m" : "_f";
            addDiag("unbound_reading_tag", `${richContentId}#${segIndex}`, `gender pair reading tag ${tag.rawInner} missing ${missing} asset`);
            continue;
          }
          readingBoundTags++;
          for (const [hint, loc] of [
            ["m", mLoc],
            ["f", fLoc],
          ] as const) {
            readingExpandedCandidates++;
            const stem = normalizeIdStem(fileStem(loc.assetPath));
            registerOrMergeArtwork(artworksById, {
              id: `art:reading:illustration:${stem}`,
              group: "reading",
              kind: "illustration",
              title: `阅读插图 · ${fileStem(loc.assetPath)}`,
              subject: null,
              variantHint: hint,
              sequence: null,
              references: [ref],
              assetPath: loc.assetPath,
              bundleFile: loc.bundleFile,
            });
          }
        } else if (tag.frameCount !== null && tag.frameCount > 1) {
          const repLoc = inputs.assetIndex.resolve(`${ARTWORK_ASSET_PREFIXES.reading}${relStem}_001.png`);
          if (!repLoc) {
            addDiag("unbound_reading_tag", `${richContentId}#${segIndex}`, `sequence reading tag ${tag.rawInner} missing representative _001 frame`);
            continue;
          }
          let verifiedFrames = 0;
          for (let f = 1; f <= tag.frameCount; f++) {
            const pad = String(f).padStart(3, "0");
            if (inputs.assetIndex.resolve(`${ARTWORK_ASSET_PREFIXES.reading}${relStem}_${pad}.png`)) {
              verifiedFrames++;
            }
          }
          readingBoundTags++;
          readingExpandedCandidates++;
          registerOrMergeArtwork(artworksById, {
            id: `art:reading:illustration:${normalizeIdStem(relStem)}`,
            group: "reading",
            kind: "illustration",
            title: `阅读序列插图 · ${relStem}`,
            subject: null,
            variantHint: null,
            sequence: {
              frameCount: tag.frameCount,
              frameRate: tag.frameRate ?? 1,
              representativeFrame: 1,
              verifiedFrames,
            },
            references: [ref],
            assetPath: repLoc.assetPath,
            bundleFile: repLoc.bundleFile,
          });
        } else {
          const singleLoc = inputs.assetIndex.resolve(`${ARTWORK_ASSET_PREFIXES.reading}${relStem}.png`);
          if (!singleLoc) {
            addDiag("unbound_reading_tag", `${richContentId}#${segIndex}`, `reading tag ${tag.rawInner} unresolved`);
            continue;
          }
          readingBoundTags++;
          readingExpandedCandidates++;
          registerOrMergeArtwork(artworksById, {
            id: `art:reading:illustration:${normalizeIdStem(fileStem(singleLoc.assetPath))}`,
            group: "reading",
            kind: "illustration",
            title: `阅读插图 · ${fileStem(singleLoc.assetPath)}`,
            subject: null,
            variantHint: null,
            sequence: null,
            references: [ref],
            assetPath: singleLoc.assetPath,
            bundleFile: singleLoc.bundleFile,
          });
        }
      }
    }
  }

  const artworks = [...artworksById.values()]
    .map((a) => ({ ...a, references: sortArtworkReferences(a.references) }))
    .sort((a, b) => compareCodeUnits(a.id, b.id));

  return {
    artworks,
    characterStats: { expectedEligible: charExpectedEligible, located: charLocated },
    snsStats: {
      expectedRefs: snsExpectedRefs,
      boundRefs: snsBoundRefs,
      unboundTextRefs: snsUnboundTextRefs,
      orphanAssetsExcluded: snsOrphanAssetsExcluded,
    },
    readingStats: {
      expectedTags: readingExpectedTags,
      boundTags: readingBoundTags,
      expandedCandidates: readingExpandedCandidates,
    },
    preloadExcluded,
    unknownEligibility,
    diagnostics,
  };
}
