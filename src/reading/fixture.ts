/**
 * Rebuild the shared contract fixture with the production layout, identity,
 * coverage and packaging code. The synthetic rows live here and contain no
 * game text; the three resulting files must stay logically identical to
 * `tests/fixtures/reading/`, which the consumer keeps a byte copy of.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  READING_COVERAGE_NAME,
  READING_GZIP_NAME,
  READING_LANGUAGES,
  READING_MANIFEST_NAME,
  READING_REGION,
  RULES,
  selectedFingerprint,
  type ReadingManifest,
  type SelectedEntry,
} from "./contract.js";
import {
  READING_INSERT,
  coverageDocument,
  createReadingDatabase,
  createReadingIndexes,
  serializeCoverage,
  stampIdentity,
} from "./database.js";
import { GROUP_ORDER } from "./groups.js";
import { packageDatabase } from "./package.js";

/** The selected inputs the published fixture was derived from, in numbering order. */
const SELECTED: ReadonlyArray<[group: string, name: string, length: number]> = [
  ["775A31D1", "Data/Json/MissionRuntimeAsset/m_fixture.json", 64],
  ["42A8FCA6", "Data/TableCfg/I18nTextTable_CN.bytes", 128],
  ["42A8FCA6", "Data/TableCfg/CharacterTable.bytes", 96],
  ["D6E622F7", "Data/ExtendData/Main/StringPathHash.bin", 32],
  ["1CDDBF1F", "Data/Bundles/Windows/manifest.hgmmap", 16],
  ["7064D8E2", "Data/Bundles/Windows/main/000000000000000000000000.ab", 256],
  ["0CE8FA57", "Data/Bundles/Windows/initial/000000000000000000000001.ab", 128],
];

const BODY: Record<string, string> = {
  CN: "合成正文：契约夹具样本",
  EN: "Synthetic body: contract fixture sample",
  TC: "合成正文：契約夾具樣本",
};

const CN_WORDS: ReadonlyArray<[key: string, body: string]> = [
  ["t_fixture_opt", "合成选项"],
  ["t_fixture_dlg_2", "合成台词二"],
  ["t_fixture_arch_1", "合成档案标题"],
  ["t_fixture_arch_2", "合成档案正文"],
  ["t_fixture_voice_1", "合成语音标题"],
  ["t_fixture_voice_2", "合成语音正文"],
  ["t_fixture_mission_name", "合成任务"],
  ["t_fixture_mission_desc", "合成任务说明"],
  ["t_fixture_obj_1", "合成目标"],
  ["t_fixture_chat_1", "合成通讯正文"],
  ["t_fixture_chat_opt", "合成通讯选项"],
  ["t_fixture_unlinked", "合成未关联键"],
];

type OriginRow = [k: string, kind: string, src: string, scene: string, actor: string, seq: number];
const ORIGINS: ReadonlyArray<OriginRow> = [
  ["t_fixture_body", "dlg", "DialogTextTable/dlg_fixture_1_1", "dlg_fixture_1", "测试员", 0],
  ["t_fixture_dlg_2", "dlg", "DialogTextTable/dlg_fixture_1_2", "dlg_fixture_1", "测试员", 1],
  ["t_fixture_opt", "option", "DialogOptionTable/option_fixture_1_1_1", "dlg_fixture_1", "", 0],
  ["t_fixture_arch_1", "archive", "CharacterTable/chr_0000_fixture/record/1/recordTitle", "archive/chr_0000_fixture", "合成干员", 0],
  ["t_fixture_arch_2", "archive", "CharacterTable/chr_0000_fixture/record/1/recordDesc", "archive/chr_0000_fixture", "合成干员", 1],
  ["t_fixture_voice_1", "voice", "CharacterTable/chr_0000_fixture/voice/1/voiceTitle", "voice/chr_0000_fixture", "合成干员", 0],
  ["t_fixture_voice_2", "voice", "CharacterTable/chr_0000_fixture/voice/1/voiceDesc", "voice/chr_0000_fixture", "合成干员", 1],
  ["t_fixture_mission_name", "mission", "MissionRuntimeAsset/m_fixture/missionName/t_fixture_mission_name", "m_fixture", "", 0],
  ["t_fixture_mission_desc", "mission", "MissionRuntimeAsset/m_fixture/missionDescription/t_fixture_mission_desc", "m_fixture", "", 0],
  ["t_fixture_obj_1", "mission", "MissionRuntimeAsset/m_fixture/questDic/m_fixture_q#1/objectiveList/0/t_fixture_obj_1", "m_fixture", "", 0],
  ["t_fixture_chat_1", "sns", "SNSDialogTable/sns_fixture/1", "sns_fixture", "测试员", 1],
  ["t_fixture_chat_opt", "sns-option", "SNSDialogOptionTable/fixture_opt_1", "sns_fixture", "管理员", 1],
];

const MISSION = {
  id: "m_fixture",
  title: "合成任务",
  description: "合成任务说明",
  character: "",
  type: 0,
  path: ["m_fixture_q#1"],
  steps: [
    {
      id: "m_fixture_q#1",
      prev: [],
      desc: null,
      objectives: [{ label: "合成目标", alternatives: [], type: "PlayDialog" }],
    },
  ],
  actionKeys: [],
  actionValues: [],
};

const SNS = {
  start: "1",
  nodes: {
    "1": {
      actor: "测试员",
      body: "合成通讯正文",
      contentType: 1,
      end: false,
      next: "2",
      choices: [{ id: "fixture_opt_1", label: "合成通讯选项", to: "2" }],
    },
    "2": { actor: null, body: null, contentType: 1, end: true, next: "", choices: [] },
  },
};

const GRAPH = {
  type: 0,
  nodes: [
    { id: "n1", kind: "DialogTreeTextNode", lines: ["t_fixture_body"], options: ["t_fixture_opt"] },
    { id: "n2", kind: "DialogTreeTextNode", lines: ["t_fixture_dlg_2"], options: [] },
  ],
  edges: [["n1", "n2"]],
};

const TRACK = {
  path: "fixture/dlgtl_fixture_Actor.playable",
  clips: [],
  timed: [],
  unmatched: 0,
  optionCount: 0,
  unlinked: [],
};

const RESOURCES: ReadonlyArray<[path: string, data: string]> = [
  ["levels", JSON.stringify({ evidence: [], flows: {} })],
  [
    "tables/CharacterTable.json",
    JSON.stringify({
      chr_0000_fixture: { name: { id: "-7000000000000000001", text: "" }, profileRecord: [], profileVoice: [] },
    }),
  ],
  ["RichContentTable.json", "{}"],
  ["prts/PrtsAllItem.json", "{}"],
  ["wiki/WikiEntryDataTable.json", "{}"],
];

export interface FixtureBuild {
  database: Buffer;
  gzip: Buffer;
  coverage: string;
  manifest: ReadingManifest;
  /** Write the three release assets into a new or existing `dir`. */
  write(dir: string): void;
}

function fixtureEntries(): SelectedEntry[] {
  return SELECTED.map(([group, name, length], i) => ({
    group,
    name,
    length,
    md5: createHash("md5").update("fixture-" + i).digest("hex").toUpperCase(),
  }));
}

function fill(db: Database): void {
  for (const lang of READING_LANGUAGES) {
    db.run(READING_INSERT.word, [lang, "t_fixture_body", BODY[lang] ?? ""]);
  }
  for (const [k, v] of CN_WORDS) db.run(READING_INSERT.word, ["CN", k, v]);
  for (const row of ORIGINS) db.run(READING_INSERT.origin, [...row]);
  db.run(READING_INSERT.mission, ["m_fixture", JSON.stringify(MISSION)]);
  db.run(READING_INSERT.link, [
    "m_fixture",
    "m_fixture_q#1",
    "dlg_fixture_1",
    "PlayDialog",
    "/questDic/m_fixture_q#1/objectiveList/0/condition/dialogId",
  ]);
  db.run(READING_INSERT.sns, ["sns_fixture", JSON.stringify(SNS)]);
  db.run(READING_INSERT.graph, [
    "dlg_fixture_1",
    "Dialog/Json/fixture/dlg_fixture_1.json",
    "main/000000000000000000000000.ab",
    JSON.stringify(GRAPH),
  ]);
  db.run(READING_INSERT.script, ["dlg_fixture_1", "Data/Json/LevelScriptData/fixture.byte", 7, 3]);
  db.run(READING_INSERT.track, ["tl_fixture", JSON.stringify(TRACK)]);
  for (const [path, data] of RESOURCES) db.run(READING_INSERT.resource, [path, data]);
}

/** Build the fixture in a private temporary directory and return it in memory. */
export function buildFixture(): FixtureBuild {
  const work = mkdtempSync(join(tmpdir(), "efdp-fixture-"));
  try {
    const indexes = Object.fromEntries(
      GROUP_ORDER.map((group) => [
        group,
        createHash("sha256").update("index-" + group).digest("hex"),
      ]),
    );
    const selected = selectedFingerprint(fixtureEntries());
    const databasePath = join(work, "endfield.sqlite");
    const db = createReadingDatabase(databasePath);
    createReadingIndexes(db);
    let snapshot: string;
    let coverage: string;
    try {
      fill(db);
      snapshot = stampIdentity(db, { rules: RULES, region: READING_REGION, selected, indexes });
      coverage = serializeCoverage(
        coverageDocument(
          { rules: RULES, region: READING_REGION, selected, snapshot },
          { level: 1, ok: 0 },
          db,
        ),
      );
    } finally {
      db.close();
    }
    const manifest = packageDatabase(work, coverage, {
      identity: { rules: RULES, region: READING_REGION, selected, indexes, snapshot },
      versions: { launcher: "0.0.0", game: "0.0", res: "fixture_1_main_1", main: "1", initial: "1" },
      revision: 1,
      producer: { name: "endfield-data-pipeline", version: "fixture", commit: null },
    });
    const database = readFileSync(databasePath);
    const gzip = readFileSync(join(work, READING_GZIP_NAME));
    return {
      database,
      gzip,
      coverage,
      manifest,
      write(dir) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, READING_MANIFEST_NAME), JSON.stringify(manifest, null, 2));
        writeFileSync(join(dir, READING_COVERAGE_NAME), coverage);
        writeFileSync(join(dir, READING_GZIP_NAME), gzip);
      },
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
