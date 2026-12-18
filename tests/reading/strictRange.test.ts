import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  RangeFetchError,
  StrictFetcher,
  mapLimit,
  parseRetryAfter,
  type FetchFailure,
} from "../../src/cdn/strictRange.js";

type Handler = (init: RequestInit) => Response | Promise<Response>;

interface Stub {
  fetcher: typeof fetch;
  calls: RequestInit[];
}

function stub(handler: Handler): Stub {
  const calls: RequestInit[] = [];
  const fetcher = (async (_input: string | URL | Request, init: RequestInit = {}) => {
    calls.push(init);
    return handler(init);
  }) as typeof fetch;
  return { fetcher, calls };
}

const URL_ = "https://cdn.example/group/AAA.chk";
const partial = (body: string, start: number, end: number, total: number, extra: Record<string, string> = {}) =>
  new Response(body, {
    status: 206,
    headers: {
      "content-range": `bytes ${start}-${end}/${total}`,
      "content-length": String(body.length),
      ...extra,
    },
  });
const instant = { random: () => 1 };

async function failure(promise: Promise<unknown>): Promise<RangeFetchError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RangeFetchError) return error;
    throw error;
  }
  throw new Error("expected the request to fail");
}

describe("strict range fetcher", () => {
  test("accepts only an exact partial answer", async () => {
    const s = stub(() => partial("ok", 7, 8, 10));
    const fetcher = new StrictFetcher({ ...s, ...instant });
    const body = await fetcher.range(URL_, 7, 2, 10);
    expect(body.toString()).toBe("ok");
    const headers = s.calls[0]!.headers as Record<string, string>;
    expect(headers["Range"]).toBe("bytes=7-8");
    expect(headers["Accept-Encoding"]).toBe("identity");
    expect(fetcher.stats).toEqual({ requests: 1, retries: 0, bytes: 2 });
  });

  test("rejects a Content-Range that does not answer the request", async () => {
    const cases: Array<[Response, FetchFailure]> = [
      [partial("ok", 0, 1, 10), "range"],
      [partial("ok", 7, 9, 10), "range"],
      [partial("ok", 7, 8, 8), "range"],
      [new Response("ok", { status: 206 }), "range"],
      [partial("ok", 7, 8, 11), "range"],
    ];
    for (const [response, kind] of cases) {
      const s = stub(() => response);
      const error = await failure(new StrictFetcher(s).range(URL_, 7, 2, 10));
      expect(error.kind).toBe(kind);
      expect(error.retryable).toBe(false);
      expect(s.calls).toHaveLength(1);
    }
  });

  test("a 200 full-body fallback is refused without retrying", async () => {
    const s = stub(() => new Response("0123456789", { status: 200 }));
    const error = await failure(new StrictFetcher(s).range(URL_, 7, 2));
    expect(error.kind).toBe("status");
    expect(error.message).toMatch(/full body/);
    expect(s.calls).toHaveLength(1);
  });

  test("other client errors are final", async () => {
    for (const status of [400, 403, 404, 416]) {
      const s = stub(() => new Response("", { status }));
      const error = await failure(new StrictFetcher(s).range(URL_, 7, 2));
      expect(error.kind).toBe("status");
      expect(s.calls).toHaveLength(1);
    }
  });

  test("a truncated or oversized body is final", async () => {
    const short = stub(() => partial("o", 7, 8, 10));
    expect((await failure(new StrictFetcher(short).range(URL_, 7, 2))).kind).toBe("length");
    expect(short.calls).toHaveLength(1);
    const long = stub(() =>
      new Response("oops", { status: 206, headers: { "content-range": "bytes 7-8/10" } }),
    );
    expect((await failure(new StrictFetcher(long).range(URL_, 7, 2))).kind).toBe("length");
    expect(long.calls).toHaveLength(1);
    const declared = stub(() => partial("ok", 7, 8, 10, { "content-length": "3" }));
    expect((await failure(new StrictFetcher(declared).range(URL_, 7, 2))).kind).toBe("length");
  });

  test("rate limiting and server faults are retried with bounded backoff", async () => {
    const sleeps: number[] = [];
    const limits = { ...instant, sleep: async (ms: number) => { sleeps.push(ms); } };
    let n = 0;
    const limited = stub(() =>
      n++ === 0 ? new Response("", { status: 429, headers: { "retry-after": "2" } }) : partial("ok", 7, 8, 10),
    );
    const fetcher = new StrictFetcher({ ...limited, ...limits });
    expect((await fetcher.range(URL_, 7, 2)).toString()).toBe("ok");
    expect(fetcher.stats.retries).toBe(1);
    expect(sleeps).toEqual([2000]);

    n = 0;
    sleeps.length = 0;
    const failing = stub(() => (n++ < 3 ? new Response("", { status: 503 }) : partial("ok", 7, 8, 10)));
    const resilient = new StrictFetcher({ ...failing, ...limits });
    expect((await resilient.range(URL_, 7, 2)).toString()).toBe("ok");
    expect(resilient.stats.retries).toBe(3);
    expect(sleeps).toEqual([500, 1000, 2000]);
  });

  test("retries stop at the attempt cap", async () => {
    const s = stub(() => new Response("", { status: 500 }));
    const fetcher = new StrictFetcher({ ...s, ...instant, sleep: async () => {}, attempts: 3 });
    const error = await failure(fetcher.range(URL_, 7, 2));
    expect(error.kind).toBe("attempts");
    expect(fetcher.stats.requests).toBe(3);
    expect(fetcher.stats.retries).toBe(2);
  });

  test("backoff windows are capped and jittered", async () => {
    const sleeps: number[] = [];
    const s = stub(() => new Response("", { status: 429, headers: { "retry-after": "3600" } }));
    const fetcher = new StrictFetcher({
      ...s,
      random: () => 0.5,
      sleep: async (ms: number) => { sleeps.push(ms); },
      attempts: 2,
    });
    await failure(fetcher.range(URL_, 7, 2));
    // Half of the capped window, never the hour the server asked for.
    expect(sleeps).toEqual([15000]);
  });

  test("network faults and timeouts are retryable", async () => {
    let n = 0;
    const flaky = stub(() => {
      if (n++ === 0) throw new TypeError("connection reset");
      return partial("ok", 7, 8, 10);
    });
    expect((await new StrictFetcher({ ...flaky, ...instant }).range(URL_, 7, 2)).toString()).toBe("ok");
    const hanging = stub(
      (init) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const error = await failure(
      new StrictFetcher({ ...hanging, ...instant, sleep: async () => {}, timeoutMs: 20, attempts: 2 }).range(URL_, 7, 2),
    );
    expect(error.kind).toBe("attempts");
  });

  test("request and byte budgets are enforced", async () => {
    const s = stub(() => new Response("", { status: 503 }));
    const capped = new StrictFetcher({ ...s, ...instant, sleep: async () => {}, maxRequests: 2 });
    const error = await failure(capped.range(URL_, 7, 2));
    expect(error.kind).toBe("budget");
    expect(capped.stats.requests).toBe(2);

    const ok = stub(() => partial("ok", 0, 1, 10));
    const bytes = new StrictFetcher({ ...ok, maxBytes: 3 });
    await bytes.range(URL_, 0, 2);
    expect((await failure(bytes.range(URL_, 0, 2))).kind).toBe("budget");
    expect(bytes.stats.requests).toBe(1);
  });

  test("whole-file downloads check size and digest", async () => {
    const body = Buffer.from("catalog");
    const md5 = createHash("md5").update(body).digest("hex").toUpperCase();
    const good = stub(() => new Response(body));
    expect((await new StrictFetcher(good).whole(URL_, { size: body.length, md5 })).equals(body)).toBe(true);
    const wrong = stub(() => new Response("katolog"));
    expect((await failure(new StrictFetcher(wrong).whole(URL_, { size: body.length, md5 }))).kind).toBe("digest");
    const short = stub(() => new Response("cat"));
    expect((await failure(new StrictFetcher(short).whole(URL_, { size: body.length }))).kind).toBe("length");
    const declared = stub(() => new Response(body, { headers: { "content-length": "99" } }));
    expect((await failure(new StrictFetcher(declared).whole(URL_, { size: body.length }))).kind).toBe("length");
  });

  test("invalid ranges never reach the network", async () => {
    const s = stub(() => partial("ok", 7, 8, 10));
    expect((await failure(new StrictFetcher(s).range(URL_, -1, 2))).kind).toBe("range");
    expect((await failure(new StrictFetcher(s).range(URL_, 7, 0))).kind).toBe("range");
    expect(s.calls).toHaveLength(0);
  });
});

describe("helpers", () => {
  test("Retry-After is read as seconds or a date", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThan(3000);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });

  test("mapLimit keeps a lane count and propagates the first failure", async () => {
    let active = 0;
    let peak = 0;
    const seen: number[] = [];
    await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push(n);
      active--;
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    await expect(
      mapLimit([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(mapLimit([1], 0, async () => undefined)).rejects.toThrow();
  });
});
