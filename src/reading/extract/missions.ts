/**
 * Mission definitions: steps with their objectives, the primary path, and
 * every reference from a step or an action to a scene or to another mission.
 *
 * Condition and action locations are kept as they appear. No order is ever
 * inferred from the order the JSON properties happen to be listed in.
 */
import type { Database } from "bun:sqlite";
import { READING_INSERT } from "../database.js";
import { GROUPS } from "../groups.js";
import { at, bindable, isObject, rowOf, valuesOf, wordOf } from "../json.js";
import type { BuildReader } from "../tables.js";
import type { AddOrigin } from "./origins.js";

const FOLDER = "Data/Json/MissionRuntimeAsset/";
const SCENE_PREFIX = /^(dlg|radio|sns|envTalk|cutscene|black|remotecomm|text|summary)_/;
const LINK_FIELDS: readonly string[] = ["constValue", "dialogId", "snsDialogId"];

function tail(value: unknown): string | undefined {
  return typeof value === "string" ? value.split(",")[0]!.split(".").at(-1) : undefined;
}

export function indexMissions(db: Database, reader: BuildReader, add: AddOrigin): void {
  const text = reader.cached("TextTable");
  const cn = reader.cached("I18nTextTable_CN");
  const link = db.prepare(READING_INSERT.link);
  const mission = db.prepare(READING_INSERT.mission);

  for (const file of reader.source.names(GROUPS.json).sort()) {
    if (!file.startsWith(FOLDER) || file.endsWith("_meta.json")) continue;
    const id = file.slice(FOLDER.length, -5);
    const data = reader.json(file);
    if (!isObject(data)) throw new Error(`mission ${id} did not decode to an object`);
    if (id !== at(data, "missionId")) {
      throw new Error(`mission file ${id} declares ${String(at(data, "missionId"))}`);
    }

    // A mission text reference names a `TextTable` key instead of carrying an id.
    const record = (ref: unknown, src: string): string | null => {
      const key = at(ref, "key");
      if (!key) return null;
      const localized = rowOf(text, key);
      add(localized, "mission", `MissionRuntimeAsset/${id}/${src}/${String(key)}`, id);
      return wordOf(cn, at(localized, "id")) ?? null;
    };

    function walk(node: unknown, path: string, q: unknown = "", role = "other"): void {
      if (!isObject(node)) return;
      const declared = at(node, "$type");
      if (declared) role = String(declared).split(",")[0]!.split(".").at(-1)!;
      for (const [field, value] of Object.entries(node)) {
        const p = `${path}/${field}`;
        const missionRef = field === "_missionId" ? at(value, "constValue") : undefined;
        if (missionRef) {
          link.run(id, bindable(q), bindable(missionRef), "mission-state", p);
        }
        if (typeof value === "string" && SCENE_PREFIX.test(value) && LINK_FIELDS.includes(field)) {
          link.run(id, bindable(q), value, role, p);
        } else if (isObject(value)) {
          walk(value, p, q, role);
        }
      }
    }

    const steps = valuesOf(at(data, "questDic")).map((quest) => {
      const base = `questDic/${String(at(quest, "questId"))}`;
      walk(quest, base, at(quest, "questId"));
      return {
        id: at(quest, "questId"),
        prev: at(quest, "prevQuestIdList") ?? [],
        desc: at(quest, "overrideMissionDesc")
          ? record(at(quest, "descriptionOverride"), `${base}/descriptionOverride`)
          : null,
        objectives: valuesOf(at(quest, "objectiveList")).map((objective, i) => {
          const where = `${base}/objectiveList/${i}`;
          return {
            label: record(at(objective, "description"), where),
            alternatives: valuesOf(at(objective, "multipleDescription")).map((d, j) =>
              record(d, `${where}/multipleDescription/${j}`),
            ),
            type: tail(at(objective, "condition.$type")),
            expression: at(objective, "condition.conditionEvalString"),
          };
        }),
      };
    });
    for (const [i, action] of valuesOf(at(data, "actionMapRaw.dataMap.actionList")).entries()) {
      const index = valuesOf(at(data, "clientActionMapValue")).indexOf(at(action, "_ID"));
      const binding = valuesOf(at(data, "clientActionMapKey"))[index];
      walk(action, `actionMapRaw/dataMap/actionList/${i}`, at(binding, "questId") ?? "");
    }
    mission.run(
      id,
      JSON.stringify({
        id,
        title: record(at(data, "missionName"), "missionName"),
        description: record(at(data, "missionDescription"), "missionDescription"),
        character: at(data, "charId"),
        type: at(data, "missionType"),
        path: at(data, "mainPathQuests") ?? [],
        steps,
        actionKeys: at(data, "clientActionMapKey"),
        actionValues: at(data, "clientActionMapValue"),
      }),
    );
  }
}
