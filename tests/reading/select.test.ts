import { describe, expect, test } from "bun:test";
import type { VfsCatalog, VfsFileEntry } from "../../src/formats/vfsCatalog.js";
import {
  compareResVersion,
  parseReadingTag,
  rankResVersion,
  readingTag,
  selectedFingerprint,
} from "../../src/reading/contract.js";
import { GROUPS } from "../../src/reading/groups.js";
import {
  diffSelection,
  entryKey,
  fixedSelection,
  isJsonInput,
  metadataSelection,
  bundleSelection,
  ofGroup,
  plannedEntries,
} from "../../src/reading/select.js";

const md5 = (n: number): string => String(n).padStart(32, "0").toUpperCase();

function entry(name: string, digest = 1, length = 10): VfsFileEntry {
  return {
    name,
    chunkMd5: "A".repeat(32),
    dataMd5: md5(digest),
    offset: 0,
    length,
    blockType: 0,
    ivSeed: null,
  };
}

function catalog(names: string[]): VfsCatalog {
  return {
    version: 3,
    codeVersion: 5,
    groupName: "g",
    groupHash: "g",
    blockType: 0,
    fileCount: names.length,
    chunksLength: 0,
    files: new Map(names.map((n) => [n, entry(n)])),
  };
}

function catalogs(): Map<string, VfsCatalog> {
  return new Map<string, VfsCatalog>([
    [GROUPS.tables, catalog(["Data/TableCfg/CharacterTable.bytes", "Data/TableCfg/I18nTextTable_CN.bytes"])],
    [
      GROUPS.json,
      catalog([
        "Data/Json/MissionRuntimeAsset/m1.json",
        "Data/Json/MissionRuntimeAsset/m1_meta.json",
        "Data/Json/LevelData/a/b.json",
        "Data/Json/LevelScriptData/a/b.json",
        "Data/Json/StringPool/StringPool0.byte",
        "Data/Json/GameplayConfig/NpcProxyTable.json",
        "Data/Json/GameplayConfig/OtherTable.json",
        "Data/Json/AnimationConfig/x.json",
      ]),
    ],
    [GROUPS.pathHash, catalog(["unrelated.bin", "Data/ExtendData/Main/StringPathHash.bin"])],
    [GROUPS.bundleManifest, catalog(["Data/Bundles/Windows/manifest.hgmmap"])],
    [
      GROUPS.mainBundles,
      catalog(["Data/Bundles/Windows/main/0123456789abcdef01234567.ab", "Data/Bundles/Windows/main/ffffffffffffffffffffffff.ab"]),
    ],
    [GROUPS.initialBundles, catalog(["Data/Bundles/Windows/initial/89abcdef0123456789abcdef.ab"])],
  ]);
}

describe("selection rules", () => {
  test("the JsonData rule names missions, levels, scripts, the string pool and four config tables", () => {
    for (const name of [
      "Data/Json/MissionRuntimeAsset/m1.json",
      "Data/Json/LevelData/a/b.json",
      "Data/Json/LevelScriptData/a/b.json",
      "Data/Json/StringPool/StringPool7.byte",
      "Data/Json/GameplayConfig/LevelBasicInfoTable.json",
      "Data/Json/GameplayConfig/MissionAreaTable.json",
      "Data/Json/GameplayConfig/NpcProxyTable.json",
      "Data/Json/GameplayConfig/NpcProxyExDataTable.json",
    ]) {
      expect(isJsonInput(name)).toBe(true);
    }
    for (const name of [
      "Data/Json/MissionRuntimeAsset/m1_meta.json",
      "Data/Json/GameplayConfig/OtherTable.json",
      "Data/Json/AnimationConfig/x.json",
      "Data/Json/StringPool/Other.byte",
      "Data/TableCfg/LevelData.json",
    ]) {
      expect(isJsonInput(name)).toBe(false);
    }
  });

  test("the fixed selection is every table plus the JsonData rule", () => {
    const fixed = plannedEntries(fixedSelection(catalogs()));
    expect(fixed.map((e) => e.name)).toEqual([
      "Data/TableCfg/CharacterTable.bytes",
      "Data/TableCfg/I18nTextTable_CN.bytes",
      "Data/Json/MissionRuntimeAsset/m1.json",
      "Data/Json/LevelData/a/b.json",
      "Data/Json/LevelScriptData/a/b.json",
      "Data/Json/StringPool/StringPool0.byte",
      "Data/Json/GameplayConfig/NpcProxyTable.json",
    ]);
    expect(fixed.every((e) => e.md5 === md5(1) && e.length === 10)).toBe(true);
  });

  test("the path maps are found by suffix and cannot be missing", () => {
    const metadata = plannedEntries(metadataSelection(catalogs()));
    expect(metadata.map((e) => [e.group, e.name])).toEqual([
      [GROUPS.pathHash, "Data/ExtendData/Main/StringPathHash.bin"],
      [GROUPS.bundleManifest, "Data/Bundles/Windows/manifest.hgmmap"],
    ]);
    const without = catalogs();
    without.set(GROUPS.pathHash, catalog(["unrelated.bin"]));
    expect(() => metadataSelection(without)).toThrow("/StringPathHash.bin");
    expect(() => fixedSelection(new Map())).toThrow("not loaded");
  });

  test("bundles follow the located assets into their own groups", () => {
    const found = new Map([
      ["/Dialog/Json/dlg_a.json", "main/0123456789abcdef01234567.ab"],
      ["/Dialog/Json/dlg_b.json", "main/0123456789abcdef01234567.ab"],
      ["/Timeline/dlgtl_c_Actor.playable", "initial/89abcdef0123456789abcdef.ab"],
    ]);
    const bundles = bundleSelection(catalogs(), found);
    expect(bundles.map((p) => p.group + " " + p.entry.name)).toEqual([
      `${GROUPS.mainBundles} Data/Bundles/Windows/main/0123456789abcdef01234567.ab`,
      `${GROUPS.initialBundles} Data/Bundles/Windows/initial/89abcdef0123456789abcdef.ab`,
    ]);
    expect(() =>
      bundleSelection(catalogs(), new Map([["/x", "main/000000000000000000000000.ab"]])),
    ).toThrow("not in the catalog");
    expect(ofGroup(bundles, GROUPS.mainBundles)).toHaveLength(1);
  });

  test("a fingerprint is order independent and counts a resource once", () => {
    const a = { group: "g", name: "n", md5: md5(1), length: 3 };
    const b = { group: "g", name: "m", md5: md5(2), length: 4 };
    expect(selectedFingerprint([a, b, a])).toBe(selectedFingerprint([b, a]));
    expect(selectedFingerprint([a])).not.toBe(selectedFingerprint([{ ...a, length: 4 }]));
  });

  test("selections are compared entry by entry", () => {
    const before = plannedEntries(fixedSelection(catalogs()));
    const after = before.map((e) =>
      e.name.endsWith("CharacterTable.bytes") ? { ...e, md5: md5(9) } : e,
    );
    after.push({ group: "g", name: "new", md5: md5(1), length: 1 });
    after.splice(1, 1);
    const diff = diffSelection(before, after);
    expect(diff.added.map((e) => e.name)).toEqual(["new"]);
    expect(diff.removed.map((e) => e.name)).toEqual(["Data/TableCfg/I18nTextTable_CN.bytes"]);
    expect(diff.changed.map((e) => e.name)).toEqual(["Data/TableCfg/CharacterTable.bytes"]);
    expect(entryKey(before[0]!)).toBe(`${GROUPS.tables} Data/TableCfg/CharacterTable.bytes`);
  });
});

describe("tags and versions", () => {
  test("tags are canonical and reversible", () => {
    expect(readingTag("initial_12641590-7_main_12641590-7", 10)).toBe("reading-initial_12641590-7_main_12641590-7-r10");
    expect(parseReadingTag("reading-initial_12641590-7_main_12641590-7-r10")).toEqual({
      res: "initial_12641590-7_main_12641590-7",
      revision: 10,
    });
    expect(parseReadingTag("reading-x-r5-r3")).toEqual({ res: "x-r5", revision: 3 });
    for (const bad of ["reading-a-r0", "reading-a-r01", "data-a-r1", "reading-a", "reading-a-r", "reading--r1"]) {
      expect(parseReadingTag(bad)).toBeNull();
    }
    expect(() => readingTag("a", 0)).toThrow();
  });

  test("versions compare numerically, and incomparable ones say so", () => {
    expect(rankResVersion("a_9-1")).toEqual([9, 1]);
    expect(compareResVersion("a_9-1", "a_10-0")).toBe(-1);
    expect(compareResVersion("a_10-0", "a_10-0")).toBe(0);
    expect(compareResVersion("a_10", "a_10-1")).toBe(-1);
    expect(compareResVersion("unknown", "a_1")).toBeNull();
    expect(rankResVersion("unknown")).toBeNull();
  });
});
