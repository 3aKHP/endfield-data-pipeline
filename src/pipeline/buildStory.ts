import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkdirPaths } from "../config.js";
import type { StoryBuildStats } from "./types.js";

interface LocalizedField {
  id?: string | number | null;
  text?: string | null;
}

interface ConvLine {
  id?: string;
  aid?: string;
  actor?: string;
  speaker?: string;
  text: string;
  hint?: string;
}

interface ConvOption {
  id: string;
  i: number;
  text: string;
  icon?: string;
}

interface ConvOptionGroup {
  g: number;
  options: ConvOption[];
}

interface ConvRecord {
  key: string;
  kind: string;
  mission: string;
  scene: number;
  lines: ConvLine[];
  optionGroups?: ConvOptionGroup[];
}

interface IndexEntry {
  k: string;
  d: string;
  m: string;
  s: number;
  t: string;
  a: number;
  c?: string[];
  n: number;
  p: string;
}

function resolveText(
  i18n: Record<string, string>,
  field: LocalizedField | undefined | null,
): string {
  if (!field) return "";
  if (field.id !== undefined && field.id !== null) {
    const key = String(field.id);
    if (key && key !== "0") {
      const hit = i18n[key];
      if (hit) return hit;
    }
  }
  return typeof field.text === "string" ? field.text : "";
}

function sanitizeConvKey(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_");
}

function inferStoryType(mission: string, domain: string): string {
  if (domain === "sns") return "sns";
  const lower = mission.toLowerCase();
  if (/^(e\d+|gm\d+)/.test(lower)) return "e";
  if (/^sm\d+/.test(lower)) return "sm";
  if (/^c\d+/.test(lower)) return "c";
  if (/^a\d+/.test(lower)) return "a";
  if (/^f\d+/.test(lower)) return "f";
  return "x";
}

function parseMissionAndScene(
  rest: string,
): { mission: string; scene: number } {
  const parts = rest.split("_");
  if (parts.length >= 2) {
    const last = parts[parts.length - 1]!;
    const sceneNum = /^\d+$/.test(last) ? Number.parseInt(last, 10) : 0;
    const mission = /^\d+$/.test(last)
      ? parts.slice(0, -1).join("_")
      : parts[0]!;
    return { mission: mission || rest, scene: sceneNum };
  }
  return { mission: rest, scene: 0 };
}

async function readOptionalJson<T>(filePath: string): Promise<T | null> {
  if (!existsSync(filePath)) return null;
  return JSON.parse(await readFile(filePath, "utf-8")) as T;
}

/**
 * Build the `EndField-MCP`-compatible `story/` bundle tree from extracted
 * SparkBuffer story tables (`DialogTextTable`, `DialogOptionTable`,
 * `RadioTable`, `SNSDialogTable`, `SNSDialogOptionTable`, `EnvTalkTable`)
 * and `i18n/CN.json`.
 */
export async function runBuildStory(
  paths: WorkdirPaths,
): Promise<StoryBuildStats> {
  await rm(paths.storyDir, { recursive: true, force: true });
  const convDir = join(paths.storyDir, "conv");
  await mkdir(convDir, { recursive: true });

  const i18n = JSON.parse(
    await readFile(join(paths.candidateDir, "i18n/CN.json"), "utf-8"),
  ) as Record<string, string>;

  // Build character id → CN display name map (helpful for SNS speaker resolution)
  const charNameMap = new Map<string, string>();
  const charTable = await readOptionalJson<
    Record<string, { charId?: string; name?: LocalizedField }>
  >(join(paths.candidateDir, "tables/CharacterTable.json"));
  if (charTable) {
    for (const [cid, entry] of Object.entries(charTable)) {
      const name = resolveText(i18n, entry.name);
      if (name) {
        charNameMap.set(cid, name);
        charNameMap.set(`sns_${cid}`, name);
      }
    }
  }
  charNameMap.set("endmin", "管理员");
  charNameMap.set("endminm", "管理员");
  charNameMap.set("endminf", "管理员");

  const convs = new Map<string, ConvRecord>();
  const actorNames = new Map<string, string>();

  // -------------------------------------------------------------------------
  // 1. DialogTextTable + DialogOptionTable (domain: "dlg")
  // -------------------------------------------------------------------------
  const dialogText = await readOptionalJson<
    Record<
      string,
      {
        actorName?: LocalizedField;
        actorNameId?: string;
        dialogText?: LocalizedField;
        hint?: LocalizedField;
      }
    >
  >(join(paths.candidateDir, "story_raw/DialogTextTable.json"));

  if (dialogText) {
    const grouped = new Map<
      string,
      Array<{ seq: number; id: string; line: ConvLine }>
    >();

    for (const [id, entry] of Object.entries(dialogText)) {
      const text = resolveText(i18n, entry.dialogText);
      if (!text) continue;

      const m = /^(.+)_(\d+)$/.exec(id);
      const rawConvKey = m ? m[1]! : id;
      const seq = m ? Number.parseInt(m[2]!, 10) : 0;
      const convKey = sanitizeConvKey(rawConvKey);

      const actor = resolveText(i18n, entry.actorName);
      const aid = entry.actorNameId || undefined;
      const hint = resolveText(i18n, entry.hint) || undefined;
      if (aid && actor) actorNames.set(aid, actor);

      const line: ConvLine = { id, text };
      if (aid) line.aid = aid;
      if (actor) line.actor = actor;
      if (hint) line.hint = hint;

      let list = grouped.get(convKey);
      if (!list) {
        list = [];
        grouped.set(convKey, list);
      }
      list.push({ seq, id, line });
    }

    for (const [convKey, items] of grouped) {
      items.sort((a, b) =>
        a.seq !== b.seq ? a.seq - b.seq : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
      );
      const rest = convKey.replace(/^dlg_/, "");
      const { mission, scene } = parseMissionAndScene(rest);
      convs.set(convKey, {
        key: convKey,
        kind: "dlg",
        mission,
        scene,
        lines: items.map((x) => x.line),
      });
    }
  }

  const dialogOptions = await readOptionalJson<
    Record<string, { iconType?: string; optionText?: LocalizedField }>
  >(join(paths.candidateDir, "story_raw/DialogOptionTable.json"));

  if (dialogOptions) {
    const optByConv = new Map<string, Map<number, ConvOption[]>>();
    for (const [id, entry] of Object.entries(dialogOptions)) {
      const text = resolveText(i18n, entry.optionText);
      if (!text) continue;
      const m = /^option_(.+)_(\d+)_(\d+)$/.exec(id);
      if (!m) continue;
      const convKey = sanitizeConvKey(m[1]!);
      if (!convs.has(convKey)) continue;
      const groupNum = Number.parseInt(m[2]!, 10);
      const idx = Number.parseInt(m[3]!, 10);

      let gMap = optByConv.get(convKey);
      if (!gMap) {
        gMap = new Map();
        optByConv.set(convKey, gMap);
      }
      let opts = gMap.get(groupNum);
      if (!opts) {
        opts = [];
        gMap.set(groupNum, opts);
      }
      const opt: ConvOption = { id, i: idx, text };
      if (entry.iconType && entry.iconType !== "Default") {
        opt.icon = entry.iconType;
      }
      opts.push(opt);
    }

    for (const [convKey, gMap] of optByConv) {
      const conv = convs.get(convKey);
      if (!conv) continue;
      const groups: ConvOptionGroup[] = [];
      for (const [g, opts] of [...gMap.entries()].sort((a, b) => a[0] - b[0])) {
        opts.sort((a, b) => a.i - b.i);
        groups.push({ g, options: opts });
      }
      if (groups.length > 0) conv.optionGroups = groups;
    }
  }

  // -------------------------------------------------------------------------
  // 2. RadioTable (domain: "radio")
  // -------------------------------------------------------------------------
  const radioTable = await readOptionalJson<
    Record<
      string,
      {
        radioSingleDataList?: Array<{
          id?: string;
          index?: number;
          actorName?: LocalizedField;
          actorNameId?: string;
          radioText?: LocalizedField;
        }>;
      }
    >
  >(join(paths.candidateDir, "story_raw/RadioTable.json"));

  if (radioTable) {
    for (const [rawKey, entry] of Object.entries(radioTable)) {
      const rawList = entry.radioSingleDataList ?? [];
      if (rawList.length === 0) continue;
      const sorted = [...rawList].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const lines: ConvLine[] = [];
      for (const item of sorted) {
        const text = resolveText(i18n, item.radioText);
        if (!text) continue;
        const actor = resolveText(i18n, item.actorName);
        const aid = item.actorNameId || undefined;
        if (aid && actor) actorNames.set(aid, actor);
        const line: ConvLine = { text };
        if (item.id) line.id = item.id;
        if (aid) line.aid = aid;
        if (actor) line.actor = actor;
        lines.push(line);
      }
      if (lines.length === 0) continue;

      const convKey = sanitizeConvKey(rawKey);
      const rest = convKey.replace(/^radio_/, "");
      const { mission, scene } = parseMissionAndScene(rest);
      convs.set(convKey, {
        key: convKey,
        kind: "radio",
        mission,
        scene,
        lines,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 3. SNSDialogTable + SNSDialogOptionTable (domain: "sns")
  // -------------------------------------------------------------------------
  const snsOptions =
    (await readOptionalJson<
      Record<
        string,
        { optionDesc?: LocalizedField; optionResPath?: string }
      >
    >(join(paths.candidateDir, "story_raw/SNSDialogOptionTable.json"))) ?? {};

  const snsTable = await readOptionalJson<
    Record<
      string,
      {
        dialogId?: string;
        topicId?: string;
        relatedMissionId?: string;
        dialogContentData?: Record<
          string,
          {
            contentId?: number;
            content?: LocalizedField;
            speaker?: string;
            dialogOptionIds?: string[];
            isEnd?: boolean;
          }
        >;
      }
    >
  >(join(paths.candidateDir, "story_raw/SNSDialogTable.json"));

  if (snsTable) {
    for (const [rawKey, entry] of Object.entries(snsTable)) {
      const nodes = Object.values(entry.dialogContentData ?? {})
        .filter((n) => !n.isEnd && (n.contentId ?? -1) >= 0)
        .sort((a, b) => (a.contentId ?? 0) - (b.contentId ?? 0));

      const lines: ConvLine[] = [];
      const optionGroups: ConvOptionGroup[] = [];
      let optGroupIdx = 1;

      for (const node of nodes) {
        const text = resolveText(i18n, node.content);
        if (text) {
          const rawSpeaker = node.speaker ?? "";
          const resolvedSpeaker =
            charNameMap.get(rawSpeaker) ??
            actorNames.get(rawSpeaker) ??
            (rawSpeaker || undefined);
          const line: ConvLine = {
            id: `${rawKey}_${node.contentId ?? 0}`,
            text,
          };
          if (resolvedSpeaker) line.speaker = resolvedSpeaker;
          lines.push(line);
        }

        const optIds = node.dialogOptionIds ?? [];
        if (optIds.length > 0) {
          const opts: ConvOption[] = [];
          for (let i = 0; i < optIds.length; i++) {
            const oid = optIds[i]!;
            const oRec = snsOptions[oid];
            const oText =
              resolveText(i18n, oRec?.optionDesc) ||
              (oRec?.optionResPath ? `[${oRec.optionResPath}]` : "");
            if (oText) {
              opts.push({ id: oid, i: i + 1, text: oText });
            }
          }
          if (opts.length > 0) {
            optionGroups.push({ g: optGroupIdx++, options: opts });
          }
        }
      }

      if (lines.length === 0) continue;
      const convKey = sanitizeConvKey(entry.dialogId || rawKey);
      const mission = entry.relatedMissionId || entry.topicId || convKey;
      const conv: ConvRecord = {
        key: convKey,
        kind: "sns",
        mission,
        scene: 0,
        lines,
      };
      if (optionGroups.length > 0) conv.optionGroups = optionGroups;
      convs.set(convKey, conv);
    }
  }

  // -------------------------------------------------------------------------
  // 4. EnvTalkTable (domain: "env")
  // -------------------------------------------------------------------------
  const envTable = await readOptionalJson<
    Record<
      string,
      {
        envTalkDataList?: Array<{
          actorId?: string;
          index?: number;
          text?: LocalizedField;
        }>;
      }
    >
  >(join(paths.candidateDir, "story_raw/EnvTalkTable.json"));

  if (envTable) {
    for (const [rawKey, entry] of Object.entries(envTable)) {
      const list = [...(entry.envTalkDataList ?? [])].sort(
        (a, b) => (a.index ?? 0) - (b.index ?? 0),
      );
      const lines: ConvLine[] = [];
      for (const item of list) {
        const text = resolveText(i18n, item.text);
        if (!text) continue;
        const line: ConvLine = { text };
        if (item.actorId) {
          line.aid = item.actorId;
          line.actor = actorNames.get(item.actorId) ?? item.actorId;
        }
        lines.push(line);
      }
      if (lines.length === 0) continue;
      const convKey = sanitizeConvKey(rawKey);
      const rest = convKey.replace(/^envTalk_/, "");
      const { mission, scene } = parseMissionAndScene(rest);
      convs.set(convKey, {
        key: convKey,
        kind: "env",
        mission,
        scene,
        lines,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 5. Emit deterministic conv/*.json + index.json + missions.json + actors.json + search.json
  // -------------------------------------------------------------------------
  const sortedKeys = [...convs.keys()].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const indexEntries: IndexEntry[] = [];
  const searchEntries: Array<{ k: string; x: string }> = [];
  const byDomain: Record<string, number> = {};
  let totalLines = 0;

  for (const key of sortedKeys) {
    const conv = convs.get(key)!;
    byDomain[conv.kind] = (byDomain[conv.kind] ?? 0) + 1;
    totalLines += conv.lines.length;

    const actorsInScene = new Set<string>();
    const textChunks: string[] = [];
    for (const line of conv.lines) {
      const name = line.actor ?? line.speaker;
      if (name) actorsInScene.add(name);
      if (line.text) textChunks.push(line.text);
    }
    const preview = (textChunks[0] ?? "").slice(0, 60);

    const idxEntry: IndexEntry = {
      k: conv.key,
      d: conv.kind,
      m: conv.mission,
      s: conv.scene,
      t: inferStoryType(conv.mission, conv.kind),
      a: actorsInScene.size,
      n: conv.lines.length,
      p: preview,
    };
    if (actorsInScene.size > 0) {
      idxEntry.c = [...actorsInScene].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
    }
    indexEntries.push(idxEntry);

    const concatText = textChunks.join(" ");
    if (concatText) {
      searchEntries.push({ k: conv.key, x: concatText });
    }

    await writeFile(
      join(convDir, `${conv.key}.json`),
      `${JSON.stringify(conv)}\n`,
      "utf-8",
    );
  }

  const actorsRecord: Record<string, string> = {};
  for (const [k, v] of [...actorNames.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  )) {
    actorsRecord[k] = v;
  }

  await Promise.all([
    writeFile(
      join(paths.storyDir, "index.json"),
      `${JSON.stringify({ entries: indexEntries })}\n`,
      "utf-8",
    ),
    writeFile(
      join(paths.storyDir, "missions.json"),
      `${JSON.stringify({ missionNames: {} })}\n`,
      "utf-8",
    ),
    writeFile(
      join(paths.storyDir, "actors.json"),
      `${JSON.stringify({ actors: actorsRecord })}\n`,
      "utf-8",
    ),
    writeFile(
      join(paths.storyDir, "search.json"),
      `${JSON.stringify({ entries: searchEntries })}\n`,
      "utf-8",
    ),
  ]);

  return {
    totalScenes: sortedKeys.length,
    totalLines,
    totalActors: actorNames.size,
    byDomain,
  };
}
