/**
 * Localized text and the origins of the kinds that come straight from tables:
 * dialogue lines and options, summaries, remote communication, radio, ambient
 * dialogue, mail, rich content and the plain text table.
 */
import type { Database } from "bun:sqlite";
import { READING_INSERT } from "../database.js";
import { READING_LANGUAGES } from "../contract.js";
import { at, bindable, entriesOf, rowOf, valuesOf, wordOf } from "../json.js";
import type { BuildReader } from "../tables.js";
import { indexMissions } from "./missions.js";
import { originAdder, scanTableOrigins } from "./origins.js";
import { indexSns } from "./sns.js";

const LIST_TABLES: ReadonlyArray<[table: string, list: string, field: string, kind: string]> = [
  ["RemoteCommonTable", "remoteCommSingleDataList", "remoteCommText", "remotecomm"],
  ["RadioTable", "radioSingleDataList", "radioText", "radio"],
  ["EnvTalkTable", "envTalkDataList", "text", "env"],
];

export interface TextIndexStats {
  scanned: number;
  count: number;
  failed: string[];
}

/**
 * Fill `words`, `origin`, `missions`, `links` and `sns`. The caller wraps the
 * call in a transaction; nothing is written when a table fails to decode.
 */
export function indexText(db: Database, reader: BuildReader): TextIndexStats {
  const word = db.prepare(READING_INSERT.word);
  const cn = reader.cached("I18nTextTable_CN");
  for (const lang of READING_LANGUAGES) {
    const table = lang === "CN" ? cn : reader.table("I18nTextTable_" + lang);
    for (const [key, value] of Object.entries(table)) {
      word.run(lang, key, bindable(value));
    }
  }

  const add = originAdder(db);
  const scan = scanTableOrigins(reader, cn, add);

  for (const [id, value] of entriesOf(reader.table("RichContentTable"))) {
    const src = `RichContentTable/${id}`;
    add(at(value, "title"), "rich", `${src}/title`, id, "", -1);
    for (const [i, line] of valuesOf(at(value, "contentList")).entries()) {
      add(at(line, "content"), "rich", `${src}/${i}`, id, "", i);
    }
  }

  const text = reader.cached("TextTable");
  for (const [k, value] of Object.entries(text)) {
    const kind = k.startsWith("cutscene_") ? "cutscene" : k.startsWith("black_") ? "black" : "text";
    add(value, kind, `TextTable/${k}`, kind === "text" ? "" : k.replace(/_\d+$/, ""));
  }

  for (const [id, value] of entriesOf(reader.table("DialogTextTable"))) {
    add(
      at(value, "dialogText"),
      "dlg",
      `DialogTextTable/${id}`,
      id.replace(/_\d+$/, ""),
      wordOf(cn, at(value, "actorName.id")) || at(value, "actorNameId"),
    );
  }
  for (const [id, value] of entriesOf(reader.table("DialogOptionTable"))) {
    add(
      at(value, "optionText"),
      "option",
      `DialogOptionTable/${id}`,
      id.replace(/^option_/, "").replace(/_\d+_\d+$/, ""),
    );
  }

  const summaries = reader.table("DialogSummaryTable");
  for (const [scene, key] of Object.entries(reader.table("DialogSummaryMapTable"))) {
    add(rowOf(summaries, key), "summary", `DialogSummaryTable/${key}`, scene);
  }

  for (const [table, list, field, kind] of LIST_TABLES) {
    for (const [id, value] of entriesOf(reader.table(table))) {
      for (const [i, line] of valuesOf(at(value, list)).entries()) {
        add(
          at(line, field),
          kind,
          `${table}/${id}/${at(line, "singleId") ?? at(line, "id") ?? i}`,
          id,
          wordOf(cn, at(line, "actorName.id")) || at(line, "actorNameId") || at(line, "actorId"),
          at(line, "index") ?? i,
        );
      }
    }
  }

  for (const [id, value] of entriesOf(reader.table("MailTemplateTable"))) {
    for (const field of ["title", "mailContent"]) {
      add(at(value, field), "mail", `MailTemplateTable/${id}/${field}`, id, "", field === "title" ? 0 : 1);
    }
  }

  indexSns(db, reader, add);
  indexMissions(db, reader, add);
  return { scanned: scan.scanned, count: scan.count, failed: scan.failed };
}
