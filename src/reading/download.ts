/**
 * Anonymous, bounded downloads for the acceptance step after an upload: no
 * credentials are ever attached, redirects are followed a limited number of
 * times and only over HTTPS, the size is capped before anything is written,
 * and a transfer that stops making progress fails instead of hanging until
 * the job timeout.
 */
import { closeSync, openSync, writeSync } from "node:fs";

/** A release asset download is one redirect away from the page host. */
const MAX_REDIRECTS = 3;
const USER_AGENT = "endfield-data-pipeline";
/** Same per-request budget as the strict range fetcher. */
const DEFAULT_STALL_MS = 60_000;

export interface DownloadLimits {
  /** Abort when no bytes have arrived for this long. */
  stallMs?: number;
}

function redact(url: string): string {
  const query = url.indexOf("?");
  return query < 0 ? url : url.slice(0, query);
}

async function open(url: string, signal: AbortSignal): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop++) {
    if (new URL(current).protocol !== "https:") {
      throw new Error(`refusing a download that is not HTTPS: ${redact(current)}`);
    }
    const response = await fetch(current, {
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "identity" },
      signal,
    });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || hop >= MAX_REDIRECTS) {
      throw new Error(`too many redirects downloading ${redact(url)}`);
    }
    current = new URL(location, current).toString();
  }
}

/**
 * Download `url` to a new file and return the number of bytes written. Fails
 * as soon as the transfer exceeds `maxBytes`, or once it has made no progress
 * for `limits.stallMs`.
 */
export async function downloadAnonymous(
  url: string,
  target: string,
  maxBytes: number,
  limits: DownloadLimits = {},
): Promise<number> {
  const stallMs = limits.stallMs ?? DEFAULT_STALL_MS;
  const controller = new AbortController();
  const stall = () => controller.abort(new Error(`download of ${redact(url)} made no progress for ${stallMs} ms`));
  let timer = setTimeout(stall, stallMs);
  try {
    const response = await open(url, controller.signal);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status} downloading ${redact(url)}`);
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`download of ${redact(url)} declares ${declared} bytes, more than ${maxBytes}`);
    }
    const fd = openSync(target, "wx", 0o600);
    let size = 0;
    try {
      if (response.body) {
        for await (const chunk of response.body) {
          clearTimeout(timer);
          timer = setTimeout(stall, stallMs);
          size += chunk.length;
          if (size > maxBytes) {
            throw new Error(`download of ${redact(url)} exceeds ${maxBytes} bytes`);
          }
          writeSync(fd, chunk);
        }
      }
    } finally {
      closeSync(fd);
    }
    return size;
  } finally {
    clearTimeout(timer);
  }
}
