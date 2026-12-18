/**
 * Level evidence: which scenes a level or level script refers to, where in
 * the script's action flow the reference sits, and which mission steps track
 * positions or NPCs that coincide with it.
 *
 * Every association here is a candidate with its evidence kept. Two scripts
 * that mention the same scene, or a tracking point that matches several
 * places, stay distinguishable instead of being resolved by guesswork.
 */
import { coordinateKey, findPoint, references, type ReferenceSkips } from "../formats/evidence.js";
import { decode, inside, trace, zone } from "../formats/flow.js";
import { GROUPS } from "../groups.js";
import { at, entriesOf, isObject, rowOf, valuesOf } from "../json.js";
import type { BuildReader } from "../tables.js";

export interface LevelsIndex {
  evidence: Array<Record<string, unknown>>;
  flows: Record<string, unknown>;
  /** Files per decode status, in the order the statuses were first met. */
  stats: Record<string, number>;
  /** Level and level script files examined. */
  count: number;
  /** Reference forms skipped instead of recognized. */
  skipped: ReferenceSkips;
}

interface Track {
  q: unknown;
  bytes: Buffer;
  tracking: string;
}

interface Route {
  event: number;
  area: ReturnType<typeof zone>;
  matches: Array<{ q: unknown; tracking: string }>;
  reachable: Set<number>;
}

interface Anchor {
  [field: string]: unknown;
  q: unknown;
  tracking: string;
  pos: number;
  error: number;
}

type SceneReference = ReturnType<typeof references>[number] & { original?: string };

const SCRIPT = "Data/Json/LevelScriptData/";
const MISSIONS = "Data/Json/MissionRuntimeAsset/";
const CONFIG = "Data/Json/GameplayConfig/";

function config(reader: BuildReader, name: string): unknown {
  return JSON.parse(reader.source.read(GROUPS.json, CONFIG + name + ".json").toString());
}

export function indexLevels(reader: BuildReader): LevelsIndex {
  const pool = reader.strings();
  const rich = reader.cached("RichContentTable");
  const text = reader.cached("TextTable");
  const levels = config(reader, "LevelBasicInfoTable");
  const areas = at(config(reader, "MissionAreaTable"), "m_areas");
  const proxies = at(config(reader, "NpcProxyTable"), "dataTable");

  // Tracking points and NPC proxies used by mission steps, per level.
  const points = new Map<unknown, Track[]>();
  const npcs = new Map<string, unknown[]>();
  for (const file of reader.source.names(GROUPS.json)) {
    if (!file.startsWith(MISSIONS) || file.endsWith("_meta.json")) continue;
    const mission = reader.json(file);
    for (const quest of valuesOf(at(mission, "questDic"))) {
      for (const objective of valuesOf(at(quest, "objectiveList"))) {
        const alternatives = valuesOf(at(objective, "multiDescTrackingInfoList")).flatMap((t) =>
          valuesOf(at(t, "actualList")),
        );
        for (const p of [...valuesOf(at(objective, "trackingInfoList")), ...alternatives]) {
          const npcProxyId = at(p, "npcProxyId");
          if (npcProxyId) {
            const k = JSON.stringify([at(mission, "missionId"), npcProxyId]);
            npcs.set(k, [...(npcs.get(k) ?? []), at(quest, "questId")]);
          }
          const area = rowOf(rowOf(areas, at(rowOf(levels, at(p, "sceneId")), "idNum")), at(p, "missionAreaId"));
          const tracking = at(p, "trackingPos")
            ? "trackingPos"
            : area
              ? `area:${String(at(p, "missionAreaId"))}`
              : `npc:${String(npcProxyId)}`;
          const position =
            at(p, "trackingPos") ?? at(area, "shape.position") ?? at(rowOf(proxies, npcProxyId), "position");
          const bytes = coordinateKey(isObject(position) ? (position as { x: number; y: number; z: number }) : null);
          if (!bytes || !at(p, "sceneId")) continue;
          const scene = at(p, "sceneId");
          if (!points.has(scene)) points.set(scene, []);
          points.get(scene)!.push({ q: at(quest, "questId"), bytes, tracking });
        }
      }
    }
  }

  const evidence: Array<Record<string, unknown>> = [];
  // NPC proxies whose table row names both a dialogue and a mission.
  const proxyFile = CONFIG + "NpcProxyExDataTable.json";
  for (const [npc, rows] of entriesOf(at(reader.json(proxyFile), "data"))) {
    for (const [index, r] of valuesOf(rows).entries()) {
      if (!at(r, "dialogId") || !at(r, "missionId")) continue;
      const quests = npcs.get(JSON.stringify([at(r, "missionId"), npc])) ?? [];
      evidence.push({
        id: at(r, "dialogId"),
        file: proxyFile,
        npc,
        index,
        mission: at(r, "missionId"),
        pattern: "npc",
        anchors: [...new Set(quests)].map((q) => ({ q })),
      });
    }
  }

  let count = 0;
  const stats: Record<string, number> = {};
  const skipped: ReferenceSkips = { unknownLevelObjectVersion: 0 };
  const flows: Record<string, unknown> = {};
  for (const file of reader.source.names(GROUPS.json)) {
    if (!/^Data\/Json\/Level(Script)?Data\//.test(file)) continue;
    count++;
    const b = reader.source.read(GROUPS.json, file);
    // Rich-text and caption keys resolve to the ID a reader can open.
    const refs: SceneReference[] = references(b, pool.all, skipped).map((r): SceneReference => {
      const key = r.id;
      if (key.startsWith("rp_text_") && rowOf(rich, key.slice(3))) {
        return { ...r, id: key.slice(3), original: key };
      }
      if (key.startsWith("black_") && rowOf(text, key)) {
        return { ...r, id: key.replace(/_\d+$/, ""), original: key };
      }
      return r;
    });
    const usable = refs.filter((r) => !r.id.startsWith("rp_text_"));

    const script = file.includes(SCRIPT);
    const graph = script ? decode(b, pool.all) : "level";
    const status = typeof graph === "string" ? graph : "ok";
    stats[status] = (stats[status] ?? 0) + 1;
    if (!usable.length) continue;

    const level = file.split("/")[3];
    const tracks = points.get(level) ?? [];
    const routes: Route[] = [];
    if (typeof graph !== "string") {
      const events = graph.events.map((event) => {
        const area = zone(b, event, pool.all);
        const matches = area
          ? tracks.filter((t) => inside(area, t.bytes)).map(({ q, tracking }) => ({ q, tracking }))
          : [];
        routes.push({ event: event.id, area, matches, reachable: trace(graph.nodes, event.first) });
        return { ...event, area, matches };
      });
      flows[file] = {
        events,
        nodes: graph.nodes.map((n) => ({
          ...n,
          scenes: usable.filter((r) => r.pos >= n.start && r.pos < n.end).map((r) => r.id),
        })),
      };
    }

    // Tracking points that occur literally in this script.
    const anchors: Anchor[] = [];
    if (script) {
      for (const { q, bytes, tracking } of points.get(level) ?? []) {
        const match = findPoint(b, bytes);
        if (match && !anchors.some((a) => a.q === q)) anchors.push({ q, tracking, ...match });
      }
    }

    for (const r of usable) {
      const action =
        typeof graph === "string"
          ? undefined
          : graph.nodes.find((n) => r.pos >= n.start && r.pos < n.end);
      const paths = action ? routes.filter((t) => t.reachable.has(action.id)) : [];
      // A point only supports this reference when no event zone containing it
      // lies outside the reachable flow, unless a reachable one contains it too.
      const hits: Array<Record<string, unknown>> = anchors.filter(
        (a) =>
          !action ||
          !routes.some((t) => t.area?.pos === a.pos && !t.reachable.has(action.id)) ||
          paths.some((t) => t.area?.pos === a.pos),
      );
      for (const t of paths) {
        if (!t.area) continue;
        for (const m of t.matches) hits.push({ ...m, event: t.event, zone: t.area.uid });
      }
      evidence.push({
        ...r,
        file,
        action: action?.id,
        events: paths.map((t) => t.event),
        anchors: hits,
      });
    }
  }
  return { evidence, flows, stats, count, skipped };
}
