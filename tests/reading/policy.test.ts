import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { RULES, type ReadingManifest } from "../../src/reading/contract.js";
import { decide } from "../../src/reading/check.js";
import type { Published } from "../../src/reading/baseline.js";
import { judgePublication, publishReading, renderReleaseNotes } from "../../src/reading/publish.js";
import { EMPTY_BASELINE } from "../../src/reading/baseline.js";
import { buildFixture } from "../../src/reading/fixture.js";
import { parseCoverage } from "../../src/reading/contract.js";

const manifestOf = (build: ReturnType<typeof buildFixture>): ReadingManifest => build.manifest;

function published(tag: string, manifest: ReadingManifest): Published {
  const match = /^reading-(.+)-r(\d+)$/.exec(tag)!;
  return { tag, res: match[1]!, revision: Number(match[2]), manifest };
}

function withIdentity(manifest: ReadingManifest, change: Partial<ReadingManifest>): ReadingManifest {
  return { ...manifest, ...change };
}

describe("check decision table", () => {
  const base = { res: "v_10", rules: RULES, selected: "a".repeat(64) };

  test("without a baseline there is always an update", () => {
    expect(decide({ baseline: null, upstream: { res: "v_1" }, selected: null, catalogsChanged: 0 })).toEqual({
      status: "update_available",
      reason: "no snapshot has been published yet",
    });
  });

  test("unchanged catalogs inside the same version short-circuit", () => {
    const result = decide({ baseline: base, upstream: { res: "v_10" }, selected: null, catalogsChanged: 0 });
    expect(result.status).toBe("up_to_date");
    expect(result.reason).toMatch(/catalogs did not change/);
  });

  test("a changed selection inside one version is drift", () => {
    const result = decide({
      baseline: base,
      upstream: { res: "v_10" },
      selected: "b".repeat(64),
      catalogsChanged: 2,
    });
    expect(result.status).toBe("drift");
    expect(result.reason).toMatch(/v_10/);
  });

  test("unrelated changes and changed rules inside one version", () => {
    const same = decide({ baseline: base, upstream: { res: "v_10" }, selected: base.selected, catalogsChanged: 1 });
    expect(same.status).toBe("up_to_date");
    expect(same.reason).toMatch(/outside the selection/);
    const rules = decide({
      baseline: { ...base, rules: RULES + 1 },
      upstream: { res: "v_10" },
      selected: "c".repeat(64),
      catalogsChanged: 1,
    });
    expect(rules.status).toBe("drift");
    expect(rules.reason).toMatch(/extraction rules/);
  });

  test("a new version with the same text needs no publication; an older one never wins", () => {
    expect(
      decide({ baseline: base, upstream: { res: "v_11" }, selected: base.selected, catalogsChanged: 6 }).status,
    ).toBe("up_to_date");
    const newer = decide({ baseline: base, upstream: { res: "v_11" }, selected: "d".repeat(64), catalogsChanged: 6 });
    expect(newer.status).toBe("update_available");
    expect(decide({ baseline: base, upstream: { res: "v_9" }, selected: "e".repeat(64), catalogsChanged: 6 }).status).toBe(
      "up_to_date",
    );
    expect(() =>
      decide({ baseline: base, upstream: { res: "unknown" }, selected: null, catalogsChanged: 0 }),
    ).toThrow(/cannot order/);
  });
});

describe("publication rules", () => {
  const fixture = buildFixture();
  const first = manifestOf(fixture);
  // Publication requires a package built from a clean tree, so every manifest
  // that should pass the judge names the commit it was built from.
  const committed = withIdentity(first, { producer: { ...first.producer, commit: "f".repeat(40) } });

  test("the first publication must be registered and be r1", () => {
    expect(judgePublication(first, null, undefined, false)).toMatchObject({ ok: false });
    expect(judgePublication(committed, null, undefined, true)).toEqual({
      ok: true,
      tag: "reading-fixture_1_main_1-r1",
      kind: "first",
    });
    const bumped = withIdentity(committed, { revision: 2 });
    expect(judgePublication(bumped, null, undefined, true)).toMatchObject({ ok: false });
  });

  test("a package that does not name its commit is refused", () => {
    const dirty = withIdentity(first, { producer: { ...first.producer, commit: null } });
    const refusal = { ok: false, reason: expect.stringMatching(/no producer commit/) };
    expect(judgePublication(dirty, null, undefined, true)).toMatchObject(refusal);
    const newest = published("reading-fixture_1_main_1-r1", committed);
    expect(judgePublication(dirty, newest, 2, false)).toMatchObject(refusal);
  });

  test("a new resource version starts at r1 and an older one is refused", () => {
    const newest = published("reading-fixture_1_main_1-r1", committed);
    const next = withIdentity(committed, {
      versions: { ...first.versions, res: "fixture_2_main_2" },
      inputs: { ...first.inputs, selected: "b".repeat(64) },
      snapshot: "c".repeat(64),
    });
    expect(judgePublication(next, newest, undefined, false)).toEqual({
      ok: true,
      tag: "reading-fixture_2_main_2-r1",
      kind: "new-version",
    });
    expect(judgePublication(withIdentity(next, { revision: 2 }), newest, undefined, false)).toMatchObject({ ok: false });
    const older = withIdentity(committed, {
      versions: { ...first.versions, res: "fixture_0_main_0" },
    });
    expect(judgePublication(older, newest, undefined, false)).toMatchObject({ ok: false, reason: expect.stringMatching(/older/) });
  });

  test("the same version needs a named higher revision and new content", () => {
    const newest = published("reading-fixture_1_main_1-r1", committed);
    // Identical content is already out.
    expect(judgePublication(committed, newest, 2, false)).toMatchObject({ ok: false, reason: expect.stringMatching(/already published/) });
    const changed = withIdentity(committed, {
      revision: 2,
      inputs: { ...first.inputs, selected: "d".repeat(64) },
      snapshot: "e".repeat(64),
    });
    // The revision has to be named by the operator.
    expect(judgePublication(changed, newest, undefined, false)).toMatchObject({ ok: false, reason: expect.stringMatching(/--revision/) });
    expect(judgePublication(changed, newest, 3, false)).toMatchObject({ ok: false });
    expect(judgePublication(changed, newest, 2, false)).toEqual({
      ok: true,
      tag: "reading-fixture_1_main_1-r2",
      kind: "revision",
    });
    expect(judgePublication(withIdentity(changed, { revision: 1 }), newest, 1, false)).toMatchObject({ ok: false });
    // Changed rules on the same inputs count as new content.
    const rules = withIdentity(committed, { rules: RULES, revision: 2 });
    expect(judgePublication(rules, newest, 2, false)).toMatchObject({ ok: false });
  });

  test("a dry run verifies the package, judges it and creates nothing", async () => {
    const dir = join(tmpdir(), `efdp-policy-${process.pid}`);
    try {
      fixture.write(dir);
      // The fixture records no commit; a package that should be publishable
      // names the commit it was built from.
      const manifestPath = join(dir, "endfield.sqlite.manifest.json");
      const written = JSON.parse(readFileSync(manifestPath, "utf8")) as ReadingManifest;
      writeFileSync(
        manifestPath,
        JSON.stringify({ ...written, producer: { ...written.producer, commit: "f".repeat(40) } }, null, 2),
      );
      await expect(
        publishReading({ dir, repo: "example/none", execute: false, registerBaseline: false, baseline: EMPTY_BASELINE }),
      ).rejects.toThrow("--register-baseline");
      const plan = await publishReading({
        dir,
        repo: "example/none",
        execute: false,
        registerBaseline: true,
        baseline: EMPTY_BASELINE,
      });
      expect(plan).toMatchObject({ execute: false, kind: "first", snapshot: first.snapshot, publishedAt: null });
      expect(plan.steps.at(-1)).toMatch(/nothing was created/);
      // A damaged package never reaches the decision.
      writeFileSync(join(dir, "endfield.sqlite.gz"), readFileSync(join(dir, "endfield.sqlite.gz")).subarray(0, 2000));
      await expect(
        publishReading({ dir, repo: "example/none", execute: true, registerBaseline: true, baseline: EMPTY_BASELINE }),
      ).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("release notes name the versions, the identity and the digests", () => {
    const coverage = parseCoverage(JSON.parse(fixture.coverage));
    const notes = renderReleaseNotes(first, coverage);
    expect(notes).toContain("r1");
    expect(notes).toContain(first.snapshot);
    expect(notes).toContain(first.gzip.sha256);
    expect(notes).toContain("不标记为 Latest");
    expect(notes).not.toContain(join("home", "asus"));
  });
});
