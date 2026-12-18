/**
 * Whole tables stored as JSON documents for the reader's projections: the
 * character table and the in-game archive and encyclopedia tables.
 *
 * The list is part of the extraction rules. A test pins it to the table
 * selection of the tables pipeline, so changing one side is a deliberate act.
 */
import type { Database } from "bun:sqlite";
import { READING_INSERT } from "../database.js";
import type { BuildReader } from "../tables.js";

/** `[resource path, table name]` in insertion order. */
export const RESOURCE_TABLES: ReadonlyArray<readonly [string, string]> = [
  ["tables/CharacterTable.json", "CharacterTable"],
  ["prts/PrtsCategory.json", "PrtsCategory"],
  ["prts/PrtsPage.json", "PrtsPage"],
  ["prts/PrtsFirstLv.json", "PrtsFirstLv"],
  ["prts/PrtsAllItem.json", "PrtsAllItem"],
  ["prts/PrtsDocument.json", "PrtsDocument"],
  ["prts/PrtsRecord.json", "PrtsRecord"],
  ["prts/PrtsMultimedia.json", "PrtsMultimedia"],
  ["prts/PrtsNote.json", "PrtsNote"],
  ["prts/PrtsReading.json", "PrtsReading"],
  ["prts/PrtsInvestigate.json", "PrtsInvestigate"],
  ["prts/PrtsInvestigateCategory.json", "PrtsInvestigateCategory"],
  ["wiki/WikiCategoryTable.json", "WikiCategoryTable"],
  ["wiki/WikiGroupTable.json", "WikiGroupTable"],
  ["wiki/WikiEntryTable.json", "WikiEntryTable"],
  ["wiki/WikiEntryDataTable.json", "WikiEntryDataTable"],
  ["RichContentTable.json", "RichContentTable"],
];

/**
 * Store every resource table. Integer fields beyond the safe range are
 * already decimal strings after decoding, so plain JSON keeps them exact.
 */
export function indexResources(db: Database, reader: BuildReader): number {
  const insert = db.prepare(READING_INSERT.resource);
  for (const [path, table] of RESOURCE_TABLES) {
    insert.run(path, JSON.stringify(reader.cached(table)));
  }
  return RESOURCE_TABLES.length;
}
