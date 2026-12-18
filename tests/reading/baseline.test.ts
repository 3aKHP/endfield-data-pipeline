import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { READING_MANIFEST_NAME, type ReadingManifest } from "../../src/reading/contract.js";
import { buildFixture } from "../../src/reading/fixture.js";
import { newestPublished, type GhRunner } from "../../src/reading/baseline.js";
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
});
