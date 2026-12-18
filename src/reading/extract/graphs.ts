/**
 * Dialogue trees: where level scripts refer to them, and their nodes and
 * connections as the client stores them.
 *
 * Script references are byte patterns in binary level scripts, so they are
 * only candidates ("constant" pattern). A tree that cannot be read in full is
 * counted as a failure and stops the build rather than being dropped silently.
 */
import type { Database } from "bun:sqlite";
import { references } from "../formats/evidence.js";
import { MAX_BUNDLE, dialogTree, locate } from "../formats/locator.js";
import { READING_INSERT } from "../database.js";
import { GROUPS } from "../groups.js";
import { at } from "../json.js";
import type { BuildReader } from "../tables.js";

export interface GraphStats {
  /** Level script files scanned for scene references. */
  scripts: number;
  /** String-constant candidates found in them. */
  hits: number;
  stride: number;
  pool: number;
  wanted: number;
  matched: number;
  ok: number;
  bytes: number;
  failures: Array<[string, number]>;
  kinds: Array<[string, number]>;
}

/** First line of an error, shortened: enough to group failures by cause. */
export function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]!.slice(0, 120);
}

function tally(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

interface GraphNode {
  id: unknown;
  kind: string;
  cinematic?: unknown;
  content?: unknown;
  lines: string[];
  options: string[];
}

export function indexGraphs(
  db: Database,
  reader: BuildReader,
  paths: Buffer,
  manifest: Buffer,
): GraphStats {
  const script = db.prepare(READING_INSERT.script);
  const graph = db.prepare(READING_INSERT.graph);
  const pool = reader.strings();
  let scripts = 0;
  let hits = 0;
  // Candidate string constant: tag 4, uint32 pool index, -1, 0, -2.
  for (const file of reader.source.names(GROUPS.json)) {
    if (!file.startsWith("Data/Json/LevelScriptData/")) continue;
    scripts++;
    const bytes = reader.source.read(GROUPS.json, file);
    for (const reference of references(bytes, pool.all)) {
      if (reference.pattern !== "constant") continue;
      script.run(reference.id, file, reference.pos, reference.poolIndex);
      hits++;
    }
  }

  const location = locate(paths, manifest);
  const failures = new Map<string, number>();
  const kinds = new Map<string, number>();
  let bytes = 0;
  let ok = 0;
  for (const [path, file] of location.found) {
    try {
      const entry = reader.bundleEntry(file);
      if (!entry || entry.length > MAX_BUNDLE) throw new Error("missing or oversize bundle");
      const { name, tree } = dialogTree(reader.bundle(file), path);
      bytes += entry.length;
      if (!Array.isArray(tree.nodes) || !Array.isArray(tree.connections)) {
        throw new Error("non-graph");
      }
      const nodes: GraphNode[] = (tree.nodes as unknown[]).map((node, index) => {
        const declared = at(node, "$type");
        if (typeof declared !== "string") throw new Error("node without a type");
        const kind = declared.split(".").at(-1)!;
        tally(kinds, kind);
        const raw = JSON.stringify(node);
        return {
          id: at(node, "$id") ?? `unbound-${index}`,
          kind,
          cinematic: kind === "DialogTreeCinematicNode" ? at(node, "_actionData.name") : undefined,
          content: at(node, "_contentNodeData.contentActionData.contentTrunkId") || undefined,
          lines: [...raw.matchAll(/"_trunkId":"([^"]+)"/g)].map((m) => m[1]!),
          options: [...raw.matchAll(/"_optionId":"([^"]+)"/g)].map((m) => m[1]!),
        };
      });
      const edges = (tree.connections as unknown[]).map(
        (edge) => [at(edge, "_sourceNode.$ref") ?? null, at(edge, "_targetNode.$ref") ?? null],
      );
      graph.run(name, path, file, JSON.stringify({ type: tree.type, nodes, edges }));
      ok++;
    } catch (error) {
      tally(failures, describe(error).slice(0, 55));
    }
  }
  if (!ok || ok !== location.wanted) {
    throw new Error("Incomplete dialogue index; keeping previous snapshot");
  }
  return {
    scripts,
    hits,
    stride: pool.stride,
    pool: pool.all.length,
    wanted: location.wanted,
    matched: location.found.size,
    ok,
    bytes,
    failures: [...failures].slice(0, 8),
    kinds: [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 12),
  };
}
