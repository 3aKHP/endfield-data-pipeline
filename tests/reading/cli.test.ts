import { describe, expect, test } from "bun:test";
import type { BuildReport } from "../../src/reading/build.js";
import { summary, warnUnknownLevelObjectVersion } from "../../src/reading/cli.js";

/** Only the fields the summary and the warning actually read. */
const reportOf = (unknownLevelObjectVersion: number): BuildReport =>
  ({
    mode: "cdn",
    manifest: { snapshot: "s", rules: 2, region: "CN", selected: "a".repeat(64), revision: 1 },
    versions: { res: "fixture", launcher: "launcher" },
    counts: { words: 1 },
    extraction: {
      levels: { count: 1, evidence: 0, flows: 0, unknownLevelObjectVersion },
    },
  }) as unknown as BuildReport;

describe("build summary and warnings", () => {
  test("the summary carries the unknown level-object version count", () => {
    expect(summary(reportOf(0))).toMatchObject({ unknownLevelObjectVersion: 0 });
    expect(summary(reportOf(3))).toMatchObject({ unknownLevelObjectVersion: 3 });
  });

  test("a nonzero count warns on stderr; zero stays silent", () => {
    const written: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      warnUnknownLevelObjectVersion(reportOf(0));
      expect(written).toHaveLength(0);
      warnUnknownLevelObjectVersion(reportOf(3));
      expect(written).toHaveLength(1);
      expect(written[0]).toMatch(/^\[efdp reading\]/);
      expect(written[0]).toMatch(/\b3\b/);
      expect(written[0]).toMatch(/unknown version word/);
    } finally {
      process.stderr.write = original;
    }
  });
});
