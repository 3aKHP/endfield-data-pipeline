import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { copyFileSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import {
  READING_ASSETS,
  RULES,
  deriveSnapshot,
  type ReadingManifest,
} from "../../src/reading/contract.js";
import { decide } from "../../src/reading/check.js";
import type { Published } from "../../src/reading/baseline.js";
import { judgePublication, publishReading, renderReleaseNotes } from "../../src/reading/publish.js";
import { EMPTY_BASELINE } from "../../src/reading/baseline.js";
import { buildFixture } from "../../src/reading/fixture.js";
import { parseCoverage } from "../../src/reading/contract.js";
import { runGh } from "../../src/github.js";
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
    // judge past the manifest parse gate. The rules-1 baseline is
    // judge-shaped only, but its snapshot is re-derived the way every real
    // manifest derives it, so the baseline stays one that could exist.
    const rulesOne = published(
      "reading-fixture_1_main_1-r1",
      withIdentity(committed, {
        rules: 1,
        snapshot: deriveSnapshot({ rules: 1, region: first.region, selected: first.inputs.selected }),
      }),
    );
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

  /** The release as the fake's authenticated reads report it. */
  interface FakeRelease {
    draft: boolean;
    prerelease: boolean;
    makeLatest: string;
    assets: Array<{ name: string; size: number }>;
  }

  /** The state `create` brings a release into, overridable per test. */
  const releaseOf = (sizes: Map<string, number>, over: Partial<FakeRelease> = {}): FakeRelease => ({
    draft: true,
    prerelease: false,
    makeLatest: "false",
    assets: [...sizes].map(([name, size]) => ({ name, size })),
    ...over,
  });

  /**
   * A gh pair that records every call and models one release: `create` brings
   * it into the draft state, `edit` flags advance it, every
   * `releases/tags/<tag>` read reports the state at that moment, and
   * `view --json isDraft,isPrerelease` — the draft-aware lookup — reports the
   * flags. Existence probes answer "not found" until the release exists,
   * after `fail.probe` transient failures; `fail.preexisting` puts a release
   * there before the run; `fail.flagsRead` makes the flags read fail
   * transiently; `fail.createMidway` makes `create` exit non-zero after the
   * draft is in place, like a failed asset upload; `fail.confirmRead` makes
   * the by-tag confirmation read fail transiently. `fail.stuck` simulates gh
   * flags that stopped working: `"latest"` ignores only `--latest=false`,
   * `"all"` ignores every edit flag.
   */
  function fakeGh(
    sizes: Map<string, number>,
    fail: {
      probe?: number;
      create?: boolean;
      createMidway?: boolean;
      edit?: "first" | "second";
      delete?: boolean;
      stuck?: "latest" | "all";
      preexisting?: FakeRelease;
      createdState?: Partial<FakeRelease>;
      flagsRead?: boolean;
      confirmRead?: number;
    } = {},
  ): GhPair & { calls: string[][] } {
    const calls: string[][] = [];
    let state: FakeRelease | null = fail.preexisting ?? null;
    let tagExists = fail.preexisting !== undefined;
    let probeFails = fail.probe ?? 0;
    let edits = 0;
    const editFlagsWork = fail.stuck === undefined || fail.stuck === "latest";
    const transient = (args: string[]) =>
      new Error(`gh ${args.join(" ")} failed (exit 1): dial tcp: connection refused`);
    const notFound = (args: string[]) =>
      new Error(`gh ${args.join(" ")} failed (exit 1): Not Found (HTTP 404)`);
    const run = (async (args: string[]) => {
      calls.push(args);
      const [kind, verb] = args;
      if (kind === "release" && verb === "view") {
        if (args.includes("--json")) {
          if (fail.flagsRead) throw transient(args);
          if (state === null) throw notFound(args);
          return JSON.stringify({ isDraft: state.draft, isPrerelease: state.prerelease });
        }
        if (probeFails > 0) {
          probeFails -= 1;
          throw transient(args);
        }
        if (state !== null) return "";
        throw notFound(args);
      }
      if (kind === "api" && args[1]?.endsWith("/git/ref/tags/reading-fixture_1_main_1-r1")) {
        if (probeFails > 0) {
          probeFails -= 1;
          throw transient(args);
        }
        if (tagExists) return "{}";
        throw notFound(args);
      }
      if (kind === "api" && args[1]?.endsWith("/releases/tags/reading-fixture_1_main_1-r1")) {
        if (fail.confirmRead !== undefined && fail.confirmRead > 0) {
          fail.confirmRead -= 1;
          throw transient(args);
        }
        if (state === null) throw notFound(args);
        return JSON.stringify({
          draft: state.draft,
          prerelease: state.prerelease,
          make_latest: state.makeLatest,
          assets: state.assets,
        });
      }
      if (kind === "release" && verb === "create") {
        if (fail.createMidway) {
          state = releaseOf(sizes, fail.createdState);
          throw new Error(`gh ${args.join(" ")} failed (exit 1): upload of endfield.sqlite.gz failed`);
        }
        if (fail.create || state !== null) {
          throw new Error(`gh ${args.join(" ")} failed (exit 1): HTTP 422: already_exists`);
        }
        state = releaseOf(sizes, fail.createdState);
        return "";
      }
      if (kind === "release" && verb === "edit") {
        edits += 1;
        if ((fail.edit === "first" && edits === 1) || (fail.edit === "second" && edits === 2)) {
          throw new Error(`gh ${args.join(" ")} failed (exit 1): boom`);
        }
        if (state !== null) {
          if (editFlagsWork) {
            if (args.includes("--draft=false")) state = { ...state, draft: false, prerelease: true };
            if (args.includes("--prerelease=false")) state = { ...state, draft: false, prerelease: false };
          }
          if (fail.stuck === undefined && args.includes("--latest=false")) {
            state = { ...state, makeLatest: "false" };
          }
        }
        return "";
      }
      if (kind === "release" && verb === "delete") {
        if (fail.delete) throw new Error(`gh ${args.join(" ")} failed (exit 1): boom`);
        state = null;
        tagExists = false;
        return "";
      }
      return "";
    }) as typeof runGh;
    return { calls, run };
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
    const updatedManifest = { ...written, producer: { ...written.producer, commit: "f".repeat(40) } };
    const manifestJson = JSON.stringify(updatedManifest, null, 2);
    writeFileSync(manifestPath, manifestJson);
    writeFileSync(
      `${dir}.report.json`,
      JSON.stringify({
        mode: "cdn",
        manifest: { snapshot: first.snapshot, database: { sha256: written.database.sha256 } },
      }),
    );
    writeFileSync(
      `${dir}.acceptance.json`,
      JSON.stringify({
        ok: true,
        package: {
          snapshot: updatedManifest.snapshot,
          databaseSha256: updatedManifest.database.sha256,
          gzipSha256: updatedManifest.gzip.sha256,
          coverageSha256: updatedManifest.coverage.sha256,
          manifestSha256: createHash("sha256").update(manifestJson).digest("hex"),
        },
        baseline: {
          strictBaseline: false,
          baselineSnapshot: null,
          baselineDatabaseSha256: null,
          approvalSha256: null,
        },
      }),
    );
    return {
      dir,
      sizes: new Map(READING_ASSETS.map((asset) => [asset, statSync(join(dir, asset)).size])),
      cleanup: () => {
        rmSync(dir, { recursive: true, force: true });
        rmSync(`${dir}.report.json`, { force: true });
        rmSync(`${dir}.acceptance.json`, { force: true });
      },
    };
  }

  const publish = (dir: string, gh: GhPair) =>
    publishReading({
      dir,
      repo: "example/none",
      execute: true,
      registerBaseline: true,
      acceptanceReport: `${dir}.acceptance.json`,
      baseline: EMPTY_BASELINE,
      gh,
      download: downloadFrom(dir),
    });

  test("the execute path publishes, re-verifies anonymously and confirms through gh", async () => {
    const { dir, sizes, cleanup } = prepareExecution("ok");
    try {
      const gh = fakeGh(sizes);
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
      // The edits run but leave the release a draft, as a gh flag regression would.
      const gh = fakeGh(sizes, { stuck: "all" });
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
      const swapped = new Map(sizes);
      swapped.set(name, size + 1);
      const gh = fakeGh(swapped);
      await expect(publish(dir, gh)).rejects.toThrow(/three verified assets/);
    } finally {
      cleanup();
    }
  });

  test("a confirmation that finds the release marked Latest fails", async () => {
    const { dir, sizes, cleanup } = prepareExecution("latest");
    try {
      // A gh regression ignores every --latest=false flag: the run publishes,
      // but the final confirmation must still refuse a Latest release.
      const gh = fakeGh(sizes, { stuck: "latest", createdState: { makeLatest: "true" } });
      await expect(publish(dir, gh)).rejects.toThrow(/never Latest/);
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("the final confirmation read survives a transient failure", async () => {
    const { dir, sizes, cleanup } = prepareExecution("confirm-retry");
    try {
      // One transient failure of the confirmation read must not report a
      // correct publication as failed: the read is retried, briefly.
      const gh = fakeGh(sizes, { confirmRead: 1 });
      const report = await publish(dir, gh);
      expect(report.publishedAt).not.toBeNull();
      const reads = gh.calls.filter((a) => a[0] === "api" && a[1]?.endsWith("/releases/tags/reading-fixture_1_main_1-r1"));
      expect(reads).toHaveLength(2); // one failure, one retry
    } finally {
      cleanup();
    }
  });

  test("a confirmation read that keeps failing fails the run without retracting", async () => {
    const { dir, sizes, cleanup } = prepareExecution("confirm-dead");
    try {
      const gh = fakeGh(sizes, { confirmRead: 99 });
      await expect(publish(dir, gh)).rejects.toThrow(/gh api .* failed/);
      // The release is public; nothing is retracted.
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("a failure before anything was public removes the draft release", async () => {
    const { dir, sizes, cleanup } = prepareExecution("revert");
    try {
      const gh = fakeGh(sizes, { edit: "first" });
      await expect(publish(dir, gh)).rejects.toThrow(/gh release edit .* failed/);
      // The cleanup found the draft through the draft-aware flags read.
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "view" && a.includes("--json"))).toBe(true);
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("a cleanup that fails too is reported instead of hidden", async () => {
    const { dir, sizes, cleanup } = prepareExecution("cleanup");
    try {
      const gh = fakeGh(sizes, { edit: "first", delete: true });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/gh release edit .* failed/);
      expect(error!.message).toMatch(/failed too/);
      // The fresh read proved the leftover a draft before the delete ran.
      expect(error!.message).toMatch(/the draft release .* and its tag are still in the repository/);
    } finally {
      cleanup();
    }
  });

  test("a create that fails removes nothing and says so", async () => {
    const { dir, sizes, cleanup } = prepareExecution("create");
    try {
      const gh = fakeGh(sizes, { create: true });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/gh release create .* failed/);
      // This run's create never returned, so nothing of this run is deleted.
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
      expect(error!.message).toMatch(/nothing was removed/);
      expect(error!.message).toMatch(/no release or draft .* is visible to this account; nothing is left behind/);
      expect(error!.message).not.toMatch(/are still in the repository/);
    } finally {
      cleanup();
    }
  });

  test("a create that fails midway leaves a draft this run owns and removes", async () => {
    const { dir, sizes, cleanup } = prepareExecution("midway");
    try {
      // gh creates the draft and then uploads the assets: an upload failure
      // exits non-zero with the draft already in place. The probes proved the
      // tag free moments earlier, so the draft is this run's and the cleanup
      // removes it without a manual step.
      const gh = fakeGh(sizes, { createMidway: true });
      await expect(publish(dir, gh)).rejects.toThrow(/gh release create .* failed/);
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("probes that cannot be answered fail the attempt instead of publishing over a release", async () => {
    const { dir, sizes, cleanup } = prepareExecution("probe");
    try {
      // Transient gh failures on every probe: the attempt must stop here
      // rather than read the silence as "nothing exists".
      const gh = fakeGh(sizes, { probe: 99 });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/cannot confirm that release reading-fixture_1_main_1-r1 is free/);
      expect(gh.calls.filter((a) => a[0] === "release" && a[1] === "view")).toHaveLength(3);
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "create")).toBe(false);
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("a release that already exists is refused and never removed", async () => {
    const { dir, sizes, cleanup } = prepareExecution("existing");
    try {
      // A published release from an earlier run, and one transient probe
      // failure before the probe recovers and answers "exists".
      const gh = fakeGh(sizes, {
        probe: 1,
        preexisting: releaseOf(sizes, { draft: false, prerelease: false }),
      });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/release reading-fixture_1_main_1-r1 already exists/);
      expect(error!.message).not.toMatch(/it is a draft/);
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("a leftover draft from an earlier run is refused with the command that removes it", async () => {
    const { dir, sizes, cleanup } = prepareExecution("stray-draft");
    try {
      // The probe finds a draft this run did not create: refused, never
      // deleted automatically, and the operator is told how to remove it.
      const gh = fakeGh(sizes, { preexisting: releaseOf(sizes) });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/release reading-fixture_1_main_1-r1 already exists/);
      expect(error!.message).toMatch(/it is a draft this run did not create/);
      expect(error!.message).toContain(
        "gh release delete reading-fixture_1_main_1-r1 --repo example/none --yes --cleanup-tag",
      );
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("an unreadable state is reported as a draft that may be left, with the command", async () => {
    const { dir, sizes, cleanup } = prepareExecution("unreadable");
    try {
      // The edit fails and the draft-aware read the cleanup depends on fails
      // too: nothing may be deleted on that basis, and the message may not
      // claim the repository is clean.
      const gh = fakeGh(sizes, { edit: "first", flagsRead: true });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/gh release edit .* failed/);
      expect(error!.message).toMatch(/nothing was removed/);
      expect(error!.message).toMatch(/a draft this run created may be left in the repository/);
      expect(error!.message).toContain(
        "gh release delete reading-fixture_1_main_1-r1 --repo example/none --yes --cleanup-tag",
      );
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("a failure after the release became a prerelease removes nothing", async () => {
    const { dir, sizes, cleanup } = prepareExecution("prerelease");
    try {
      // The first edit has exposed the release; the second edit fails. A
      // prerelease is not a draft, so the cleanup must not touch it — but it
      // names what is left and how to clear it before a retry.
      const gh = fakeGh(sizes, { edit: "second" });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/gh release edit .* failed/);
      expect(error!.message).toMatch(/nothing was removed/);
      expect(error!.message).toMatch(/the prerelease reading-fixture_1_main_1-r1 this run exposed stays/);
      expect(error!.message).toMatch(/consumers that follow the discovery rules ignore it/);
      expect(error!.message).toContain(
        "gh release delete reading-fixture_1_main_1-r1 --repo example/none --yes --cleanup-tag",
      );
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("a rerun that finds a leftover prerelease is refused with the removal command", async () => {
    const { dir, sizes, cleanup } = prepareExecution("stray-prerelease");
    try {
      // A prerelease left by an earlier failed run: refused, never deleted
      // automatically, with the command and one sentence of caution.
      const gh = fakeGh(sizes, { preexisting: releaseOf(sizes, { draft: false, prerelease: true }) });
      const error = await publish(dir, gh).then(() => null, (e: Error) => e);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/release reading-fixture_1_main_1-r1 already exists/);
      expect(error!.message).toMatch(/it is a prerelease/);
      expect(error!.message).toMatch(/consumers that follow the discovery rules ignore/);
      expect(error!.message).toMatch(/check it is not a publication you need/);
      expect(error!.message).toContain(
        "gh release delete reading-fixture_1_main_1-r1 --repo example/none --yes --cleanup-tag",
      );
      expect(gh.calls.some((a) => a[0] === "release" && a[1] === "delete")).toBe(false);
    } finally {
      cleanup();
    }
  });
});
