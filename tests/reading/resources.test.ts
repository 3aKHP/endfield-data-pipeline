import { expect, test } from "bun:test";
import datasets from "../../config/datasets.json" with { type: "json" };
import { RESOURCE_TABLES } from "../../src/reading/extract/resources.js";
import { READING_REQUIRED_RESOURCES } from "../../src/reading/contract.js";

// The reader's resource tables are part of the extraction rules. This pins
// them to the table selection of the tables pipeline: changing one side
// without the other is a deliberate decision, not an accident.
test("resource tables mirror the tables pipeline selection", () => {
  const selected = [
    datasets.tables.find((t) => t.outPath === "tables/CharacterTable.json")!,
    ...datasets.worldview,
  ].map(
    (t) =>
      [
        t.outPath.replace(/^worldview\//, ""),
        t.vfsPath.split("/").pop()!.slice(0, -6),
      ] as const,
  );
  expect(RESOURCE_TABLES).toEqual(selected);
  // Every resource a reader needs is a table here, except the level index the build derives.
  for (const path of READING_REQUIRED_RESOURCES) {
    if (path === "levels") continue;
    expect(RESOURCE_TABLES.some(([p]) => p === path)).toBe(true);
  }
});
