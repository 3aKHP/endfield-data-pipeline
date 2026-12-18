/**
 * Timed dialogue tracks: for each playable asset, the clips and options with
 * their time codes. The times are only meaningful inside their own track.
 */
import type { Database } from "bun:sqlite";
import { clips } from "../formats/clips.js";
import { PLAYABLE_TRACK, locate } from "../formats/locator.js";
import { READING_INSERT } from "../database.js";
import type { BuildReader } from "../tables.js";
import { describe } from "./graphs.js";

export interface CinemaStats {
  wanted: number;
  found: number;
  lines: number;
  missing: number;
  choices: number;
  unlinked: number;
  failed: number;
  sample: Array<{ name: string; error: string }>;
}

export function indexCinema(
  db: Database,
  reader: BuildReader,
  paths: Buffer,
  manifest: Buffer,
): CinemaStats {
  const location = locate(paths, manifest, PLAYABLE_TRACK);
  const tracks: Record<string, Record<string, unknown>> = {};
  const failures: Array<{ name: string; error: string }> = [];
  let lines = 0;
  let missing = 0;
  let choices = 0;
  let unlinked = 0;
  for (const [path, file] of location.found) {
    const name = path.split("/").at(-1)!.replace(/_Actor\.playable$/i, "");
    try {
      const payload = reader.bundle(file);
      if (!payload.includes(path.toLowerCase())) throw new Error("path mismatch");
      const data = clips(payload);
      // Two assets with one track name cannot both be the right one.
      if (tracks[name]) {
        tracks[name]!.ambiguous = true;
        tracks[name]!.duplicate = path;
        continue;
      }
      tracks[name] = { path, file, ...data };
      lines += data.clips.length;
      missing += data.unmatched;
      choices += data.optionCount;
      unlinked += data.unlinked.length;
    } catch (error) {
      failures.push({ name, error: describe(error) });
    }
  }
  if (!lines || failures.length || location.wanted !== location.found.size) {
    throw new Error("incomplete cinematic extraction");
  }
  const insert = db.prepare(READING_INSERT.track);
  for (const [id, data] of Object.entries(tracks)) {
    insert.run(id, JSON.stringify(data));
  }
  return {
    wanted: location.wanted,
    found: location.found.size,
    lines,
    missing,
    choices,
    unlinked,
    failed: failures.length,
    sample: failures.slice(0, 3),
  };
}
