import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { READING_MANIFEST_NAME, type ReadingManifest } from "../../src/reading/contract.js";
import { buildFixture } from "../../src/reading/fixture.js";
import { loadBaseline, newestPublished, type GhRunner } from "../../src/reading/baseline.js";
import type { runGh } from "../../src/github.js";

describe("baseline", () => {
  const fixture = buildFixture();
  const manifest: ReadingManifest = fixture.manifest;
  const tag = "reading-fixture_1_main_1-r1";
  const tags = [{ tag, res: manifest.versions["res"]!, revision: 1 }];

  /**
   * A gh runner whose `release download` writes the given manifest into the
   * requested directory, after `failTimes` transient failures.
   */
  function fakeGh(body: ReadingManifest | string, failTimes = 0): GhRunner & { calls: string[][] } {
    let failures = failTimes;
    const calls: string[][] = [];
    const run = (async (args: string[]) => {
      calls.push(args);
      if (failures > 0) {
        failures -= 1;
        throw new Error(`gh ${args.join(" ")} failed (exit 1): dial tcp: connection refused`);
      }
      if (args[0] === "release" && args[1] === "download") {
        const dir = args[args.indexOf("--dir") + 1]!;
        writeFileSync(join(dir, READING_MANIFEST_NAME), typeof body === "string" ? body : JSON.stringify(body));
        return "";
      }
      return "";
    }) as typeof runGh;
    return { calls, run };
  }

  test("a transient download failure is retried, never turned into an older baseline", async () => {
    const gh = fakeGh(manifest, 1);
    const newest = await newestPublished("example/none", tags, gh);
    expect(newest?.tag).toBe(tag);
    expect(gh.calls).toHaveLength(2); // one failure, one retry
  });

  test("a download that keeps failing fails the attempt and names the release", async () => {
    const gh = fakeGh(manifest, 99);
    await expect(newestPublished("example/none", tags, gh)).rejects.toThrow(
      /cannot download the manifest of reading-fixture_1_main_1-r1 after 3 attempts/,
    );
    expect(gh.calls).toHaveLength(3); // bounded retries, then the error
  });

  test("an asset that is not a manifest is skipped, not fatal", async () => {
    const gh = fakeGh("{}");
    expect(await newestPublished("example/none", tags, gh)).toBeNull();
  });

  test("loadBaseline reads the list and every manifest through the injected runner", async () => {
    // Anything the runner does not expect fails loudly, so if loadBaseline
    // dropped the seam and shelled out to the real gh for the download, this
    // test would fail instead of silently passing.
    const calls: string[][] = [];
    const rows = [{ tagName: tag, isDraft: false, isPrerelease: false }];
    const run = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "release" && args[1] === "list") {
        return JSON.stringify(rows);
      }
      if (args[0] === "release" && args[1] === "download") {
        const dir = args[args.indexOf("--dir") + 1]!;
        writeFileSync(join(dir, READING_MANIFEST_NAME), JSON.stringify(manifest));
        return "";
      }
      throw new Error(`unexpected gh call: ${args.join(" ")}`);
    }) as typeof runGh;
    const baseline = await loadBaseline("example/none", { run });
    expect(baseline.newest?.tag).toBe(tag);
    expect(baseline.skipped).toEqual([]);
    expect(calls.some((a) => a[0] === "release" && a[1] === "list")).toBe(true);
    expect(calls.some((a) => a[0] === "release" && a[1] === "download")).toBe(true);
  });
});
