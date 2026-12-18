/**
 * Publish a built snapshot.
 *
 * Nothing becomes public on trust. The package is verified again, judged
 * against the published baseline, uploaded as a draft, exposed only as a
 * prerelease — which consumers ignore — so it can be downloaded anonymously
 * and verified a second time, and only then marked as a regular release.
 * A snapshot release is never marked Latest.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghSucceeds, runGh } from "../github.js";
import { loadBaseline, type Baseline, type Published } from "./baseline.js";
import {
  READING_ASSETS,
  READING_COVERAGE_MAX_BYTES,
  READING_COVERAGE_NAME,
  READING_GZIP_MAX_BYTES,
  READING_GZIP_NAME,
  READING_MANIFEST_NAME,
  compareResVersion,
  parseCoverage,
  readingTagFor,
  readingVersions,
  type ReadingCoverage,
  type ReadingManifest,
} from "./contract.js";
import { downloadAnonymous, fetchJsonAnonymous } from "./download.js";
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
  /** Published baseline, for callers that already hold one. Read from the repository otherwise. */
  baseline?: Baseline;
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

export async function publishReading(options: PublishOptions): Promise<PublishReport> {
  const manifest = await verifyPackage(options.dir);
  const versions = readingVersions(manifest);
  const coverage = parseCoverage(
    JSON.parse(readFileSync(join(options.dir, READING_COVERAGE_NAME), "utf8")),
  );
  const reportPath = options.report ?? `${options.dir.replace(/\/+$/, "")}.report.json`;
  const steps: string[] = ["verified local package"];
  if (options.execute) {
    // Only the formal input is publishable, and only with the report of that very build.
    const build = JSON.parse(readFileSync(reportPath, "utf8")) as {
      mode?: string;
      manifest?: { snapshot?: string };
    };
    if (build.mode !== "cdn" || build.manifest?.snapshot !== manifest.snapshot) {
      throw new Error(
        `only a package built in cdn mode with a matching build report can be published (${reportPath})`,
      );
    }
  }
  // Before anything touches the network: the tag would otherwise land on the
  // default branch head, and the refusal must not depend on the baseline.
  if (!manifest.producer.commit) throw new Error(NO_COMMIT_REASON);
  const baseline = options.baseline ?? (await loadBaseline(options.repo));
  const verdict = judgePublication(manifest, baseline.newest, options.revision, options.registerBaseline);
  if (!verdict.ok) throw new Error(verdict.reason);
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

  if (await ghSucceeds(["release", "view", tag, "--repo", options.repo])) {
    throw new Error(`release ${tag} already exists; a tag is never overwritten`);
  }
  if (await ghSucceeds(["api", `repos/${options.repo}/git/ref/tags/${tag}`])) {
    throw new Error(`tag ${tag} already exists; a tag is never overwritten`);
  }
  const assets = READING_ASSETS.map((name) => join(options.dir, name));
  const notes = renderReleaseNotes(manifest, coverage);
  const title = `Endfield Reading Snapshot ${versions.res} r${manifest.revision}`;
  const work = mkdtempSync(join(tmpdir(), "efdp-publish-"));
  // Once the release is public it stays: a later hiccup must not retract it.
  let isPublic = false;
  try {
    const notesFile = join(work, "notes.md");
    writeFileSync(notesFile, notes, { mode: 0o600 });
    const target = manifest.producer.commit ? ["--target", manifest.producer.commit] : [];
    await runGh([
      "release", "create", tag, ...assets, "--repo", options.repo, "--title", title,
      "--notes-file", notesFile, "--draft", "--latest=false", ...target,
    ]);
    steps.push("draft release with the three assets");
    await runGh(["release", "edit", tag, "--repo", options.repo, "--draft=false", "--prerelease", "--latest=false"]);
    steps.push("exposed as a prerelease, which consumers ignore");
    const anonymous = join(work, "anonymous");
    mkdirSync(anonymous, { mode: 0o700 });
    for (const name of READING_ASSETS) {
      await downloadAnonymous(
        `https://github.com/${options.repo}/releases/download/${tag}/${name}`,
        join(anonymous, name),
        LIMITS[name],
      );
    }
    steps.push("downloaded again without credentials");
    const again = await verifyPackage(anonymous);
    if (again.snapshot !== manifest.snapshot || again.gzip.sha256 !== manifest.gzip.sha256) {
      throw new Error("the anonymous download is not the package that was uploaded");
    }
    steps.push("anonymous copy verified");
    await runGh(["release", "edit", tag, "--repo", options.repo, "--prerelease=false", "--latest=false"]);
    isPublic = true;
    steps.push("marked as a regular release, not Latest");
    const release = await fetchJsonAnonymous<{
      draft: boolean;
      prerelease: boolean;
      assets: Array<{ name: string }>;
    }>(`https://api.github.com/repos/${options.repo}/releases/tags/${tag}`);
    const names = release.assets.map((a) => a.name).sort();
    if (release.draft || release.prerelease || JSON.stringify(names) !== JSON.stringify([...READING_ASSETS].sort())) {
      throw new Error(`release ${tag} is not visible as published with exactly three assets`);
    }
    steps.push("confirmed through the anonymous API");
    return { ...summary, execute: true, steps, publishedAt: new Date().toISOString() };
  } catch (error) {
    if (!isPublic) {
      // Nothing was ever visible to consumers; take the half-finished release away.
      await runGh(["release", "delete", tag, "--repo", options.repo, "--yes", "--cleanup-tag"]).catch(
        () => undefined,
      );
      steps.push("removed the unpublished release");
    }
    throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
