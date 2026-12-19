/**
 * Publish a built snapshot.
 *
 * Nothing becomes public on trust. The package is verified again, judged
 * against the published baseline, uploaded as a draft, exposed only as a
 * prerelease — which consumers ignore — so it can be downloaded anonymously
 * and verified a second time, and only then marked as a regular release.
 * A snapshot release is never marked Latest.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGh } from "../github.js";
import { loadBaseline, type Baseline, type Published } from "./baseline.js";
import {
  READING_ASSETS,
  READING_COUNT_TABLES,
  READING_COVERAGE_MAX_BYTES,
  READING_COVERAGE_NAME,
  READING_GZIP_MAX_BYTES,
  READING_GZIP_NAME,
  READING_LANGUAGES,
  READING_MANIFEST_NAME,
  compareResVersion,
  parseCoverage,
  readingTagFor,
  readingVersions,
  type ReadingCoverage,
  type ReadingManifest,
} from "./contract.js";
import { downloadAnonymous } from "./download.js";
import { computeRegressions, type DiffReport } from "./diff.js";
import { verifyPackage } from "./verify.js";

export type PublicationKind = "first" | "new-version" | "revision";

/** Why a package that does not name its commit can never be published. */
const NO_COMMIT_REASON = "the package records no producer commit (built from a dirty tree); " +
  "rebuild from a clean tree so the tag can point at the build";

export type Verdict =
  | { ok: true; tag: string; kind: PublicationKind }
  | { ok: false; reason: string };

/**
 * Decide whether a package may be published under its own tag.
 *
 * - No baseline: the first publication must be registered explicitly and be `r1`.
 * - A newer resource version: revision `1`.
 * - The same resource version: only with a higher revision named explicitly,
 *   and never for content that is already published.
 * - An older resource version than the baseline: never.
 * - A package that does not name the commit it was built from: never, because
 *   the tag would land on the default branch head.
 */
export function judgePublication(
  manifest: ReadingManifest,
  newest: Published | null,
  explicitRevision: number | undefined,
  registerBaseline: boolean,
): Verdict {
  if (!manifest.producer.commit) {
    return { ok: false, reason: NO_COMMIT_REASON };
  }
  const versions = readingVersions(manifest);
  const tag = readingTagFor(manifest);
  if (!newest) {
    if (!registerBaseline) {
      return { ok: false, reason: "no snapshot is published yet; pass --register-baseline for the first one" };
    }
    if (manifest.revision !== 1) {
      return { ok: false, reason: "the first publication must be revision 1" };
    }
    return { ok: true, tag, kind: "first" };
  }
  if (registerBaseline) {
    return {
      ok: false,
      reason: `cannot use --register-baseline once a published snapshot exists (${newest.tag})`,
    };
  }
  // Positive when the candidate is newer than what was published.
  const order = compareResVersion(versions.res, newest.res);
  if (order === null) {
    return {
      ok: false,
      reason: `cannot order resource versions ${newest.res} and ${versions.res}`,
    };
  }
  if (order < 0) {
    return {
      ok: false,
      reason: `resource version ${versions.res} is older than the published ${newest.res}`,
    };
  }
  if (order > 0) {
    if (manifest.revision !== 1) {
      return { ok: false, reason: "a new resource version starts at revision 1" };
    }
    return { ok: true, tag, kind: "new-version" };
  }
  if (manifest.inputs.selected === newest.manifest.inputs.selected && manifest.rules === newest.manifest.rules) {
    return { ok: false, reason: `identical content is already published as ${newest.tag}` };
  }
  if (explicitRevision === undefined) {
    return {
      ok: false,
      reason: `resource version ${newest.res} is already published as ${newest.tag}; ` +
        "confirm the difference and name the higher revision with --revision",
    };
  }
  if (explicitRevision !== manifest.revision || manifest.revision <= newest.revision) {
    return {
      ok: false,
      reason: `revision must exceed the published r${newest.revision}; the package records r${manifest.revision}`,
    };
  }
  return { ok: true, tag, kind: "revision" };
}

export function renderReleaseNotes(manifest: ReadingManifest, coverage: ReadingCoverage): string {
  const versions = readingVersions(manifest);
  const counts = coverage.counts;
  const locales = coverage.locales.map((l) => `${l.lang} ${l.n}`).join("、");
  return [
    `## 文本快照 ${versions.res} · r${manifest.revision}`,
    "",
    "| 项目 | 值 |",
    "| --- | --- |",
    `| 客户端版本 | ${versions.launcher} |`,
    `| 资源版本 | \`${versions.res}\` |`,
    `| 库格式 | \`${manifest.schema}\` · 规则 r${manifest.rules} |`,
    `| 代际 snapshot | \`${manifest.snapshot}\` |`,
    `| 选中输入 | \`${manifest.inputs.selected}\` |`,
    `| 生成程序 | ${manifest.producer.name} ${manifest.producer.version}` +
      (manifest.producer.commit ? ` (\`${manifest.producer.commit.slice(0, 12)}\`)` : "") + " |",
    "",
    "### 收录",
    `- 任务 ${counts.missions}、对话图 ${counts.graph}、演出轨 ${counts.tracks}、通讯 ${counts.sns}`,
    `- 来源记录 ${counts.origin}；正文 ${counts.words} 条（${locales}）`,
    "",
    "### 附件",
    `- \`${READING_MANIFEST_NAME}\`（清单）`,
    `- \`${READING_COVERAGE_NAME}\`（${manifest.coverage.bytes} 字节，SHA-256 \`${manifest.coverage.sha256}\`）`,
    `- \`${READING_GZIP_NAME}\`（${manifest.gzip.bytes} 字节，SHA-256 \`${manifest.gzip.sha256}\`）`,
    `- 解压后数据库 ${manifest.database.bytes} 字节，SHA-256 \`${manifest.database.sha256}\``,
    "",
    "消费端按资源版本与修订选择快照，本 Release 不标记为 Latest。发现、校验与修订规则见仓库 `docs/reading-contract.md`。",
    "",
    "> 快照所含游戏文本版权归上海鹰角网络科技有限公司（Hypergryph）及/或其关联方所有，仅供非商业同人创作与社区工具使用。",
  ].join("\n");
}

export interface PublishOptions {
  /** Directory holding exactly the three assets. */
  dir: string;
  repo: string;
  execute: boolean;
  /** Revision named by the operator; required for a higher revision. */
  revision?: number;
  registerBaseline: boolean;
  /** Build report of the package. Defaults to `<dir>.report.json`. */
  report?: string;
  /** Consumer acceptance JSON report to bind against the candidate and baseline. */
  acceptanceReport?: string;
  /** Producer cross-generation diff JSON report to enforce against regressions. */
  diffReport?: string;
  /** Reviewed approval JSON (`efdp-reading-approval/1`) authorizing exact diff regressions. */
  approval?: string;
  /** Published baseline, for callers that already hold one. Read from the repository otherwise. */
  baseline?: Baseline;
  /**
   * Test seam for the execute path: the gh runner and the anonymous
   * downloader, replaced by fakes so the publication flow can run without a
   * network. Defaults to the real ones.
   */
  gh?: { run: typeof runGh };
  download?: typeof downloadAnonymous;
}

export interface PublishReport {
  schema: "efdp-reading-publish/1";
  execute: boolean;
  dir: string;
  repo: string;
  tag: string;
  kind: PublicationKind;
  snapshot: string;
  baseline: string | null;
  steps: string[];
  publishedAt: string | null;
}

const LIMITS: Record<(typeof READING_ASSETS)[number], number> = {
  [READING_MANIFEST_NAME]: READING_COVERAGE_MAX_BYTES,
  [READING_COVERAGE_NAME]: READING_COVERAGE_MAX_BYTES,
  [READING_GZIP_NAME]: READING_GZIP_MAX_BYTES,
};

/** Attempts allowed per existence probe before the attempt fails loudly. */
const PROBE_ATTEMPTS = 3;

/** Attempts allowed for the final confirmation read, like the probes. */
const CONFIRM_ATTEMPTS = 3;
/** Pause between confirmation attempts, in milliseconds. */
const CONFIRM_PAUSE_MS = 500;

/** A release as the authenticated API reports it. */
interface ReleaseState {
  draft: boolean;
  prerelease: boolean;
  /** The API's `make_latest`: `"true"`, `"false"` or `"legacy"`; null when absent. */
  latest: string | null;
  assets: Array<{ name: string; size: number }>;
}

/** The two flags a draft-aware gh read reports for a release. */
interface ReleaseFlags {
  draft: boolean;
  prerelease: boolean;
}

/** The exact command that removes a leftover draft and its tag. */
const deleteCommand = (tag: string, repo: string) =>
  `gh release delete ${tag} --repo ${repo} --yes --cleanup-tag`;

/** Whether a gh answer explicitly names its target as missing. */
function isNotFound(error: unknown): boolean {
  return /not found/i.test(error instanceof Error ? error.message : String(error));
}

/**
 * Read a release's flags with `gh release view`. This is the lookup that sees
 * drafts: the by-tag REST call answers published releases only, while gh falls
 * back to listing releases (which includes drafts for push access) and
 * matching the tag name. A cleanup therefore reads its evidence here.
 */
async function readReleaseFlags(gh: { run: typeof runGh }, repo: string, tag: string): Promise<ReleaseFlags> {
  const payload = JSON.parse(
    await gh.run(["release", "view", tag, "--repo", repo, "--json", "isDraft,isPrerelease"]),
  ) as { isDraft?: unknown; isPrerelease?: unknown };
  return { draft: payload.isDraft === true, prerelease: payload.isPrerelease === true };
}

/**
 * Read a release's flags and assets through the authenticated by-tag REST
 * call. That call answers published releases only, which is exactly right for
 * the final confirmation: the release was just made public, and this payload
 * is where `make_latest` and the asset sizes live.
 */
async function readPublishedRelease(gh: { run: typeof runGh }, repo: string, tag: string): Promise<ReleaseState> {
  const payload = JSON.parse(
    await gh.run(["api", `repos/${repo}/releases/tags/${tag}`]),
  ) as Partial<Omit<ReleaseState, "latest">> & { make_latest?: unknown };
  return {
    draft: payload.draft === true,
    prerelease: payload.prerelease === true,
    latest: typeof payload.make_latest === "string" ? payload.make_latest : null,
    assets: Array.isArray(payload.assets) ? payload.assets : [],
  };
}

/**
 * Throw unless a probe answers, within bounded attempts, that the release or
 * tag is absent. An explicit "not found" is absence; any other failure is an
 * unknown state: it is retried, and then fails the attempt. Absence is never
 * inferred from an error, so nothing downstream can act as if a release that
 * was never proven absent did not exist. When the target exists, `classify`
 * may add a precise note about what is sitting there.
 */
async function assertFree(
  gh: { run: typeof runGh },
  args: string[],
  subject: string,
  classify?: () => Promise<string>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await gh.run(args);
    } catch (error) {
      if (isNotFound(error)) return;
      if (attempt >= PROBE_ATTEMPTS) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `cannot confirm that ${subject} is free after ${PROBE_ATTEMPTS} attempts; ` +
            `refusing to publish over an unknown state (${reason})`,
        );
      }
      continue;
    }
    let note = "";
    if (classify) {
      try {
        note = ` ${await classify()}`;
      } catch {
        // The plain refusal is already safe.
      }
    }
    throw new Error(`${subject} already exists; a tag is never overwritten${note}`);
  }
}

/** Describe what a failed publication leaves behind, from the verified state. */
function leftoverNote(
  tag: string,
  repo: string,
  created: boolean,
  state: ReleaseFlags | null | undefined,
): string {
  const remove = deleteCommand(tag, repo);
  if (state === undefined) {
    // The draft-aware lookup itself could not be answered, so what is there
    // is unknown; never claim the repository is clean on that basis.
    return created
      ? `a draft this run created may be left in the repository; check it and, ` +
          `if it is there, remove it with "${remove}"`
      : `the state of ${tag} could not be read; check whether a release is ` +
          `left and remove it with "${remove}"`;
  }
  if (state === null) {
    // `gh release view` sees drafts too, so null means nothing is visible.
    return `no release or draft ${tag} is visible to this account; nothing is left behind`;
  }
  const kind = state.draft ? "draft release" : state.prerelease ? "prerelease" : "regular release";
  return created
    ? state.prerelease
      ? `the prerelease ${tag} this run exposed stays; consumers that follow the ` +
          `discovery rules ignore it; remove it with "${remove}" before retrying`
      : `the ${kind} ${tag} stays; only a release still in draft state is removed`
    : state.draft
      // Unreachable in a normal run: the probes proved the tag free right
      // before the create call, so a draft now would already be owned. Kept
      // attribution-neutral for the race in which something else created it.
      ? `a draft ${tag} exists; it may be this run's if the create call failed ` +
          `midway, or an earlier run's leftover; remove it with "${remove}"`
      : `the ${kind} ${tag} predates this run and stays untouched`;
}

const HEX64 = /^[0-9a-f]{64}$/;

interface ApprovalRecord {
  schema: "efdp-reading-approval/1";
  reason: string;
  baselineSnapshot: string;
  baselineDatabaseSha256: string;
  candidateSnapshot: string;
  candidateDatabaseSha256: string;
  approvedChanges: string[];
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isCountPair(value: unknown): value is { baseline: number; candidate: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const pair = value as { baseline?: unknown; candidate?: unknown };
  return isNonNegInt(pair.baseline) && isNonNegInt(pair.candidate);
}

function validateSetDiff(value: unknown, label: string, diffPath: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`diff report ${diffPath} has malformed ${label} section`);
  }
  const d = value as {
    counts?: { added?: unknown; removed?: unknown; changed?: unknown };
    added?: unknown;
    removed?: unknown;
    changed?: unknown;
  };
  if (
    !d.counts ||
    typeof d.counts !== "object" ||
    !isNonNegInt(d.counts.added) ||
    !isNonNegInt(d.counts.removed) ||
    !isNonNegInt(d.counts.changed) ||
    !Array.isArray(d.added) ||
    !Array.isArray(d.removed) ||
    !Array.isArray(d.changed) ||
    d.added.some((x) => typeof x !== "string") ||
    d.removed.some((x) => typeof x !== "string") ||
    d.changed.some((x) => typeof x !== "string") ||
    d.added.length > d.counts.added ||
    d.removed.length > d.counts.removed ||
    d.changed.length > d.counts.changed ||
    (d.counts.removed > 0 && d.removed.length === 0)
  ) {
    throw new Error(`diff report ${diffPath} has malformed ${label} set-diff structure`);
  }
}

function validateLevelsSide(value: unknown): boolean {
  if (value === null) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const side = value as { evidence?: unknown; flows?: unknown };
  return isNonNegInt(side.evidence) && isNonNegInt(side.flows);
}

function loadApprovalRecordFromBytes(path: string, bytes: Buffer): ApprovalRecord {
  const a = JSON.parse(bytes.toString("utf8")) as Partial<ApprovalRecord>;
  if (
    !a ||
    typeof a !== "object" ||
    Array.isArray(a) ||
    a.schema !== "efdp-reading-approval/1" ||
    typeof a.reason !== "string" ||
    !a.reason.trim() ||
    typeof a.baselineSnapshot !== "string" ||
    !HEX64.test(a.baselineSnapshot) ||
    typeof a.baselineDatabaseSha256 !== "string" ||
    !HEX64.test(a.baselineDatabaseSha256) ||
    typeof a.candidateSnapshot !== "string" ||
    !HEX64.test(a.candidateSnapshot) ||
    typeof a.candidateDatabaseSha256 !== "string" ||
    !HEX64.test(a.candidateDatabaseSha256) ||
    !Array.isArray(a.approvedChanges) ||
    a.approvedChanges.length === 0 ||
    a.approvedChanges.some((c) => typeof c !== "string" || !c.trim() || c.includes("*"))
  ) {
    throw new Error(`approval record ${path} is malformed or contains wildcard waivers`);
  }
  return a as ApprovalRecord;
}

function validateApprovalIdentity(
  approvalPath: string,
  manifest: ReadingManifest,
  baselineSnapshot: string | null,
  baselineDatabaseSha256: string | null,
): { approval: ApprovalRecord; sha256: string } {
  const bytes = readFileSync(approvalPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const approval = loadApprovalRecordFromBytes(approvalPath, bytes);
  if (
    baselineSnapshot === null ||
    baselineDatabaseSha256 === null ||
    approval.baselineSnapshot !== baselineSnapshot ||
    approval.baselineDatabaseSha256 !== baselineDatabaseSha256 ||
    approval.candidateSnapshot !== manifest.snapshot ||
    approval.candidateDatabaseSha256 !== manifest.database.sha256
  ) {
    throw new Error(`approval record ${approvalPath} does not match the compared generation identities`);
  }
  return { approval, sha256 };
}

function verifyAcceptanceBinding(
  acceptancePath: string,
  manifest: ReadingManifest,
  manifestBytes: Buffer,
  baselineSnapshot: string | null,
  baselineDatabaseSha256: string | null,
  approvalPath?: string,
): void {
  const report = JSON.parse(readFileSync(acceptancePath, "utf8")) as {
    ok?: unknown;
    package?: {
      snapshot?: unknown;
      databaseSha256?: unknown;
      gzipSha256?: unknown;
      coverageSha256?: unknown;
      manifestSha256?: unknown;
    };
    baseline?: {
      strictBaseline?: unknown;
      baselineSnapshot?: unknown;
      baselineDatabaseSha256?: unknown;
      approval?: unknown;
      approvalSha256?: unknown;
      notes?: unknown;
    };
  };
  if (report.ok !== true) {
    throw new Error(`acceptance report ${acceptancePath} did not pass (ok !== true)`);
  }
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  const pkg = report.package;
  if (
    !pkg ||
    pkg.snapshot !== manifest.snapshot ||
    pkg.databaseSha256 !== manifest.database.sha256 ||
    pkg.gzipSha256 !== manifest.gzip.sha256 ||
    pkg.coverageSha256 !== manifest.coverage.sha256 ||
    pkg.manifestSha256 !== manifestSha256
  ) {
    throw new Error(
      `acceptance report ${acceptancePath} does not match the candidate package digests (asset may have changed after gating)`,
    );
  }
  if (baselineSnapshot !== null) {
    if (report.baseline?.baselineSnapshot !== baselineSnapshot) {
      throw new Error(
        `acceptance report ${acceptancePath} was gated against baseline ${String(report.baseline?.baselineSnapshot)}, not current baseline ${baselineSnapshot}`,
      );
    }
    if (
      report.baseline?.strictBaseline !== undefined &&
      report.baseline.strictBaseline !== true
    ) {
      throw new Error(
        `acceptance report ${acceptancePath} was not gated in strict baseline mode`,
      );
    }
    if (
      baselineDatabaseSha256 !== null &&
      report.baseline?.baselineDatabaseSha256 !== undefined &&
      report.baseline.baselineDatabaseSha256 !== baselineDatabaseSha256
    ) {
      throw new Error(
        `acceptance report ${acceptancePath} baseline database digest mismatch (expected ${baselineDatabaseSha256})`,
      );
    }
  }
  const hasApprovedNotes =
    Array.isArray(report.baseline?.notes) &&
    report.baseline.notes.some((n) => typeof n === "string" && n.includes("[approved]"));
  const hasLegacyApproval =
    typeof report.baseline?.approval === "string" && report.baseline.approval.trim().length > 0;
  const hasApprovalDigest =
    typeof report.baseline?.approvalSha256 === "string" &&
    report.baseline.approvalSha256.length > 0;

  if (approvalPath) {
    // Always validate schema, wildcard ban, and 4-way generation identity even
    // when producer diff is clean (consumer-only waivers).
    const { sha256: expectedApprovalSha } = validateApprovalIdentity(
      approvalPath,
      manifest,
      baselineSnapshot,
      baselineDatabaseSha256,
    );
    if (report.baseline?.strictBaseline !== true) {
      throw new Error(
        `acceptance report ${acceptancePath} must run in strict baseline mode when using --approval`,
      );
    }
    if (
      baselineDatabaseSha256 !== null &&
      report.baseline?.baselineDatabaseSha256 !== baselineDatabaseSha256
    ) {
      throw new Error(
        `acceptance report ${acceptancePath} must record matching baselineDatabaseSha256 when using --approval`,
      );
    }
    if (report.baseline?.approvalSha256 !== expectedApprovalSha) {
      throw new Error(
        `acceptance report ${acceptancePath} approval digest does not match ${approvalPath} (both gate and publish must verify the same approval file)`,
      );
    }
  } else if (hasApprovalDigest || hasLegacyApproval || hasApprovedNotes) {
    throw new Error(
      `acceptance report ${acceptancePath} relied on an approval waiver, but publish received no --approval`,
    );
  }
}

function verifyDiffBinding(
  diffPath: string,
  manifest: ReadingManifest,
  coverage: ReadingCoverage,
  baselineSnapshot: string,
  baselineDatabaseSha256: string,
  approvalPath?: string,
): void {
  const diff = JSON.parse(readFileSync(diffPath, "utf8")) as {
    schema?: unknown;
    candidate?: {
      snapshot?: unknown;
      databaseSha256?: unknown;
      gzipSha256?: unknown;
      coverageSha256?: unknown;
    };
    baseline?: {
      snapshot?: unknown;
      databaseSha256?: unknown;
      gzipSha256?: unknown;
      coverageSha256?: unknown;
    };
    tables?: Record<string, unknown>;
    words?: unknown;
    origins?: { byKind?: unknown; sources?: unknown };
    missions?: unknown;
    links?: unknown;
    sns?: unknown;
    graph?: unknown;
    tracks?: unknown;
    resources?: unknown;
    levels?: { baseline?: unknown; candidate?: unknown };
    structural?: {
      originScenes?: unknown;
      originDanglingKeys?: unknown;
      originBlankedActors?: unknown;
      linksRemoved?: { count?: unknown; sample?: unknown };
      contentDrops?: unknown;
    };
    regressions?: unknown;
  };
  if (diff.schema !== "efdp-reading-diff/1") {
    throw new Error(`diff report ${diffPath} has unexpected schema ${String(diff.schema)}`);
  }
  if (
    diff.candidate?.snapshot !== manifest.snapshot ||
    diff.candidate?.databaseSha256 !== manifest.database.sha256 ||
    diff.candidate?.gzipSha256 !== manifest.gzip.sha256 ||
    diff.candidate?.coverageSha256 !== manifest.coverage.sha256
  ) {
    throw new Error(
      `diff report ${diffPath} candidate identity/digest mismatch (expected ${manifest.snapshot} / ${manifest.database.sha256})`,
    );
  }
  if (
    diff.baseline?.snapshot !== baselineSnapshot ||
    diff.baseline?.databaseSha256 !== baselineDatabaseSha256
  ) {
    throw new Error(
      `diff report ${diffPath} baseline identity/digest mismatch (expected ${baselineSnapshot} / ${baselineDatabaseSha256})`,
    );
  }
  if (!Array.isArray(diff.regressions)) {
    throw new Error(`diff report ${diffPath} is missing regressions array`);
  }
  if (diff.regressions.some((r) => typeof r !== "string" || !r.trim())) {
    throw new Error(`diff report ${diffPath} contains malformed regression entry`);
  }
  const reported = diff.regressions as string[];
  // Fail closed unless all structured diff sections are present and well-formed
  // so a stripped or forged diff report cannot bypass deterministic recomputation.
  const requiredSections = [
    "tables",
    "words",
    "origins",
    "missions",
    "links",
    "sns",
    "graph",
    "tracks",
    "resources",
    "levels",
    "structural",
  ] as const;
  const missingSections = requiredSections.filter((k) => !(k in diff));
  if (missingSections.length > 0) {
    throw new Error(
      `diff report ${diffPath} is missing structured section(s): ${missingSections.join(", ")}`,
    );
  }
  if (!diff.tables || typeof diff.tables !== "object" || Array.isArray(diff.tables)) {
    throw new Error(`diff report ${diffPath} has malformed tables section`);
  }
  const tablesMap = diff.tables as Record<string, unknown>;
  for (const t of [...READING_COUNT_TABLES, "links", "script"] as const) {
    if (!isCountPair(tablesMap[t])) {
      throw new Error(`diff report ${diffPath} is missing valid tables.${t} counts`);
    }
  }
  for (const t of READING_COUNT_TABLES) {
    const pair = tablesMap[t] as { baseline: number; candidate: number };
    if (pair.candidate !== coverage.counts[t]) {
      throw new Error(
        `diff report ${diffPath} tables.${t}.candidate (${pair.candidate}) disagrees with verified coverage (${coverage.counts[t]})`,
      );
    }
  }
  const words = diff.words;
  const coverageLocaleCounts = new Map(coverage.locales.map((l) => [l.lang, l.n]));
  const seenLangs = new Set<string>();
  let wordsBaseSum = 0;
  let wordsCandSum = 0;
  if (
    !Array.isArray(words) ||
    words.length === 0 ||
    words.some((w) => {
      if (!w || typeof w !== "object" || Array.isArray(w)) return true;
      const entry = w as {
        lang?: unknown;
        baseline?: unknown;
        candidate?: unknown;
        added?: unknown;
        removed?: unknown;
        changed?: unknown;
        blanked?: unknown;
        blankedKeys?: unknown;
      };
      if (typeof entry.lang !== "string" || !entry.lang.trim() || seenLangs.has(entry.lang)) {
        return true;
      }
      seenLangs.add(entry.lang);
      if (
        !isNonNegInt(entry.baseline) ||
        !isNonNegInt(entry.candidate) ||
        !isNonNegInt(entry.added) ||
        !isNonNegInt(entry.removed) ||
        !isNonNegInt(entry.changed) ||
        !isNonNegInt(entry.blanked) ||
        !Array.isArray(entry.blankedKeys) ||
        entry.blankedKeys.some((k) => typeof k !== "string") ||
        entry.blankedKeys.length > entry.blanked
      ) {
        return true;
      }
      if (entry.removed > entry.baseline) return true;
      const surviving = entry.baseline - entry.removed;
      if (surviving + entry.added !== entry.candidate) return true;
      if (entry.changed > surviving || entry.blanked > surviving) return true;
      const covCount = coverageLocaleCounts.get(entry.lang) ?? 0;
      if (entry.candidate !== covCount) return true;
      wordsBaseSum += entry.baseline;
      wordsCandSum += entry.candidate;
      return false;
    })
  ) {
    throw new Error(
      `diff report ${diffPath} has malformed or inconsistent words section (valid arithmetic and coverage parity required)`,
    );
  }
  const missingLangs = READING_LANGUAGES.filter((l) => !seenLangs.has(l));
  if (missingLangs.length > 0) {
    throw new Error(
      `diff report ${diffPath} words section is missing required language(s): ${missingLangs.join(", ")}`,
    );
  }
  for (const [lang, count] of coverageLocaleCounts) {
    if (count > 0 && !seenLangs.has(lang)) {
      throw new Error(`diff report ${diffPath} words section omitted coverage locale ${lang}`);
    }
  }
  const wordsTable = tablesMap["words"] as { baseline: number; candidate: number };
  if (wordsBaseSum !== wordsTable.baseline || wordsCandSum !== wordsTable.candidate) {
    throw new Error(
      `diff report ${diffPath} words totals (${wordsBaseSum}→${wordsCandSum}) do not reconcile with tables.words (${wordsTable.baseline}→${wordsTable.candidate})`,
    );
  }
  if (
    !diff.origins ||
    typeof diff.origins !== "object" ||
    Array.isArray(diff.origins) ||
    !diff.origins.byKind ||
    typeof diff.origins.byKind !== "object" ||
    Array.isArray(diff.origins.byKind)
  ) {
    throw new Error(`diff report ${diffPath} has malformed origins section`);
  }
  const byKindEntries = Object.entries(diff.origins.byKind as Record<string, unknown>);
  if (byKindEntries.length === 0 || byKindEntries.some(([, v]) => !isCountPair(v))) {
    throw new Error(`diff report ${diffPath} has malformed origins.byKind counts`);
  }
  const originTable = tablesMap["origin"] as { baseline: number; candidate: number };
  let byKindBaseSum = 0;
  let byKindCandSum = 0;
  for (const [, v] of byKindEntries) {
    const pair = v as { baseline: number; candidate: number };
    byKindBaseSum += pair.baseline;
    byKindCandSum += pair.candidate;
  }
  if (byKindBaseSum !== originTable.baseline || byKindCandSum !== originTable.candidate) {
    throw new Error(
      `diff report ${diffPath} origins.byKind totals (${byKindBaseSum}→${byKindCandSum}) do not reconcile with tables.origin (${originTable.baseline}→${originTable.candidate})`,
    );
  }
  validateSetDiff(diff.origins.sources, "origins.sources", diffPath);
  for (const table of ["missions", "sns", "graph", "tracks", "resources"] as const) {
    validateSetDiff(diff[table], table, diffPath);
    const setCounts = (diff[table] as { counts: { added: number; removed: number; changed: number } }).counts;
    const tPair = tablesMap[table] as { baseline: number; candidate: number };
    const surviving = tPair.baseline - setCounts.removed;
    if (
      setCounts.removed > tPair.baseline ||
      surviving + setCounts.added !== tPair.candidate ||
      setCounts.changed > surviving
    ) {
      throw new Error(
        `diff report ${diffPath} ${table} set counts do not reconcile with tables.${table}`,
      );
    }
  }
  if (!isCountPair(diff.links)) {
    throw new Error(
      `diff report ${diffPath} has malformed links section (baseline/candidate counts required)`,
    );
  }
  const linksPair = diff.links as { baseline: number; candidate: number };
  const linksTable = tablesMap["links"] as { baseline: number; candidate: number };
  if (linksPair.baseline !== linksTable.baseline || linksPair.candidate !== linksTable.candidate) {
    throw new Error(`diff report ${diffPath} links counts disagree with tables.links`);
  }
  if (
    !diff.levels ||
    typeof diff.levels !== "object" ||
    Array.isArray(diff.levels) ||
    !("baseline" in diff.levels) ||
    !("candidate" in diff.levels) ||
    !validateLevelsSide(diff.levels.baseline) ||
    !validateLevelsSide(diff.levels.candidate)
  ) {
    throw new Error(`diff report ${diffPath} has malformed levels section`);
  }
  const st = diff.structural;
  if (!st || typeof st !== "object" || Array.isArray(st)) {
    throw new Error(`diff report ${diffPath} has malformed structural section`);
  }
  validateSetDiff(st.originScenes, "structural.originScenes", diffPath);
  if (!isCountPair(st.originDanglingKeys)) {
    throw new Error(`diff report ${diffPath} has malformed structural.originDanglingKeys`);
  }
  if (!isNonNegInt(st.originBlankedActors)) {
    throw new Error(`diff report ${diffPath} has malformed structural.originBlankedActors`);
  }
  if (
    !st.linksRemoved ||
    typeof st.linksRemoved !== "object" ||
    Array.isArray(st.linksRemoved) ||
    !isNonNegInt(st.linksRemoved.count) ||
    !Array.isArray(st.linksRemoved.sample) ||
    st.linksRemoved.sample.some((s) => typeof s !== "string") ||
    st.linksRemoved.sample.length > st.linksRemoved.count ||
    (st.linksRemoved.count > 0 && st.linksRemoved.sample.length === 0)
  ) {
    throw new Error(`diff report ${diffPath} has malformed structural.linksRemoved`);
  }
  if (!Array.isArray(st.contentDrops) || st.contentDrops.some((s) => typeof s !== "string" || !s.trim())) {
    throw new Error(`diff report ${diffPath} has malformed structural.contentDrops`);
  }
  const computed = computeRegressions(diff as unknown as Omit<DiffReport, "regressions">);
  const regressions = [...new Set([...reported, ...computed])];
  // Always validate any supplied approval record (schema, wildcard ban, and exact
  // 4-way generation identity) even when the producer diff itself is clean.
  const validatedApproval = approvalPath
    ? validateApprovalIdentity(approvalPath, manifest, baselineSnapshot, baselineDatabaseSha256)
        .approval
    : null;
  if (regressions.length === 0) return;
  if (!validatedApproval) {
    throw new Error(
      `diff report ${diffPath} has ${regressions.length} unapproved regression(s): ${regressions.slice(0, 5).join("; ")}`,
    );
  }
  const allowed = new Set(validatedApproval.approvedChanges);
  const unapproved = regressions.filter((r) => !allowed.has(r));
  if (unapproved.length > 0) {
    throw new Error(
      `unapproved diff regression(s): ${unapproved.slice(0, 5).join("; ")}`,
    );
  }
}

export async function publishReading(options: PublishOptions): Promise<PublishReport> {
  const manifest = await verifyPackage(options.dir);
  const manifestBytes = readFileSync(join(options.dir, READING_MANIFEST_NAME));
  const versions = readingVersions(manifest);
  const coverage = parseCoverage(
    JSON.parse(readFileSync(join(options.dir, READING_COVERAGE_NAME), "utf8")),
  );
  const reportPath = options.report ?? `${options.dir.replace(/\/+$/, "")}.report.json`;
  const steps: string[] = ["verified local package"];
  const gh = options.gh ?? { run: runGh };
  const download = options.download ?? downloadAnonymous;
  if (options.execute) {
    // Only the formal input is publishable, and only with the report of that very build.
    const build = JSON.parse(readFileSync(reportPath, "utf8")) as {
      mode?: string;
      manifest?: { snapshot?: string; database?: { sha256?: string } };
    };
    if (
      build.mode !== "cdn" ||
      build.manifest?.snapshot !== manifest.snapshot ||
      build.manifest?.database?.sha256 !== manifest.database.sha256
    ) {
      throw new Error(
        `only a package built in cdn mode with a matching build report can be published (${reportPath})`,
      );
    }
  }
  // Before anything touches the network: the tag would otherwise land on the
  // default branch head, and the refusal must not depend on the baseline.
  if (!manifest.producer.commit) throw new Error(NO_COMMIT_REASON);
  const baseline = options.baseline ?? (await loadBaseline(options.repo, gh));
  const verdict = judgePublication(manifest, baseline.newest, options.revision, options.registerBaseline);
  if (!verdict.ok) throw new Error(verdict.reason);
  if (options.acceptanceReport) {
    verifyAcceptanceBinding(
      options.acceptanceReport,
      manifest,
      manifestBytes,
      baseline.newest?.manifest.snapshot ?? null,
      baseline.newest?.manifest.database.sha256 ?? null,
      options.approval,
    );
    steps.push("verified acceptance report binding");
  } else if (options.execute) {
    throw new Error(
      baseline.newest
        ? `a published baseline exists (${baseline.newest.tag}); --acceptance is required before publishing`
        : "first publication requires --acceptance before publishing",
    );
  }
  if (baseline.newest && options.diffReport) {
    verifyDiffBinding(
      options.diffReport,
      manifest,
      coverage,
      baseline.newest.manifest.snapshot,
      baseline.newest.manifest.database.sha256,
      options.approval,
    );
    steps.push("verified cross-generation diff report");
  } else if (options.execute && baseline.newest && !options.diffReport) {
    throw new Error(
      `a published baseline exists (${baseline.newest.tag}); --diff is required before publishing`,
    );
  }
  const tag = verdict.tag;
  const summary = {
    schema: "efdp-reading-publish/1" as const,
    dir: options.dir,
    repo: options.repo,
    tag,
    kind: verdict.kind,
    snapshot: manifest.snapshot,
    baseline: baseline.newest?.tag ?? null,
  };
  if (!options.execute) {
    steps.push("dry-run: nothing was created");
    return { ...summary, execute: false, steps, publishedAt: null };
  }
  if (!options.baseline) {
    // Re-check baseline right before writing so a concurrent promotion forces re-validation.
    const latest = await loadBaseline(options.repo, gh);
    if (
      latest.newest?.tag !== baseline.newest?.tag ||
      latest.newest?.manifest.snapshot !== baseline.newest?.manifest.snapshot ||
      latest.newest?.manifest.database.sha256 !== baseline.newest?.manifest.database.sha256
    ) {
      throw new Error(
        `published baseline moved during validation (${baseline.newest?.tag ?? "none"} → ${latest.newest?.tag ?? "none"}); re-run gating`,
      );
    }
  }

  await assertFree(
    gh,
    ["release", "view", tag, "--repo", options.repo],
    `release ${tag}`,
    async () => {
      const flags = await readReleaseFlags(gh, options.repo, tag);
      if (flags.draft) {
        return "— it is a draft this run did not create, probably left by an earlier failed run; " +
          `remove it with "${deleteCommand(tag, options.repo)}" and retry`;
      }
      if (flags.prerelease) {
        return "— it is a prerelease, which consumers that follow the discovery rules ignore; " +
          "check it is not a publication you need, then " +
          `remove it with "${deleteCommand(tag, options.repo)}" and retry`;
      }
      return "";
    },
  );
  await assertFree(gh, ["api", `repos/${options.repo}/git/ref/tags/${tag}`], `tag ${tag}`);
  const assets = READING_ASSETS.map((name) => join(options.dir, name));
  const notes = renderReleaseNotes(manifest, coverage);
  const title = `Endfield Reading Snapshot ${versions.res} r${manifest.revision}`;
  const work = mkdtempSync(join(tmpdir(), "efdp-publish-"));
  // Once the release is public it stays: a later hiccup must not retract it.
  let isPublic = false;
  // Whether this run owns whatever exists under the tag. It is set once both
  // probes have proven the tag free, and before the create call: gh creates
  // the release and then uploads the assets, so it can exit non-zero with the
  // draft already in place — and a release that appears after the probes
  // proved the tag free can only be this run's.
  let created = false;
  try {
    const notesFile = join(work, "notes.md");
    writeFileSync(notesFile, notes, { mode: 0o600 });
    const target = manifest.producer.commit ? ["--target", manifest.producer.commit] : [];
    created = true;
    await gh.run([
      "release", "create", tag, ...assets, "--repo", options.repo, "--title", title,
      "--notes-file", notesFile, "--draft", "--latest=false", ...target,
    ]);
    steps.push("draft release with the three assets");
    await gh.run(["release", "edit", tag, "--repo", options.repo, "--draft=false", "--prerelease", "--latest=false"]);
    steps.push("exposed as a prerelease, which consumers ignore");
    const anonymous = join(work, "anonymous");
    mkdirSync(anonymous, { mode: 0o700 });
    for (const name of READING_ASSETS) {
      await download(
        `https://github.com/${options.repo}/releases/download/${tag}/${name}`,
        join(anonymous, name),
        LIMITS[name],
      );
    }
    steps.push("downloaded again without credentials");
    const again = await verifyPackage(anonymous);
    if (
      again.snapshot !== manifest.snapshot ||
      again.coverage.sha256 !== manifest.coverage.sha256 ||
      again.gzip.sha256 !== manifest.gzip.sha256 ||
      again.database.sha256 !== manifest.database.sha256
    ) {
      throw new Error("the anonymous download is not the package that was uploaded");
    }
    steps.push("anonymous copy verified");
    await gh.run(["release", "edit", tag, "--repo", options.repo, "--prerelease=false", "--latest=false"]);
    isPublic = true;
    steps.push("marked as a regular release, not Latest");
    // The final confirmation reads release metadata through the authenticated
    // gh CLI. An unauthenticated api.github.com call shares the per-IP
    // anonymous quota with every other tenant of the runner's NAT address, so
    // a rate limit there would fail the job after a fully verified
    // publication — and a re-run would stop at "release already exists". The
    // bytes were already proven anonymously against the verified package
    // above; this read only re-checks what that download cannot see: that the
    // public release is neither draft nor prerelease, is not marked Latest
    // (re-checked here because the three `--latest=false` flags are all the
    // rest of that guarantee rests on), and still lists exactly the verified
    // assets, byte sizes included.
    const release = await (async () => {
      // Only this read is retried: it can only answer "the publication is not
      // what it should be", which must keep failing, while a transient read
      // error must not report a fully verified publication as failed — the
      // rerun would refuse with "already exists" and nothing left to do.
      let release: ReleaseState;
      for (let attempt = 1; ; attempt++) {
        try {
          release = await readPublishedRelease(gh, options.repo, tag);
          break;
        } catch (error) {
          if (attempt >= CONFIRM_ATTEMPTS) throw error;
          await new Promise((resolve) => setTimeout(resolve, CONFIRM_PAUSE_MS));
        }
      }
      return release;
    })();
    const expected = READING_ASSETS.map((name) => ({
      name,
      size: statSync(join(options.dir, name)).size,
    }));
    const listed = (a: { name: string; size: number }) => `${a.name} ${a.size}`;
    if (release.draft || release.prerelease) {
      throw new Error(`release ${tag} is public but still marked draft or prerelease`);
    }
    if (release.latest === "true") {
      throw new Error(`release ${tag} is marked Latest; a snapshot release is never Latest`);
    }
    if (
      JSON.stringify(release.assets.map(listed).sort()) !==
      JSON.stringify(expected.map(listed).sort())
    ) {
      throw new Error(`release ${tag} does not carry exactly the three verified assets`);
    }
    steps.push("confirmed as a regular release carrying the verified assets");
    return { ...summary, execute: true, steps, publishedAt: new Date().toISOString() };
  } catch (error) {
    if (!isPublic) {
      const reason = error instanceof Error ? error.message : String(error);
      // What a fresh draft-aware read (`gh release view`, which also sees
      // drafts) says exists right now: null when nothing is there, undefined
      // when the state cannot be read.
      let state: ReleaseFlags | null | undefined;
      try {
        state = await readReleaseFlags(gh, options.repo, tag);
      } catch (readError) {
        state = isNotFound(readError) ? null : undefined;
      }
      // Deletion needs ownership evidence, not the absence of it: only a
      // release this run created, still in the draft state it was uploaded
      // in, may be removed. A release that already existed — its probes may
      // have failed transiently —, one this run already exposed as a
      // prerelease, or a state that cannot be read stays exactly where it is
      // and is reported instead.
      if (created && state?.draft === true && state.prerelease === false) {
        try {
          await gh.run(["release", "delete", tag, "--repo", options.repo, "--yes", "--cleanup-tag"]);
          steps.push("removed the draft release this run created");
        } catch (cleanup) {
          const cleanupReason = cleanup instanceof Error ? cleanup.message : String(cleanup);
          throw new Error(
            `publication failed (${reason}); removing the draft release failed too ` +
              `(${cleanupReason}); the draft release ${tag} and its tag are still in the repository`,
          );
        }
        throw error;
      }
      throw new Error(
        `publication failed (${reason}); nothing was removed: ${leftoverNote(tag, options.repo, created, state)}`,
      );
    }
    throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
