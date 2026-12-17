import {
  HG_CN_CHANNEL,
  HG_CN_GAME_APP_CODE,
  HG_CN_LAUNCHER_API,
  HG_CN_LAUNCHER_APP_CODE,
  HG_CN_SUB_CHANNEL,
} from "../config.js";

export interface LatestGameInfo {
  version: string;
  gameVersion: string;
  randStr: string;
}

export interface GameResourceEntry {
  name: string;
  version: string;
  path: string;
}

export interface LatestGameResources {
  gameVersion: string;
  version: string;
  resVersion: string;
  resources: GameResourceEntry[];
}

async function fetchJsonWithRetry<T>(
  url: string,
  retries = 3,
  timeoutMs = 20_000,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "User-Agent": "Mozilla/5.0" },
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText} for ${url}`);
      }
      return (await resp.json()) as T;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await Bun.sleep(attempt * 1000);
      }
    }
  }
  throw new Error(
    `Failed to fetch ${url} after ${retries} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

export async function fetchLatestCnGame(): Promise<LatestGameInfo> {
  const params = new URLSearchParams({
    appcode: HG_CN_GAME_APP_CODE,
    launcher_appcode: HG_CN_LAUNCHER_APP_CODE,
    channel: String(HG_CN_CHANNEL),
    sub_channel: String(HG_CN_SUB_CHANNEL),
    launcher_sub_channel: String(HG_CN_SUB_CHANNEL),
    disk_type: "0",
    patch_encrypt: "true",
  });
  const data = await fetchJsonWithRetry<{
    version?: string;
    pkg?: { file_path?: string };
  }>(`${HG_CN_LAUNCHER_API}/game/get_latest?${params.toString()}`);

  const version = data.version?.trim();
  const filePath = data.pkg?.file_path?.trim();
  if (!version || !filePath) {
    throw new Error(
      `Unexpected /game/get_latest response: missing version or pkg.file_path`,
    );
  }
  const match = /_([^/]+)\/.+?$/.exec(filePath);
  const randStr = match?.[1];
  if (!randStr) {
    throw new Error(
      `Could not extract rand_str from pkg.file_path: ${filePath}`,
    );
  }
  const gameVersion = version.split(".").slice(0, 2).join(".");
  return { version, gameVersion, randStr };
}

export async function fetchLatestCnResources(
  game: LatestGameInfo,
): Promise<LatestGameResources> {
  const params = new URLSearchParams({
    appcode: HG_CN_GAME_APP_CODE,
    game_version: game.gameVersion,
    version: game.version,
    platform: "Windows",
    rand_str: game.randStr,
  });
  const data = await fetchJsonWithRetry<{
    res_version?: string;
    resources?: Array<{ name?: string; version?: string; path?: string }>;
  }>(`${HG_CN_LAUNCHER_API}/game/get_latest_resources?${params.toString()}`);

  const resVersion = data.res_version?.trim();
  const resources = (data.resources ?? [])
    .filter((r): r is GameResourceEntry =>
      Boolean(r.name && r.version && r.path),
    )
    .map((r) => ({
      name: r.name,
      version: r.version,
      path: r.path.replace(/\/+$/, ""),
    }));

  if (!resVersion || resources.length === 0) {
    throw new Error(
      "Unexpected /game/get_latest_resources response: missing res_version or resources",
    );
  }

  return {
    gameVersion: game.gameVersion,
    version: game.version,
    resVersion,
    resources,
  };
}
