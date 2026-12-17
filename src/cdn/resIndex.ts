import { createHash } from "node:crypto";
import { HG_RES_INDEX_KEY } from "../config.js";

export interface ResIndexFileEntry {
  name: string;
  md5: string;
  size: number;
}

export interface ResIndexManifest {
  files: ResIndexFileEntry[];
}

export function decryptResIndexPayload(
  base64Text: string,
  key: string = HG_RES_INDEX_KEY,
): Uint8Array {
  const raw = new Uint8Array(Buffer.from(base64Text.trim(), "base64"));
  const keyBytes = Buffer.from(key, "utf-8");
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    out[i] = (raw[i]! - keyBytes[i % keyBytes.length]! + 256) % 256;
  }
  return out;
}

export function parseResIndexText(
  base64Text: string,
  key: string = HG_RES_INDEX_KEY,
): ResIndexManifest {
  const decrypted = decryptResIndexPayload(base64Text, key);
  const parsed = JSON.parse(Buffer.from(decrypted).toString("utf-8")) as {
    files?: unknown;
  };
  if (!Array.isArray(parsed.files)) {
    throw new Error("Decrypted resource index missing files array");
  }
  const files: ResIndexFileEntry[] = [];
  for (const item of parsed.files) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as ResIndexFileEntry).name === "string" &&
      typeof (item as ResIndexFileEntry).md5 === "string" &&
      typeof (item as ResIndexFileEntry).size === "number"
    ) {
      files.push({
        name: (item as ResIndexFileEntry).name,
        md5: (item as ResIndexFileEntry).md5.toUpperCase(),
        size: (item as ResIndexFileEntry).size,
      });
    }
  }
  return { files };
}

export async function fetchResIndex(
  resourceBasePath: string,
  indexFileName: "index_main.json" | "index_initial.json",
  retries = 3,
): Promise<ResIndexManifest> {
  const url = `${resourceBasePath}/${indexFileName}`;
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
        headers: { "User-Agent": "Mozilla/5.0" },
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText} for ${url}`);
      }
      const text = await resp.text();
      return parseResIndexText(text);
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await Bun.sleep(attempt * 1000);
      }
    }
  }
  throw new Error(
    `Failed to fetch ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/**
 * Compute a deterministic SHA-256 content fingerprint over a subset of VFS index
 * entries (order-independent, mirrors `akdp-hot-update-fingerprint/v1`).
 */
export function computeVfsContentFingerprint(
  entries: readonly ResIndexFileEntry[],
): string {
  const canonical = [...entries]
    .map((e) => `${e.name}\t${e.md5.toUpperCase()}\t${e.size}`)
    .sort();
  return createHash("sha256").update(canonical.join("\n")).digest("hex");
}
