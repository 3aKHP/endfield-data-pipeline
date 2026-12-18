/**
 * Chat conversations (`SNS`): their graph, the text of every node and the
 * labels of every option. Media parameters are kept as references only.
 */
import type { Database } from "bun:sqlite";
import { READING_INSERT } from "../database.js";
import { at, entriesOf, rowOf, str, valuesOf, wordOf } from "../json.js";
import type { BuildReader } from "../tables.js";
import type { AddOrigin } from "./origins.js";

export interface SnsChoice {
  id: string;
  label: string;
  to: unknown;
}

export interface SnsNode {
  actor: unknown;
  body: string | null;
  contentType: unknown;
  /** Parameters of an image message; absent for text. */
  mediaRefs?: unknown;
  end: unknown;
  next: unknown;
  choices: SnsChoice[];
}

/** The administrator's speaker name in the tables. */
const ADMIN = "管理员";
const NO_TEXT = "〔无文字〕";

export function indexSns(db: Database, reader: BuildReader, add: AddOrigin): void {
  const options = reader.table("SNSDialogOptionTable");
  const chats = reader.table("SNSChatTable");
  const cn = reader.cached("I18nTextTable_CN");
  const insert = db.prepare(READING_INSERT.sns);

  for (const [id, value] of entriesOf(reader.table("SNSDialogTable"))) {
    const content = at(value, "dialogContentData");
    const nodes: Record<string, SnsNode> = {};
    // Exactly one node neither ends the conversation nor follows another.
    const start = valuesOf(content).filter(
      (n) => !at(n, "isEnd") && !at(n, "preContentId"),
    );
    if (start.length !== 1) {
      throw new Error(`SNS conversation ${id} has ${start.length} start nodes`);
    }
    for (const [k, node] of entriesOf(content)) {
      const speaker = at(node, "speaker");
      const actor =
        speaker === "endmin" ? ADMIN : wordOf(cn, at(rowOf(chats, speaker), "name.id")) || speaker;
      add(at(node, "content"), "sns", `SNSDialogTable/${id}/${k}`, id, actor, at(node, "contentId"));
      const choices = valuesOf(at(node, "dialogOptionIds")).map((key): SnsChoice => {
        const option = rowOf(options, key) ?? {};
        add(
          at(option, "optionDesc"),
          "sns-option",
          `SNSDialogOptionTable/${String(key)}`,
          id,
          ADMIN,
          at(node, "contentId"),
        );
        return {
          id: String(key),
          label: wordOf(cn, at(option, "optionDesc.id")) || str(at(option, "optionResPath")) || NO_TEXT,
          to: at(option, "optionNextContentId"),
        };
      });
      nodes[k] = {
        actor,
        body: wordOf(cn, at(node, "content.id")) || null,
        contentType: at(node, "contentType"),
        mediaRefs: at(node, "contentType") === 2 ? (at(node, "contentParam") ?? []) : undefined,
        end: at(node, "isEnd"),
        next: at(node, "nextContentId"),
        choices,
      };
    }
    insert.run(id, JSON.stringify({ start: at(start[0], "contentId"), nodes }));
  }
}
