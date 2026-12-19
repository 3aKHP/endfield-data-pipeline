import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOW_PATH = join(import.meta.dir, "../../.github/workflows/reading-pipeline.yml");

interface GhaContext {
  github: {
    event_name: string;
    ref: string;
    event: { inputs: Record<string, string | undefined> };
  };
  inputs: { dry_run: boolean | null | undefined; mcp_ref?: string | null | undefined };
  needs: {
    build: { result: string; outputs: { status: string } };
    gate: { result: string };
  };
}

/** GitHub Actions equality coerces null and "" to 0 (equal to false), so model that explicitly. */
function ghaEquals(left: unknown, right: unknown): boolean {
  if (typeof left === "boolean" && (right === null || right === "" || right === undefined)) {
    return left === false;
  }
  if (typeof right === "boolean" && (left === null || left === "" || left === undefined)) {
    return right === false;
  }
  return left === right;
}

function getPath(ctx: GhaContext, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = ctx;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function evaluatePublishCondition(expr: string, ctx: GhaContext): boolean {
  const normalized = expr.replace(/\s+/g, " ").trim();
  const clauses = normalized.split("&&").map((s) => s.trim());
  return clauses.every((clause) => {
    const match = clause.match(/^([a-zA-Z0-9_.]+)\s*==\s*('[^']*'|true|false)$/);
    if (!match) {
      throw new Error(`Unsupported condition clause in workflow test: ${clause}`);
    }
    const lhs = getPath(ctx, match[1]!);
    const rawRhs = match[2]!;
    const rhs =
      rawRhs === "true" ? true : rawRhs === "false" ? false : rawRhs.slice(1, -1);
    return ghaEquals(lhs, rhs);
  });
}

function extractPublishIf(yaml: string): string {
  const match = yaml.match(
    /^  publish:\n(?:    .*\n)*?    if:\s*>-\n((?:      .*\n)+)/m,
  );
  if (!match) throw new Error("Could not find folded publish.if expression in reading-pipeline.yml");
  return match[1]!
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
}

function extractPermissions(yaml: string): { topLevel: string; jobsWithWrite: string[] } {
  const topMatch = yaml.match(/^permissions:\n  contents:\s*(\S+)/m);
  if (!topMatch) throw new Error("Missing top-level permissions.contents");
  const jobsSection = yaml.split(/^jobs:\n/m)[1] ?? "";
  const jobs = jobsSection.split(/\n(?=  [a-z]+:\n)/);
  const jobsWithWrite: string[] = [];
  for (const block of jobs) {
    const nameMatch = block.match(/^  ([a-z]+):/);
    if (!nameMatch) continue;
    if (/^\s+contents:\s*write\b/m.test(block)) jobsWithWrite.push(nameMatch[1]!);
  }
  return { topLevel: topMatch[1]!, jobsWithWrite };
}

describe("reading-pipeline.yml publish guard", () => {
  const yaml = readFileSync(WORKFLOW_PATH, "utf8");
  const publishIf = extractPublishIf(yaml);

  test("restricts contents: write exclusively to publish job", () => {
    const perms = extractPermissions(yaml);
    expect(perms.topLevel).toBe("read");
    expect(perms.jobsWithWrite).toEqual(["publish"]);
  });

  test("forbids negated dry_run, locks mcp_ref on publish, and includes shell guard step", () => {
    expect(publishIf).not.toContain("!inputs.dry_run");
    expect(publishIf).toContain("github.event.inputs.mcp_ref == ''");
    expect(publishIf).toContain("inputs.mcp_ref == ''");
    expect(yaml).toContain('test "$EVENT_NAME" = "workflow_dispatch"');
    expect(yaml).toContain('test "$REF" = "refs/heads/main"');
    expect(yaml).toContain('test "$DRY_RUN_RAW" = "false"');
    expect(yaml).toContain('test -z "$MCP_REF_RAW"');
    expect(yaml).toContain('test "$GATE_MCP_REF" = "$READING_MCP_REF"');
    expect(yaml).toContain('test "$BUILD_RESULT" = "success"');
    expect(yaml).toContain('test "$BUILD_STATUS" = "built"');
    expect(yaml).toContain('test "$GATE_RESULT" = "success"');
    // Dynamic r1 -> r2 -> r3 baseline derivation, read-only producer gate on dry runs,
    // single-line Bash input guards, tracked non-symlink approval checks, and --revision= form.
    expect(yaml).toContain('--write-baseline');
    expect(yaml).toContain('--baseline "$RUNNER_TEMP/prev-baseline.json"');
    expect(yaml).toContain('--strict-baseline');
    expect(yaml).toContain('approvals/reading/$APPROVAL_FILE');
    expect(yaml).toContain('Run read-only producer diff and approval gate');
    expect(yaml).toContain('git ls-files --error-unmatch --');
    expect(yaml).toContain('[ -L "$src" ]');
    expect(yaml).toContain('args+=("--revision=$REVISION")');
    expect(yaml).not.toContain('grep -Eq');
  });

  const baseAuthorized: GhaContext = {
    github: {
      event_name: "workflow_dispatch",
      ref: "refs/heads/main",
      event: { inputs: { dry_run: "false", mcp_ref: "" } },
    },
    inputs: { dry_run: false, mcp_ref: "" },
    needs: {
      build: { result: "success", outputs: { status: "built" } },
      gate: { result: "success" },
    },
  };

  const cases: Array<[string, GhaContext, boolean]> = [
    [
      "schedule with update (built + gate success + null dry_run)",
      {
        ...baseAuthorized,
        github: { event_name: "schedule", ref: "refs/heads/main", event: { inputs: {} } },
        inputs: { dry_run: null },
      },
      false,
    ],
    [
      "schedule without update (up_to_date)",
      {
        ...baseAuthorized,
        github: { event_name: "schedule", ref: "refs/heads/main", event: { inputs: {} } },
        inputs: { dry_run: null },
        needs: {
          build: { result: "success", outputs: { status: "up_to_date" } },
          gate: { result: "skipped" },
        },
      },
      false,
    ],
    [
      "manual default (dry_run true)",
      {
        ...baseAuthorized,
        github: { ...baseAuthorized.github, event: { inputs: { dry_run: "true" } } },
        inputs: { dry_run: true },
      },
      false,
    ],
    [
      "manual explicit dry_run true",
      {
        ...baseAuthorized,
        github: { ...baseAuthorized.github, event: { inputs: { dry_run: "true" } } },
        inputs: { dry_run: true },
      },
      false,
    ],
    [
      "manual dry_run omitted / empty",
      {
        ...baseAuthorized,
        github: { ...baseAuthorized.github, event: { inputs: {} } },
        inputs: { dry_run: null },
      },
      false,
    ],
    [
      "manual wrong ref",
      {
        ...baseAuthorized,
        github: { ...baseAuthorized.github, ref: "refs/heads/fix/other" },
      },
      false,
    ],
    [
      "gate failed",
      {
        ...baseAuthorized,
        needs: { ...baseAuthorized.needs, gate: { result: "failure" } },
      },
      false,
    ],
    [
      "gate skipped",
      {
        ...baseAuthorized,
        needs: { ...baseAuthorized.needs, gate: { result: "skipped" } },
      },
      false,
    ],
    [
      "same-version drift",
      {
        ...baseAuthorized,
        needs: {
          build: { result: "failure", outputs: { status: "drift" } },
          gate: { result: "skipped" },
        },
      },
      false,
    ],
    [
      "manual publish with custom mcp_ref override is forbidden",
      {
        ...baseAuthorized,
        github: {
          ...baseAuthorized.github,
          event: { inputs: { dry_run: "false", mcp_ref: "b".repeat(40) } },
        },
        inputs: { dry_run: false, mcp_ref: "b".repeat(40) },
      },
      false,
    ],
    ["explicit authorized manual publish on main", baseAuthorized, true],
  ];

  for (const [name, ctx, expected] of cases) {
    test(`trigger matrix: ${name}`, () => {
      expect(evaluatePublishCondition(publishIf, ctx)).toBe(expected);
    });
  }
});
