/**
 * Versioned character eligibility governance (`config/artwork-eligibility.json`).
 *
 * Replaces the unsafe "present in CharacterTable => released" assumption with
 * an independent 3-state classifier (`released | preload | unknown`). Public
 * eligibility files contain ONLY publicly verifiable released character IDs
 * and placeholder exclusions — never preloaded character names or paths.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ArtworkContractError,
  sha256Hex,
  type ArtworkEligibilityMeta,
} from "./contract.js";
import { parseJsonNoDuplicateKeys } from "./strictJson.js";

export const ELIGIBILITY_SCHEMA = "efdp-artwork-eligibility/v1";

export type CharacterEligibility = "released" | "preload" | "unknown" | "excluded_placeholder";

export interface ArtworkEligibilityConfig {
  schema: typeof ELIGIBILITY_SCHEMA;
  rulesVersion: number;
  region: string;
  releasedCharacters: ReadonlySet<string>;
  excludedCharacterIds: ReadonlySet<string>;
  excludedPosterFiles: ReadonlySet<string>;
  meta: ArtworkEligibilityMeta;
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_ELIGIBILITY_PATH = join(REPO_ROOT, "config", "artwork-eligibility.json");

function asStringSet(value: unknown, label: string): Set<string> {
  if (!Array.isArray(value)) {
    throw new ArtworkContractError(`${label} must be an array of strings`);
  }
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) {
      throw new ArtworkContractError(`${label} contains an invalid entry`);
    }
    if (out.has(item)) {
      throw new ArtworkContractError(`${label} contains duplicate entry: ${item}`);
    }
    out.add(item);
  }
  return out;
}

/** Parse and validate an eligibility JSON buffer, computing its SHA-256 digest. */
export function parseEligibilityConfig(rawBytes: Uint8Array): ArtworkEligibilityConfig {
  const allowlistSha256 = sha256Hex(rawBytes);
  const parsed: unknown = parseJsonNoDuplicateKeys(
    new TextDecoder().decode(rawBytes),
    "artwork-eligibility.json",
  );
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ArtworkContractError("eligibility config must be a JSON object");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.schema !== ELIGIBILITY_SCHEMA) {
    throw new ArtworkContractError(`unsupported eligibility schema: ${String(rec.schema)}`);
  }
  const rulesVersion = rec.rulesVersion;
  if (typeof rulesVersion !== "number" || !Number.isSafeInteger(rulesVersion) || rulesVersion < 1) {
    throw new ArtworkContractError(`invalid eligibility rulesVersion: ${String(rulesVersion)}`);
  }
  if (typeof rec.region !== "string" || rec.region.length === 0) {
    throw new ArtworkContractError("eligibility region must be a non-empty string");
  }

  const releasedCharacters = asStringSet(rec.releasedCharacters, "releasedCharacters");
  const excludedCharacterIds = asStringSet(rec.excludedCharacterIds, "excludedCharacterIds");
  const excludedPosterFiles = asStringSet(rec.excludedPosterFiles, "excludedPosterFiles");

  if (releasedCharacters.size === 0) {
    throw new ArtworkContractError("releasedCharacters must not be empty");
  }
  for (const id of excludedCharacterIds) {
    if (releasedCharacters.has(id)) {
      throw new ArtworkContractError(`character ${id} cannot be both released and excluded`);
    }
  }

  return {
    schema: ELIGIBILITY_SCHEMA,
    rulesVersion,
    region: rec.region,
    releasedCharacters,
    excludedCharacterIds,
    excludedPosterFiles,
    meta: { rulesVersion, allowlistSha256 },
  };
}

/** Load the versioned eligibility allowlist from disk. */
export function loadEligibilityConfig(
  path: string = DEFAULT_ELIGIBILITY_PATH,
): ArtworkEligibilityConfig {
  return parseEligibilityConfig(readFileSync(path));
}

/**
 * Independent 3-state (+ explicit placeholder exclusion) eligibility classifier:
 * - Explicitly excluded placeholder (e.g. `chr_9000_endmin`) -> `excluded_placeholder`
 * - In allowlist -> `released` (even if its bundle happens to be locked; the gate catches that!)
 * - Not in allowlist + ALL located assets are embargo-encrypted (`bflags & 0x80`) -> `preload`
 * - Not in allowlist + any unencrypted asset / mixed lock state / no assets -> `unknown` (halts automated publish)
 */
export function classifyCharacterEligibility(
  config: ArtworkEligibilityConfig,
  charId: string,
  allAssetsLockedEncrypted: boolean,
): CharacterEligibility {
  if (config.excludedCharacterIds.has(charId)) return "excluded_placeholder";
  if (config.releasedCharacters.has(charId)) return "released";
  if (allAssetsLockedEncrypted) return "preload";
  return "unknown";
}
