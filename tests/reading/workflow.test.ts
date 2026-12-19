import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WORKFLOW_PATH = join(import.meta.dir, "../../.github/workflows/reading-pipeline.yml");
const DATA_WORKFLOW_PATH = join(import.meta.dir, "../../.github/workflows/data-pipeline.yml");

interface WorkflowStep {
  name?: string;
  id?: string;
  env?: Record<string, string>;
  run?: string;
}

interface WorkflowJob {
  if?: string;
  permissions?: Record<string, string>;
  steps?: WorkflowStep[];
}

interface ParsedWorkflow {
  on?: Record<string, unknown>;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  jobs?: Record<string, WorkflowJob>;
}

interface GhaContext {
  github: {
    event_name: string;
    ref: string;
    event: { inputs: Record<string, string | undefined> };
  };
  inputs: { dry_run: boolean | null | undefined; mcp_ref?: string | null | undefined };
  needs: {
    build: { result: string; outputs: { status: string; baseline_tag?: string } };
    gate: { result: string };
  };
}

/**
 * GitHub Actions expression equality semantics for primitive types:
 * - Strings compare case-insensitively.
 * - Unlike types coerce both sides to number (null/undefined -> 0, false -> 0,
 *   true -> 1, "" -> 0, numeric strings -> number, other strings -> NaN).
 * - null == null and null == "" (0 == 0) are true; undefined acts like null.
 */
function toGhaNumber(val: unknown): number {
  if (val === null || val === undefined) return 0;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return 0;
    return Number(trimmed);
  }
  return Number.NaN;
}

function ghaEquals(left: unknown, right: unknown): boolean {
  const a = left === undefined ? null : left;
  const b = right === undefined ? null : right;
  if (a === null && b === null) return true;
  if (typeof a === "string" && typeof b === "string") {
    return a.toLowerCase() === b.toLowerCase();
  }
  if (typeof a === "boolean" && typeof b === "boolean") return a === b;
  if (typeof a === "number" && typeof b === "number") return a === b;
  return toGhaNumber(a) === toGhaNumber(b);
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

type Token =
  | { kind: "op"; value: "&&" | "||" | "==" | "!=" }
  | { kind: "paren"; value: "(" | ")" }
  | { kind: "str"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "ident"; value: string };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    if (/\s/.test(expr[i]!)) {
      i++;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "==" || two === "!=") {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }
    if (expr[i] === "(" || expr[i] === ")") {
      tokens.push({ kind: "paren", value: expr[i]! as "(" | ")" });
      i++;
      continue;
    }
    if (expr[i] === "'") {
      const end = expr.indexOf("'", i + 1);
      if (end === -1) throw new Error(`Unterminated string literal in expression: ${expr}`);
      tokens.push({ kind: "str", value: expr.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    const identMatch = expr.slice(i).match(/^[a-zA-Z0-9_.]+/);
    if (identMatch) {
      const word = identMatch[0]!;
      if (word === "true" || word === "false") {
        tokens.push({ kind: "bool", value: word === "true" });
      } else {
        tokens.push({ kind: "ident", value: word });
      }
      i += word.length;
      continue;
    }
    throw new Error(`Unsupported token in workflow expression at ${i}: ${expr.slice(i)}`);
  }
  return tokens;
}

function evaluatePublishCondition(expr: string, ctx: GhaContext): boolean {
  const tokens = tokenize(expr);
  let pos = 0;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseOr(): boolean {
    let val = parseAnd();
    while (peek()?.kind === "op" && peek()?.value === "||") {
      consume();
      const rhs = parseAnd();
      val = val || rhs;
    }
    return val;
  }

  function parseAnd(): boolean {
    let val = parsePrimary();
    while (peek()?.kind === "op" && peek()?.value === "&&") {
      consume();
      const rhs = parsePrimary();
      val = val && rhs;
    }
    return val;
  }

  function parseValue(): unknown {
    const tok = consume();
    if (!tok) throw new Error("Unexpected end of workflow expression");
    if (tok.kind === "str") return tok.value;
    if (tok.kind === "bool") return tok.value;
    if (tok.kind === "ident") return getPath(ctx, tok.value);
    throw new Error(`Expected value token, got ${JSON.stringify(tok)}`);
  }

  function parsePrimary(): boolean {
    const tok = peek();
    if (tok?.kind === "paren" && tok.value === "(") {
      consume();
      const val = parseOr();
      const close = consume();
      if (close?.kind !== "paren" || close.value !== ")") {
        throw new Error("Missing closing parenthesis in workflow expression");
      }
      return val;
    }
    const lhs = parseValue();
    const op = consume();
    if (!op || op.kind !== "op" || (op.value !== "==" && op.value !== "!=")) {
      throw new Error(`Expected comparison operator, got ${JSON.stringify(op)}`);
    }
    const rhs = parseValue();
    const eq = ghaEquals(lhs, rhs);
    return op.value === "==" ? eq : !eq;
  }

  const result = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`Unexpected trailing tokens in workflow expression: ${JSON.stringify(tokens.slice(pos))}`);
  }
  return result;
}

function runGuardStep(script: string, env: Record<string, string>): {
  exitCode: number;
  stdout: string;
  stderr: string;
  githubOutput: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "efdp-wf-guard-"));
  const outputPath = join(dir, "github_output");
  try {
    const proc = Bun.spawnSync(["bash", "-c", script], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GITHUB_OUTPUT: outputPath,
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let githubOutput = "";
    try {
      githubOutput = readFileSync(outputPath, "utf8");
    } catch {
      // Optional output file
    }
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      githubOutput,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ghaEquals semantics", () => {
  test("matches GitHub Actions case-insensitive and type-coercion rules", () => {
    expect(ghaEquals("MAIN", "main")).toBe(true);
    expect(ghaEquals(null, "")).toBe(true);
    expect(ghaEquals(undefined, "")).toBe(true);
    expect(ghaEquals("0", false)).toBe(true);
    expect(ghaEquals("1", true)).toBe(true);
    expect(ghaEquals("false", false)).toBe(false);
    expect(ghaEquals("", false)).toBe(true);
    expect(ghaEquals("non-empty", "")).toBe(false);
  });
});

describe("reading-pipeline.yml publish guard", () => {
  const yaml = readFileSync(WORKFLOW_PATH, "utf8");
  const parsed = Bun.YAML.parse(yaml) as ParsedWorkflow;
  const jobs = parsed.jobs ?? {};
  const publishIf = jobs.publish?.if ?? "";

  test("restricts contents: write exclusively to publish job", () => {
    expect(parsed.permissions?.contents).toBe("read");
    const jobsWithWrite = Object.entries(jobs)
      .filter(([, job]) => job.permissions?.contents === "write")
      .map(([name]) => name);
    expect(jobsWithWrite).toEqual(["publish"]);
  });

  test("wires vars.READING_MCP_REF consistently across build, gate, and publish", () => {
    expect(publishIf).not.toContain("!inputs.dry_run");
    expect(publishIf).toContain("github.event.inputs.mcp_ref == ''");
    expect(publishIf).toContain("inputs.mcp_ref == ''");
    expect(publishIf).toContain("needs.build.outputs.baseline_tag != ''");

    const buildRefStep = jobs.build?.steps?.find((s) => s.name === "Check the Endfield-MCP gate ref");
    const gateRefStep = jobs.gate?.steps?.find((s) => s.name === "Check the Endfield-MCP gate ref");
    const publishAuthStep = jobs.publish?.steps?.find((s) => s.name === "Verify publish authorization");

    for (const step of [buildRefStep, gateRefStep, publishAuthStep]) {
      expect(step?.env?.VAR_MCP_REF).toBe("${{ vars.READING_MCP_REF }}");
      expect(step?.env?.DEFAULT_MCP_REF).toBe("${{ env.READING_MCP_REF }}");
      expect(typeof step?.run).toBe("string");
    }

    // Dynamic r1 -> r2 -> r3 baseline derivation, read-only producer gate on dry runs,
    // single-line Bash input guards, tracked non-symlink approval checks, and --revision= form.
    expect(yaml).toContain("--write-baseline");
    expect(yaml).toContain('--baseline "$RUNNER_TEMP/prev-baseline.json"');
    expect(yaml).toContain("--strict-baseline");
    expect(yaml).toContain("approvals/reading/$APPROVAL_FILE");
    expect(yaml).toContain("Run read-only producer diff and approval gate");
    expect(yaml).toContain("git ls-files --error-unmatch --");
    expect(yaml).toContain('[ -L "$src" ]');
    expect(yaml).toContain('args+=("--revision=$REVISION")');
    expect(yaml).not.toContain("grep -Eq");
  });

  test("executes real Bash guards in build, gate, and publish across security scenarios", () => {
    const defaultSha = parsed.env?.READING_MCP_REF ?? "";
    const varSha = "1".repeat(40);
    const drySha = "2".repeat(40);
    expect(defaultSha).toMatch(/^[0-9a-f]{40}$/);

    const buildScript = jobs.build?.steps?.find((s) => s.name === "Check the Endfield-MCP gate ref")?.run!;
    const gateScript = jobs.gate?.steps?.find((s) => s.name === "Check the Endfield-MCP gate ref")?.run!;
    const publishScript = jobs.publish?.steps?.find((s) => s.name === "Verify publish authorization")?.run!;

    // 1. Default fallback when Repository Variable is unset
    const gDefault = runGuardStep(gateScript, {
      EVENT_NAME: "schedule",
      DRY_RUN_RAW: "",
      VAR_MCP_REF: "",
      DEFAULT_MCP_REF: defaultSha,
      MCP_REF: "",
    });
    expect(gDefault.exitCode).toBe(0);
    expect(gDefault.githubOutput.trim()).toBe(`ref=${defaultSha}`);

    // 2. Repository Variable overrides default cleanly
    const gVar = runGuardStep(gateScript, {
      EVENT_NAME: "schedule",
      DRY_RUN_RAW: "",
      VAR_MCP_REF: varSha,
      DEFAULT_MCP_REF: defaultSha,
      MCP_REF: "",
    });
    expect(gVar.exitCode).toBe(0);
    expect(gVar.githubOutput.trim()).toBe(`ref=${varSha}`);

    // 3. Dry-run mcp_ref override works on workflow_dispatch dry_run=true
    const gDry = runGuardStep(gateScript, {
      EVENT_NAME: "workflow_dispatch",
      DRY_RUN_RAW: "true",
      VAR_MCP_REF: varSha,
      DEFAULT_MCP_REF: defaultSha,
      MCP_REF: drySha,
    });
    expect(gDry.exitCode).toBe(0);
    expect(gDry.githubOutput.trim()).toBe(`ref=${drySha}`);

    // 4. Production mcp_ref overrides rejected in both build and gate
    for (const script of [buildScript, gateScript]) {
      expect(
        runGuardStep(script, {
          EVENT_NAME: "workflow_dispatch",
          DRY_RUN_RAW: "false",
          VAR_MCP_REF: "",
          DEFAULT_MCP_REF: defaultSha,
          MCP_REF: drySha,
        }).exitCode,
      ).not.toBe(0);
      expect(
        runGuardStep(script, {
          EVENT_NAME: "schedule",
          DRY_RUN_RAW: "",
          VAR_MCP_REF: "",
          DEFAULT_MCP_REF: defaultSha,
          MCP_REF: drySha,
        }).exitCode,
      ).not.toBe(0);

      // Multiline & workflow-command injection payload rejected without emitting injected command
      const inj = runGuardStep(script, {
        EVENT_NAME: "workflow_dispatch",
        DRY_RUN_RAW: "true",
        VAR_MCP_REF: `${defaultSha}\n::warning::injected`,
        DEFAULT_MCP_REF: defaultSha,
        MCP_REF: "",
      });
      expect(inj.exitCode).not.toBe(0);
      expect(inj.stdout).not.toContain("::warning::injected");

      // Uppercase / short SHA rejected
      expect(
        runGuardStep(script, {
          EVENT_NAME: "schedule",
          DRY_RUN_RAW: "",
          VAR_MCP_REF: "A".repeat(40),
          DEFAULT_MCP_REF: defaultSha,
          MCP_REF: "",
        }).exitCode,
      ).not.toBe(0);
    }

    // 5. Publish authorization Bash guard
    const validSchedulePublish = {
      EVENT_NAME: "schedule",
      REF: "refs/heads/main",
      DRY_RUN_RAW: "",
      MCP_REF_RAW: "",
      VAR_MCP_REF: varSha,
      DEFAULT_MCP_REF: defaultSha,
      GATE_MCP_REF: varSha,
      BUILD_RESULT: "success",
      BUILD_STATUS: "built",
      BASELINE_TAG: "reading-initial_12641590-7_main_12641590-7-r1",
      GATE_RESULT: "success",
      REGISTER: "",
      REVISION: "",
      APPROVAL_FILE: "",
      APPROVAL_SHA256: "",
    };
    expect(runGuardStep(publishScript, validSchedulePublish).exitCode).toBe(0);

    // Rejects mismatched GATE_MCP_REF, case-mismatched REF, cold start, or any waiver/input on schedule
    const forbiddenPublishCases: Array<[string, Record<string, string>]> = [
      ["mismatched GATE_MCP_REF", { ...validSchedulePublish, GATE_MCP_REF: defaultSha }],
      ["case-mismatched refs/heads/MAIN", { ...validSchedulePublish, REF: "refs/heads/MAIN" }],
      ["schedule cold start (empty baseline)", { ...validSchedulePublish, BASELINE_TAG: "" }],
      ["schedule with revision", { ...validSchedulePublish, REVISION: "2" }],
      ["schedule with approval_file", { ...validSchedulePublish, APPROVAL_FILE: "r1-to-r2.json" }],
      ["schedule with approval_sha256", { ...validSchedulePublish, APPROVAL_SHA256: "a".repeat(64) }],
      ["schedule with register_baseline", { ...validSchedulePublish, REGISTER: "true" }],
      ["schedule with mcp_ref", { ...validSchedulePublish, MCP_REF_RAW: drySha }],
      ["manual with dry_run=true", { ...validSchedulePublish, EVENT_NAME: "workflow_dispatch", DRY_RUN_RAW: "true" }],
      ["failed gate", { ...validSchedulePublish, GATE_RESULT: "failure" }],
      ["unexpected event push", { ...validSchedulePublish, EVENT_NAME: "push" }],
    ];
    for (const [label, env] of forbiddenPublishCases) {
      expect(runGuardStep(publishScript, env).exitCode, `expected rejection for ${label}`).not.toBe(0);
    }

    // Explicit manual publish succeeds (including cold start with empty baseline)
    expect(
      runGuardStep(publishScript, {
        ...validSchedulePublish,
        EVENT_NAME: "workflow_dispatch",
        DRY_RUN_RAW: "false",
        BASELINE_TAG: "",
        REGISTER: "true",
      }).exitCode,
    ).toBe(0);
  });

  const baseAuthorized: GhaContext = {
    github: {
      event_name: "workflow_dispatch",
      ref: "refs/heads/main",
      event: { inputs: { dry_run: "false", mcp_ref: "" } },
    },
    inputs: { dry_run: false, mcp_ref: "" },
    needs: {
      build: {
        result: "success",
        outputs: { status: "built", baseline_tag: "reading-initial_12641590-7_main_12641590-7-r1" },
      },
      gate: { result: "success" },
    },
  };

  const cases: Array<[string, GhaContext, boolean]> = [
    [
      "schedule clean new version (built + baseline_tag + gate success + null dry_run)",
      {
        ...baseAuthorized,
        github: { event_name: "schedule", ref: "refs/heads/main", event: { inputs: {} } },
        inputs: { dry_run: null },
      },
      true,
    ],
    [
      "schedule cold start without baseline_tag is never auto-published",
      {
        ...baseAuthorized,
        github: { event_name: "schedule", ref: "refs/heads/main", event: { inputs: {} } },
        inputs: { dry_run: null },
        needs: {
          build: { result: "success", outputs: { status: "built", baseline_tag: "" } },
          gate: { result: "success" },
        },
      },
      false,
    ],
    [
      "schedule on non-main ref is rejected",
      {
        ...baseAuthorized,
        github: { event_name: "schedule", ref: "refs/heads/dev", event: { inputs: {} } },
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
          build: {
            result: "success",
            outputs: { status: "up_to_date", baseline_tag: "reading-initial_12641590-7_main_12641590-7-r1" },
          },
          gate: { result: "skipped" },
        },
      },
      false,
    ],
    [
      "schedule same-version drift is stopped",
      {
        ...baseAuthorized,
        github: { event_name: "schedule", ref: "refs/heads/main", event: { inputs: {} } },
        inputs: { dry_run: null },
        needs: {
          build: {
            result: "failure",
            outputs: { status: "drift", baseline_tag: "reading-initial_12641590-7_main_12641590-7-r1" },
          },
          gate: { result: "skipped" },
        },
      },
      false,
    ],
    [
      "schedule gate failure is stopped",
      {
        ...baseAuthorized,
        github: { event_name: "schedule", ref: "refs/heads/main", event: { inputs: {} } },
        inputs: { dry_run: null },
        needs: { ...baseAuthorized.needs, gate: { result: "failure" } },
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
    [
      "explicit authorized manual cold-start publish (empty baseline_tag)",
      {
        ...baseAuthorized,
        needs: {
          build: { result: "success", outputs: { status: "built", baseline_tag: "" } },
          gate: { result: "success" },
        },
      },
      true,
    ],
  ];

  for (const [name, ctx, expected] of cases) {
    test(`trigger matrix: ${name}`, () => {
      expect(evaluatePublishCondition(publishIf, ctx)).toBe(expected);
    });
  }
});

describe("data-pipeline.yml legacy schedule pause", () => {
  const parsed = Bun.YAML.parse(readFileSync(DATA_WORKFLOW_PATH, "utf8")) as ParsedWorkflow;

  test("retains workflow_dispatch and removes automatic schedule trigger", () => {
    expect(Object.keys(parsed.on ?? {})).toEqual(["workflow_dispatch"]);
  });
});
