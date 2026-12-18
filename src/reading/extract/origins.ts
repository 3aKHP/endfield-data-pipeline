/**
 * Source references for localized text: the generic table scan and the
 * `add` callback every origin kind shares.
 *
 * A reference keeps where a localization key is used — table, record and field
 * path — so a reader can open the record it came from. The generic scan uses a
 * separate namespace so these references never change how a scene plays.
 */
import type { Database } from "bun:sqlite";
import type { Row } from "../json.js";
import { at, bindable, isObject, wordOf } from "../json.js";
import { READING_INSERT } from "../database.js";
import { GROUPS } from "../groups.js";
import type { BuildReader } from "../tables.js";

export type AddOrigin = (
  loc: unknown,
  kind: string,
  src: string,
  scene?: string,
  actor?: unknown,
  seq?: unknown,
) => void;

/** Record one origin. Keys that are missing or zero are not origins. */
export function originAdder(db: Database): AddOrigin {
  const insert = db.prepare(READING_INSERT.origin);
  return (loc, kind, src, scene = "", actor = "", seq = 0) => {
    const id = isObject(loc) ? loc.id : undefined;
    if (!id || String(id) === "0") return;
    insert.run(String(id), kind, src, scene, bindable(actor), bindable(seq));
  };
}

export interface OriginScan {
  scanned: number;
  count: number;
  /** Tables that could not be decoded. Any entry here stops the build. */
  failed: string[];
  /**
   * Prose-like strings stored directly in rows, outside any localization
   * object. Search reaches text through keys, so a jump here means text a
   * reader cannot find yet. Reported, not extracted: see the contract.
   */
  direct: { count: number; tables: Record<string, number> };
}

/** Two adjacent CJK characters: the cheapest reliable sign of Chinese prose in a string. */
const PROSE = /[\u3400-\u9fff]{2,}/;

const PROFILE_FIELD = /^\/(profileRecord|profileVoice)\/(\d+)\/(record|voice)(Title|Desc)$/;

/**
 * Visit every localization reference in every table except the language
 * tables and `TextTable`. Character profile titles and descriptions get their
 * own kinds and keep the native row position.
 */
export function scanTableOrigins(reader: BuildReader, cn: Row, add: AddOrigin): OriginScan {
  let scanned = 0;
  let count = 0;
  const failed: string[] = [];
  const direct: OriginScan["direct"] = { count: 0, tables: {} };
  for (const file of reader.source.names(GROUPS.tables)) {
    const name = /^Data\/TableCfg\/(.+)\.bytes$/.exec(file)?.[1];
    if (!name || name.startsWith("I18nTextTable_") || name === "TextTable") continue;
    let rows: Row;
    try {
      rows = reader.table(name);
    } catch {
      failed.push(name);
      continue;
    }
    scanned++;
    for (const [key, value] of Object.entries(rows)) {
      const base = `${name}/${key}`;
      const visit = (v: unknown, path: string): void => {
        if (!isObject(v)) return;
        if (Object.hasOwn(v, "text") && Object.hasOwn(v, "id") && String(v.id) !== "0") {
          const match = name === "CharacterTable" ? PROFILE_FIELD.exec(path) : null;
          const kind = !match ? "table" : match[1] === "profileRecord" ? "archive" : "voice";
          const seq = match ? Number(match[2]) * 2 + Number(match[4] === "Desc") : 0;
          add(
            v,
            kind,
            base + path,
            match ? `${kind}/${key}` : `table/${base}`,
            match ? wordOf(cn, at(value, "name.id")) : "",
            seq,
          );
          count++;
          return;
        }
        for (const [k, x] of Object.entries(v)) {
          if (typeof x === "string") {
            if (PROSE.test(x)) {
              direct.count++;
              direct.tables[name] = (direct.tables[name] ?? 0) + 1;
            }
            continue;
          }
          visit(x, `${path}/${k}`);
        }
      };
      visit(value, "");
    }
  }
  return { scanned, count, failed, direct };
}
