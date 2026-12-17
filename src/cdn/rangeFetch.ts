/**
 * Selective HTTP Range fetcher for VFS chunks on HG CDN.
 *
 * Uses `Range: bytes=start-end` to pull only the exact logical file slice from
 * a `.chk` chunk, keeping network transfer minimal (~40–60 MiB instead of the
 * full 227+ MiB Table group or 50+ GiB game client).
 */

export async function fetchBytesWithRetry(
  url: string,
  options: {
    range?: { start: number; length: number };
    retries?: number;
    timeoutMs?: number;
  } = {},
): Promise<Uint8Array> {
  const retries = options.retries ?? 3;
  const timeoutMs = options.timeoutMs ?? 60_000;
  let lastError: unknown;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const headers: Record<string, string> = { "User-Agent": "Mozilla/5.0" };
      if (options.range) {
        const end = options.range.start + options.range.length - 1;
        headers.Range = `bytes=${options.range.start}-${end}`;
      }
      const resp = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (options.range) {
        if (resp.status === 206) {
          const buf = new Uint8Array(await resp.arrayBuffer());
          if (buf.length !== options.range.length) {
            throw new Error(
              `Range response length mismatch for ${url}: expected ${options.range.length}, got ${buf.length}`,
            );
          }
          return buf;
        }
        if (resp.status === 200) {
          // Graceful fallback if an edge proxy strips Range headers
          const full = new Uint8Array(await resp.arrayBuffer());
          const slice = full.subarray(
            options.range.start,
            options.range.start + options.range.length,
          );
          if (slice.length !== options.range.length) {
            throw new Error(
              `Fallback slice out of bounds for ${url}: expected ${options.range.length}, got ${slice.length}`,
            );
          }
          return new Uint8Array(slice);
        }
        throw new Error(
          `HTTP ${resp.status} ${resp.statusText} for ranged ${url}`,
        );
      }

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText} for ${url}`);
      }
      return new Uint8Array(await resp.arrayBuffer());
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await Bun.sleep(attempt * 1500);
      }
    }
  }

  throw new Error(
    `Failed to fetch ${url} after ${retries} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}
