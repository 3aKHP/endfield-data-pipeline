/**
 * Strict HTTP range fetcher for the reading pipeline.
 *
 * Unlike `rangeFetch.ts`, which serves the tables pipeline and tolerates a
 * `200` full-body fallback, this client accepts only an exact `206` whose
 * `Content-Range`, declared length and actual byte count all agree. Timeouts,
 * `429` and `5xx` are retried with bounded backoff; everything else, including
 * a truncated or oversized body, fails at once. Requests and bytes are capped.
 */

import { createHash } from "node:crypto";

export type FetchFailure =
  | "budget"
  | "status"
  | "range"
  | "length"
  | "digest"
  | "network"
  | "attempts";

export class RangeFetchError extends Error {
  constructor(
    readonly kind: FetchFailure,
    message: string,
    readonly retryable = false,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "RangeFetchError";
  }
}

export interface StrictFetchOptions {
  fetcher?: typeof fetch;
  /** Total tries per request, the first included. */
  attempts?: number;
  timeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxRequests?: number;
  maxBytes?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  userAgent?: string;
}

export interface FetchStats {
  requests: number;
  retries: number;
  bytes: number;
}

export const DEFAULT_FETCH_LIMITS = {
  attempts: 5,
  timeoutMs: 60_000,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  maxRequests: 20_000,
  maxBytes: 2 * 2 ** 30,
} as const;

const RETRYABLE_STATUS = (status: number): boolean => status === 429 || status >= 500;

/** `Retry-After` as a delay in milliseconds, when the header is usable. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/** Read a body, refusing the first byte beyond `limit`. */
async function readCapped(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > limit) {
      await discard(response);
      throw new RangeFetchError("length", `body is larger than the ${limit} bytes allowed`);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export class StrictFetcher {
  readonly stats: FetchStats = { requests: 0, retries: 0, bytes: 0 };
  private readonly attempts: number;
  private readonly timeoutMs: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxRequests: number;
  private readonly maxBytes: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(private readonly options: StrictFetchOptions = {}) {
    this.attempts = options.attempts ?? DEFAULT_FETCH_LIMITS.attempts;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_LIMITS.timeoutMs;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_FETCH_LIMITS.baseDelayMs;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_FETCH_LIMITS.maxDelayMs;
    this.maxRequests = options.maxRequests ?? DEFAULT_FETCH_LIMITS.maxRequests;
    this.maxBytes = options.maxBytes ?? DEFAULT_FETCH_LIMITS.maxBytes;
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.random = options.random ?? Math.random;
    if (this.attempts < 1) throw new Error("attempts must be at least 1");
  }

  private get fetcher(): typeof fetch {
    return this.options.fetcher ?? fetch;
  }

  private headers(extra: Record<string, string>): Record<string, string> {
    return {
      "User-Agent": this.options.userAgent ?? "Mozilla/5.0",
      ...extra,
    };
  }

  /** Send one request, counting it against the caps. Network faults are retryable. */
  private async send(url: string, headers: Record<string, string>): Promise<Response> {
    if (this.stats.requests >= this.maxRequests) {
      throw new RangeFetchError("budget", `request budget of ${this.maxRequests} exhausted`);
    }
    this.stats.requests++;
    try {
      return await this.fetcher(url, {
        headers: this.headers(headers),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new RangeFetchError(
        "network",
        `request to ${redact(url)} failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
  }

  private charge(bytes: number): void {
    this.stats.bytes += bytes;
    if (this.stats.bytes > this.maxBytes) {
      throw new RangeFetchError("budget", `byte budget of ${this.maxBytes} exceeded`);
    }
  }

  private statusError(url: string, response: Response): RangeFetchError {
    return new RangeFetchError(
      "status",
      `HTTP ${response.status} from ${redact(url)}`,
      RETRYABLE_STATUS(response.status),
      response.status === 429 || response.status === 503
        ? parseRetryAfter(response.headers.get("retry-after"))
        : undefined,
    );
  }

  /** Run `work`, retrying only the failures marked retryable. */
  private async attempt<T>(url: string, work: () => Promise<T>): Promise<T> {
    let last: RangeFetchError | undefined;
    for (let round = 1; round <= this.attempts; round++) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof RangeFetchError) || !error.retryable) throw error;
        last = error;
        if (round === this.attempts) break;
        this.stats.retries++;
        await this.sleep(this.delay(error, round));
      }
    }
    throw new RangeFetchError(
      "attempts",
      `${last?.message ?? "request"} (${this.attempts} attempts)`,
      false,
    );
  }

  private delay(error: RangeFetchError, round: number): number {
    // Full jitter over an exponentially growing window, capped; `Retry-After`
    // replaces the window when the server sent one.
    const window =
      error.retryAfterMs !== undefined
        ? Math.min(this.maxDelayMs, error.retryAfterMs)
        : Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (round - 1));
    return Math.floor(this.random() * window);
  }

  /**
   * Fetch exactly `length` bytes at `start`. `expectedTotal`, when known, is
   * the full size of the remote file and must appear in `Content-Range`.
   */
  async range(
    url: string,
    start: number,
    length: number,
    expectedTotal?: number,
  ): Promise<Buffer> {
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1) {
      throw new RangeFetchError("range", `invalid range ${start}+${length}`);
    }
    if (this.stats.bytes + length > this.maxBytes) {
      throw new RangeFetchError("budget", `byte budget of ${this.maxBytes} would be exceeded`);
    }
    const end = start + length - 1;
    return this.attempt(url, async () => {
      const response = await this.send(url, {
        Range: `bytes=${start}-${end}`,
        "Accept-Encoding": "identity",
      });
      if (response.status !== 206) {
        const error = this.statusError(url, response);
        await discard(response);
        // A `200` is the full-body fallback some proxies answer with: never accepted.
        if (response.status === 200) error.message = `full body instead of a range from ${redact(url)}`;
        throw error;
      }
      const header = response.headers.get("content-range");
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(header ?? "");
      if (!match) {
        await discard(response);
        throw new RangeFetchError("range", `missing or malformed Content-Range ${JSON.stringify(header)}`);
      }
      const total = Number(match[3]);
      const mismatch =
        Number(match[1]) !== start ||
        Number(match[2]) !== end ||
        total <= end ||
        (expectedTotal !== undefined && total !== expectedTotal);
      if (mismatch) {
        await discard(response);
        throw new RangeFetchError(
          "range",
          `Content-Range ${header} does not answer bytes ${start}-${end}` +
            (expectedTotal !== undefined ? ` of ${expectedTotal}` : ""),
        );
      }
      const declared = response.headers.get("content-length");
      if (declared !== null && Number(declared) !== length) {
        await discard(response);
        throw new RangeFetchError("length", `declared ${declared} bytes for a ${length}-byte range`);
      }
      const body = await readCapped(response, length);
      if (body.length !== length) {
        // A short body is a truncated transfer: retrying would hide it.
        throw new RangeFetchError("length", `received ${body.length} of ${length} bytes`);
      }
      this.charge(body.length);
      return body;
    });
  }

  /** Fetch a whole small file and check its declared size and MD5. */
  async whole(url: string, expected: { size: number; md5?: string }): Promise<Buffer> {
    if (!Number.isSafeInteger(expected.size) || expected.size < 0) {
      throw new RangeFetchError("length", "invalid expected size");
    }
    if (this.stats.bytes + expected.size > this.maxBytes) {
      throw new RangeFetchError("budget", `byte budget of ${this.maxBytes} would be exceeded`);
    }
    return this.attempt(url, async () => {
      const response = await this.send(url, { "Accept-Encoding": "identity" });
      if (!response.ok) {
        const error = this.statusError(url, response);
        await discard(response);
        throw error;
      }
      const declared = response.headers.get("content-length");
      if (declared !== null && Number(declared) !== expected.size) {
        await discard(response);
        throw new RangeFetchError(
          "length",
          `declared ${declared} bytes, index says ${expected.size}`,
        );
      }
      const body = await readCapped(response, expected.size);
      if (body.length !== expected.size) {
        throw new RangeFetchError(
          "length",
          `received ${body.length} of ${expected.size} bytes`,
        );
      }
      if (expected.md5 !== undefined) {
        const md5 = createHash("md5").update(body).digest("hex").toUpperCase();
        if (md5 !== expected.md5.toUpperCase()) {
          throw new RangeFetchError("digest", "catalog MD5 does not match the resource index");
        }
      }
      this.charge(body.length);
      return body;
    });
  }
}

/** Strip query strings, which can carry tokens, before a URL reaches a log. */
function redact(url: string): string {
  const query = url.indexOf("?");
  return query < 0 ? url : url.slice(0, query);
}

/** Run `work` over `items` with at most `limit` in flight, preserving failure. */
export async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (limit < 1) throw new Error("concurrency must be at least 1");
  let next = 0;
  let failure: unknown;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (failure === undefined) {
      const index = next++;
      if (index >= items.length) return;
      try {
        await work(items[index]!, index);
      } catch (error) {
        failure = error;
      }
    }
  });
  await Promise.all(lanes);
  if (failure !== undefined) throw failure;
}
