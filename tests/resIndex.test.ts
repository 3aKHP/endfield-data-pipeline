import { describe, expect, test } from "bun:test";
import {
  computeVfsContentFingerprint,
  parseResIndexText,
} from "../src/cdn/resIndex.js";

function encryptResIndexForTest(plainJson: string, key: string): string {
  const data = Buffer.from(plainJson, "utf-8");
  const keyBytes = Buffer.from(key, "utf-8");
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    out[i] = (data[i]! + keyBytes[i % keyBytes.length]!) % 256;
  }
  return Buffer.from(out).toString("base64");
}

describe("resIndex", () => {
  test("decrypts base64 + Vigenere index payload", () => {
    const key = "test-key";
    const payload = JSON.stringify({
      files: [
        { name: "VFS/42A8FCA6/42A8FCA6.blc", md5: "abcd", size: 123 },
      ],
    });
    const encoded = encryptResIndexForTest(payload, key);
    const parsed = parseResIndexText(encoded, key);
    expect(parsed.files).toEqual([
      { name: "VFS/42A8FCA6/42A8FCA6.blc", md5: "ABCD", size: 123 },
    ]);
  });

  test("content fingerprint is order-independent and case-normalized", () => {
    const a = computeVfsContentFingerprint([
      { name: "b.chk", md5: "aa", size: 20 },
      { name: "a.blc", md5: "bb", size: 10 },
    ]);
    const b = computeVfsContentFingerprint([
      { name: "a.blc", md5: "BB", size: 10 },
      { name: "b.chk", md5: "AA", size: 20 },
    ]);
    expect(a).toBe(b);
    expect(a).toHaveLength(64);
  });
});
