import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  READING_SCHEMA,
  RULES,
  compareResVersion,
  deriveSnapshot,
  parseCoverage,
  parseReadingTag,
  readingTag,
  selectedFingerprint,
} from "../../src/reading/contract.js";
import { buildFixture } from "../../src/reading/fixture.js";
import { verifyPackage } from "../../src/reading/verify.js";

// Producer side of the cross-repository contract. The fixture under
// tests/fixtures/reading is byte-identical to the copy kept by the consumer.
const FIXTURE = join(import.meta.dir, "..", "fixtures", "reading");
const NAMES = [
  "endfield.sqlite.manifest.json",
  "endfield.sqlite.coverage.json",
  "endfield.sqlite.gz",
] as const;
const TABLES = [
  "snapshot",
  "words",
  "origin",
  "missions",
  "links",
  "sns",
  "graph",
  "script",
  "tracks",
  "resources",
  "provenance",
] as const;
const SELECTED: Array<[string, string, number]> = [
  ["775A31D1", "Data/Json/MissionRuntimeAsset/m_fixture.json", 64],
  ["42A8FCA6", "Data/TableCfg/I18nTextTable_CN.bytes", 128],
  ["42A8FCA6", "Data/TableCfg/CharacterTable.bytes", 96],
  ["D6E622F7", "Data/ExtendData/Main/StringPathHash.bin", 32],
  ["1CDDBF1F", "Data/Bundles/Windows/manifest.hgmmap", 16],
  ["7064D8E2", "Data/Bundles/Windows/main/000000000000000000000000.ab", 256],
  ["0CE8FA57", "Data/Bundles/Windows/initial/000000000000000000000001.ab", 128],
];

interface Asset {
  bytes: number;
  sha256: string;
}
interface Manifest {
  schema: string;
  rules: number;
  region: string;
  versions: Record<string, string>;
  inputs: { selected: string; indexes: Record<string, string> };
  revision: number;
  snapshot: string;
  producer: { name: string; version: string; commit: string | null };
  database: Asset;
  gzip: Asset;
  coverage: Asset;
}

const fixtureManifest = (): Manifest =>
  JSON.parse(readFileSync(join(FIXTURE, NAMES[0]), "utf8"));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const asset = (b: Buffer): Asset => ({ bytes: b.length, sha256: sha(b) });

function dump(path: string): Record<string, unknown> {
  const db = new Database(path, { readonly: true });
  try {
    const out: Record<string, unknown> = {
      user_version: db.query("pragma user_version").get(),
      objects: db
        .query("select type,name,tbl_name,sql from sqlite_master order by type,name")
        .all(),
    };
    for (const t of TABLES) {
      // Every table but `words` is a rowid table; ordering by all six
      // positions would be out of range for narrower tables.
      const order = t === "words" ? "lang,k" : "rowid";
      out[t] = db.query(`select * from ${t} order by ${order}`).all();
    }
    return out;
  } finally {
    db.close();
  }
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "efdp-reading-contract-"));
}

describe("reading contract: identity", () => {
  test("tag helpers follow the contract", () => {
    expect(READING_SCHEMA).toBe("efdp-reading/v1");
    expect(RULES).toBeGreaterThanOrEqual(1);
    expect(readingTag("initial_12641590-7_main_12641590-7", 1)).toBe(
      "reading-initial_12641590-7_main_12641590-7-r1",
    );
    expect(readingTag("a/b c", 10)).toBe("reading-a_b_c-r10");
    expect(parseReadingTag("reading-x-r5-r3")).toEqual({ res: "x-r5", revision: 3 });
    expect(parseReadingTag("reading-a-r0")).toBeNull();
    expect(parseReadingTag("data-a-r1")).toBeNull();
    // Unequal-length numeric tuples: shorter prefix sorts before longer tuple,
    // matching EndField-MCP's compareRank.
    expect(compareResVersion("a_1", "a_1-0")).toBe(-1);
    expect(compareResVersion("a_1-0", "a_1")).toBe(1);
    expect(compareResVersion("a_9-1", "a_10-0")).toBe(-1);
  });

  test("selected fingerprint and snapshot match the shared fixture", () => {
    const m = fixtureManifest();
    const entries = SELECTED.map(([group, name, length], i) => ({
      group,
      name,
      length,
      md5: createHash("md5").update("fixture-" + i).digest("hex").toUpperCase(),
    }));
    expect(selectedFingerprint(entries.slice().reverse())).toBe(m.inputs.selected);
    expect(deriveSnapshot({ rules: m.rules, region: m.region, selected: m.inputs.selected })).toBe(
      m.snapshot,
    );
  });
});

describe("reading contract: producer output", () => {
  test("production finalize and package code rebuild the fixture's content", async () => {
    const dir = tempDir();
    try {
      const built = buildFixture();
      expect(built.manifest.snapshot).toBe(fixtureManifest().snapshot);
      expect(built.manifest.inputs).toEqual(fixtureManifest().inputs);
      expect(built.manifest.versions).toEqual(fixtureManifest().versions);
      expect(built.manifest.revision).toBe(1);
      expect(built.manifest.rules).toBe(fixtureManifest().rules);
      // Coverage is data only, so it must be byte-identical.
      expect(built.coverage).toEqual(readFileSync(join(FIXTURE, NAMES[1]), "utf8"));
      // Database bytes may differ between SQLite builds; content may not.
      const a = join(dir, "a.sqlite");
      const b = join(dir, "b.sqlite");
      writeFileSync(a, built.database);
      writeFileSync(b, gunzipSync(readFileSync(join(FIXTURE, NAMES[2]))));
      expect(dump(a)).toEqual(dump(b));
      // The package built by production code verifies with production code.
      const out = join(dir, "package");
      mkdirSync(out);
      built.write(out);
      expect((await verifyPackage(out)).snapshot).toBe(built.manifest.snapshot);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("coverage levels must be non-negative integers", () => {
    const coverage = JSON.parse(readFileSync(join(FIXTURE, NAMES[1]), "utf8")) as Record<string, unknown>;
    expect(parseCoverage({ ...coverage, levels: {} }).levels).toEqual({});
    expect(() => parseCoverage({ ...coverage, levels: { n: -1 } })).toThrow(/levels\.n/);
    expect(() => parseCoverage({ ...coverage, levels: { n: 1.5 } })).toThrow(/levels\.n/);
    expect(() => parseCoverage({ ...coverage, levels: { n: "2" } })).toThrow(/levels\.n/);
  });
});

describe("reading contract: verification", () => {
  test("the shared fixture verifies and every alteration is rejected", async () => {
    const dir = tempDir();
    try {
      const ok = join(dir, "ok");
      mkdirSync(ok);
      for (const n of NAMES) copyFileSync(join(FIXTURE, n), join(ok, n));
      expect((await verifyPackage(ok)).snapshot).toBe(fixtureManifest().snapshot);
      const cases: Array<[string, (d: string) => void]> = [
        ["unknown schema", (d) => patchManifest(d, (m) => { m.schema = "efdp-reading/v2"; })],
        ["rules above the supported set", (d) => patchManifest(d, (m) => { m.rules = 99; })],
        ["crossed package", (d) => writeFileSync(join(d, NAMES[2]), gzipSync("another package"))],
        ["digest mismatch", (d) => patchManifest(d, (m) => { m.gzip.sha256 = "0".repeat(64); })],
        ["truncated", (d) => {
          const b = readFileSync(join(d, NAMES[2]));
          writeFileSync(join(d, NAMES[2]), b.subarray(0, b.length >> 1));
        }],
        ["crossed coverage", (d) => writeFileSync(join(d, NAMES[1]), "{}")],
      ];
      for (const [label, damage] of cases) {
        const d = join(dir, label.replace(/\W+/g, "-"));
        mkdirSync(d);
        for (const n of NAMES) copyFileSync(join(FIXTURE, n), join(d, n));
        damage(d);
        await expect(verifyPackage(d), label).rejects.toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function patchManifest(dir: string, change: (m: Manifest) => void): void {
  const path = join(dir, NAMES[0]);
  const m = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  change(m);
  writeFileSync(path, JSON.stringify(m, null, 2));
}
