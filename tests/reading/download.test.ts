import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadAnonymous } from "../../src/reading/download.js";

function withFetch(impl: (url: string | URL | Request, init?: RequestInit) => Promise<Response>): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = impl as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function tempDir(): { dir: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "efdp-download-"));
  return { dir, restore: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("anonymous download", () => {
  test("writes the announced bytes and reports the size", async () => {
    const { dir, restore } = tempDir();
    const undo = withFetch(
      async () => new Response("0123456789", { status: 200, headers: { "Content-Length": "10" } }),
    );
    try {
      const target = join(dir, "asset");
      const size = await downloadAnonymous("https://example.invalid/a", target, 100, { stallMs: 5_000 });
      expect(size).toBe(10);
      expect(readFileSync(target, "utf8")).toBe("0123456789");
    } finally {
      undo();
      restore();
    }
  });

  test("a transfer that stops making progress fails instead of hanging", async () => {
    const { dir, restore } = tempDir();
    // One chunk, then silence. The fake honours the abort signal the way the
    // real fetch does: it errors the body stream with the abort reason.
    const undo = withFetch((async (_url: string | URL | Request, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch);
    try {
      await expect(
        downloadAnonymous("https://example.invalid/a", join(dir, "asset"), 100, { stallMs: 50 }),
      ).rejects.toThrow(/no progress/);
    } finally {
      undo();
      restore();
    }
  });
});
