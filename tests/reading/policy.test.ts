import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { copyFileSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { READING_ASSETS, RULES, type ReadingManifest } from "../../src/reading/contract.js";
import { decide } from "../../src/reading/check.js";
import type { Published } from "../../src/reading/baseline.js";
import { judgePublication, publishReading, renderReleaseNotes } from "../../src/reading/publish.js";
import { EMPTY_BASELINE } from "../../src/reading/baseline.js";
import { buildFixture } from "../../src/reading/fixture.js";
import { parseCoverage } from "../../src/reading/contract.js";
import { ghSucceeds, runGh } from "../../src/github.js";
import type { downloadAnonymous } from "../../src/reading/download.js";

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
    // Changed rules on the same inputs count as new content: refused without
    // a named revision, publishable as a higher revision with one. The pair a
    // real run exercises is a published rules-1 baseline against a rules-2
    // candidate; RULES + 1 is not a supported value and could never reach the
    // judge past the manifest parse gate.
    const rulesOne = published("reading-fixture_1_main_1-r1", withIdentity(committed, { rules: 1 }));
    const rules = withIdentity(committed, { revision: 2 });
    expect(judgePublication(rules, rulesOne, undefined, false)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/--revision/),
    });
    expect(judgePublication(rules, rulesOne, 2, false)).toEqual({
      ok: true,
      tag: "reading-fixture_1_main_1-r2",
      kind: "revision",
    });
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
    expect(notes).not.toContain(homedir());
  });

  // --- the execute path, through fakes for gh and the anonymous download ---

  type GhPair = NonNullable<Parameters<typeof publishReading>[0]["gh"]>;

  /** A gh pair that records every call and answers release reads from `release`. */
  function fakeGh(
    release: unknown,
    fail: { create?: boolean; edit?: boolean; delete?: boolean } = {},
  ): GhPair & { calls: string[][] } {
    const calls: string[][] = [];
    const run = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "api" && args[1]?.endsWith("/releases/tags/reading-fixture_1_main_1-r1")) {
        return JSON.stringify(release);
      }
      if (fail.create && args[0] === "release" && args[1] === "create") {
        throw new Error("gh release create failed (exit 1): boom");
      }
      if (fail.edit && args[0] === "release" && args[1] === "edit") {
        throw new Error("gh release edit failed (exit 1): boom");
      }
      if (fail.delete && args[0] === "release" && args[1] === "delete") {
        throw new Error("gh release delete failed (exit 1): boom");
      }
      return "";
    }) as typeof runGh;
    const succeeds = (async (args: string[]) => {
      calls.push(args);
      return false;
    }) as typeof ghSucceeds;
    return { calls, run, succeeds };
  }

  /** Stands in for the anonymous download: the same bytes, no network. */
  function downloadFrom(dir: string): typeof downloadAnonymous {
    return (async (url: string, target: string) => {
      copyFileSync(join(dir, url.slice(url.lastIndexOf("/") + 1)), target);
      return statSync(target).size;
    }) as typeof downloadAnonymous;
  }

  /** A publishable package with the build report `publish --execute` demands. */
  function prepareExecution(name: string): {
    dir: string;
    sizes: Map<string, number>;
    cleanup: () => void;
  } {
    const dir = join(tmpdir(), `efdp-policy-exec-${name}-${process.pid}`);
    fixture.write(dir);
    // The fixture records no commit; a package that should be publishable
    // names the commit it was built from.
    const manifestPath = join(dir, "endfield.sqlite.manifest.json");
    const written = JSON.parse(readFileSync(manifestPath, "utf8")) as ReadingManifest;
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...written, producer: { ...written.producer, commit: "f".repeat(40) } }, null, 2),
    );
    writeFileSync(`${dir}.report.json`, JSON.stringify({ mode: "cdn", manifest: { snapshot: first.snapshot } }));
    return {
      dir,
      sizes: new Map(READING_ASSETS.map((asset) => [asset, statSync(join(dir, asset)).size])),
      cleanup: () => {
        rmSync(dir, { recursive: true, force: true });
        rmSync(`${dir}.report.json`, { force: true });
      },
    };
  }

  const publish = (dir: string, gh: GhPair) =>
    publishReading({
      dir,
      repo: "example/none",
      execute: true,
      registerBaseline: true,
      baseline: EMPTY_BASELINE,
      gh,
      download: downloadFrom(dir),
    });

  test("the execute path publishes, re-verifies anonymously and confirms through gh", async () => {
    const { dir, sizes, cleanup } = prepareExecution("ok");
    try {
      const gh = fakeGh({
        draft: false,
        prerelease: false,
        assets: [...sizes].map(([name, size]) => ({ name, size })),
      });
      const report = await publish(dir, gh);
      expect(report.publishedAt).not.toBeNull();
      expect(report.steps.at(-1)).toMatch(/confirmed/);
      // Draft first, then prerelease, then a regular release; never Latest.
      const edits = gh.calls.filter((a) => a[0] === "release" && a[1] === "edit");
      expect(edits).toHaveLength(2);
      expect(edits[0]).toEqual(expect.arrayContaining(["--draft=false", "--prerelease"]));
      expect(edits[1]).toEqual(expect.arrayContaining(["--prerelease=false", "--latest=false"]));
      // The final confirmation is an authenticated gh read of the release.
      expect(gh.calls.at(-1)).toEqual(["api", "repos/example/none/releases/tags/reading-fixture_1_main_1-r1"]);
    } finally {
      cleanup();
    }
  });

  test("a confirmation that finds the release still draft fails and retracts nothing", async () => {
    const { dir, sizes, cleanup } = prepareExecution("draft");
    try {
      const gh = fakeGh({ draft: true, prerelease: false, assets: [...sizes] });
      await expect(publish(dir, gh)).rejects.toThrow(/draft or prerelease/);
      // Once public, nothing is removed: the release stays for the operator to look at.
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("a confirmation that finds different assets fails", async () => {
    const { dir, sizes, cleanup } = prepareExecution("assets");
    try {
      const [name, size] = [...sizes][0]!;
      const swapped = [...sizes];
      swapped[0] = [name, size + 1];
      const gh = fakeGh({
        draft: false,
        prerelease: false,
        assets: swapped.map(([name, size]) => ({ name, size })),
      });
      await expect(publish(dir, gh)).rejects.toThrow(/three verified assets/);
    } finally {
      cleanup();
    }
  });

  test("a failure before anything was public removes the draft release", async () => {
    const { dir, cleanup } = prepareExecution("revert");
    try {
      const gh = fakeGh({}, { edit: true });
      await expect(publish(dir, gh)).rejects.toThrow(/gh release edit failed/);
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("a cleanup that fails too is reported instead of hidden", async () => {
    const { dir, cleanup } = prepareExecution("cleanup");
    try {
      const gh = fakeGh({}, { edit: true, delete: true });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/gh release edit failed/);
      expect(error!.message).toMatch(/failed too/);
      // The draft release was created in this run, so the leftover is a fact.
      expect(error!.message).toMatch(/the draft release .* and its tag are still in the repository/);
    } finally {
      cleanup();
    }
  });

  test("a create that fails never claims a leftover release", async () => {
    const { dir, cleanup } = prepareExecution("create");
    try {
      const gh = fakeGh({}, { create: true, delete: true });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/gh release create failed/);
      expect(error!.message).toMatch(/failed too/);
      // Nothing was created before the failure, so the message may only say "may".
      expect(error!.message).toMatch(/the release .* may still exist in the repository/);
      expect(error!.message).not.toMatch(/are still in the repository/);
    } finally {
      cleanup();
    }
  });
});
