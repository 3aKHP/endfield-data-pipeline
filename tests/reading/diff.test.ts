import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildFixture } from "../../src/reading/fixture.js";
import { diffReading } from "../../src/reading/diff.js";

describe("reading diff", () => {
  test("scopes profile both sides without binding errors", async () => {
    const fixture = buildFixture();
    const candidate = mkdtempSync(join(tmpdir(), "efdp-diff-a-"));
    const baseline = mkdtempSync(join(tmpdir(), "efdp-diff-b-"));
    try {
      fixture.write(candidate);
      fixture.write(baseline);
      const report = await diffReading({
        candidate,
        baseline,
        repo: "example/none",
        // The fixture mission and one absent id: every scope query runs for
        // both, whether or not rows match.
        scopes: ["m_fixture", "m_absent"],
      });
      expect(report.sameInputs).toBe(true);
      expect(report.tables.missions).toEqual({ baseline: 1, candidate: 1 });
      const scope = report.scopes[0]!;
      expect(scope.id).toBe("m_fixture");
      expect(scope.baseline?.steps).toBe(1);
      expect(scope.candidate?.steps).toBe(1);
      expect(scope.graphs.counts).toEqual({ added: 0, removed: 0, changed: 0 });
      // A scope absent from both sides still runs the queries and reports nulls.
      const absent = report.scopes[1]!;
      expect(absent.baseline).toBeNull();
      expect(absent.candidate).toBeNull();
      expect(absent.graphs.counts).toEqual({ added: 0, removed: 0, changed: 0 });
    } finally {
      rmSync(candidate, { recursive: true, force: true });
      rmSync(baseline, { recursive: true, force: true });
    }
  });
});
