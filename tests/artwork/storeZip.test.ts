import { describe, expect, test } from "bun:test";
import {
  StoreZipError,
  buildStoreZip,
  memberPathFor,
  sha256Hex,
  sliceVerifiedMember,
  verifyStoreZip,
} from "../../src/artwork/contract.js";
import { encodeSolidPng, encodeSolidWebp } from "../../src/artwork/fixtureGen.js";

function makeValidItems() {
  const webp1 = encodeSolidWebp(64, 64, [10, 20, 30, 255], false);
  const webp2 = encodeSolidWebp(64, 64, [40, 50, 60, 200], true);
  const png1 = encodeSolidPng(32, 32, [70, 80, 90, 255], false);
  return {
    webp1: { member: memberPathFor(sha256Hex(webp1), "image/webp"), data: webp1 },
    webp2: { member: memberPathFor(sha256Hex(webp2), "image/webp"), data: webp2 },
    png1: { member: memberPathFor(sha256Hex(png1), "image/png"), data: png1 },
  };
}

describe("artwork STORE ZIP: happy path", () => {
  test("builds deterministic sorted STORE ZIP with exact min offsets 110/109", () => {
    const { webp1, webp2, png1 } = makeValidItems();
    const builtA = buildStoreZip([webp2, webp1]);
    const builtB = buildStoreZip([webp1, webp2]);
    expect(builtA.sha256).toBe(builtB.sha256);
    expect(Buffer.compare(Buffer.from(builtA.bytes), Buffer.from(builtB.bytes))).toBe(0);
    expect(builtA.entries[0]!.offset).toBe(110);

    const pngBuilt = buildStoreZip([png1]);
    expect(pngBuilt.entries[0]!.offset).toBe(109);
    const sliced = sliceVerifiedMember(
      pngBuilt.bytes,
      pngBuilt.entries[0]!.member,
      pngBuilt.entries[0]!.offset,
      pngBuilt.entries[0]!.bytes,
    );
    expect(Buffer.compare(Buffer.from(sliced), Buffer.from(png1.data))).toBe(0);
  });
});

describe("artwork STORE ZIP: strict container negative tests", () => {
  test("rejects duplicate members, path traversal, wrong prefix, and HTML magic spoof", () => {
    const { webp1 } = makeValidItems();
    expect(() => buildStoreZip([webp1, webp1])).toThrow(StoreZipError);
    expect(() =>
      buildStoreZip([{ member: "../evil.webp", data: webp1.data }]),
    ).toThrow(StoreZipError);
    expect(() =>
      buildStoreZip([{ member: "/objects/00/" + "0".repeat(64) + ".webp", data: webp1.data }]),
    ).toThrow(StoreZipError);

    const html = new TextEncoder().encode("<html><body>not an image</body></html>");
    const htmlSha = sha256Hex(html);
    expect(() =>
      buildStoreZip([{ member: memberPathFor(htmlSha, "image/webp"), data: html }]),
    ).toThrow(StoreZipError);
    expect(() =>
      buildStoreZip([{ member: memberPathFor(htmlSha, "image/png"), data: html }]),
    ).toThrow(StoreZipError);
  });

  test("rejects archive comments, Extra Fields, ZIP64 markers, non-STORE method, and Data Descriptor", () => {
    const { webp1 } = makeValidItems();
    const built = buildStoreZip([webp1]);

    // 1. Archive comment appended after EOCD
    const withComment = new Uint8Array(built.bytes.length + 4);
    withComment.set(built.bytes, 0);
    const vComment = new DataView(withComment.buffer);
    vComment.setUint16(built.bytes.length - 2, 4, true);
    expect(() => verifyStoreZip(withComment)).toThrow(StoreZipError);

    // 2. Non-zero Extra Field length in LFH
    const withExtra = new Uint8Array(built.bytes);
    new DataView(withExtra.buffer).setUint16(28, 4, true);
    expect(() => verifyStoreZip(withExtra)).toThrow(StoreZipError);

    // 3. ZIP64 sentinel in EOCD totalEntries (0xffff)
    const zip64 = new Uint8Array(built.bytes);
    const eocdPos = zip64.length - 22;
    new DataView(zip64.buffer).setUint16(eocdPos + 8, 0xffff, true);
    new DataView(zip64.buffer).setUint16(eocdPos + 10, 0xffff, true);
    expect(() => verifyStoreZip(zip64)).toThrow(StoreZipError);

    // 4. Compression method = 8 (Deflate) in both LFH and CD
    const deflated = new Uint8Array(built.bytes);
    const cdOffset = new DataView(deflated.buffer).getUint32(eocdPos + 16, true);
    new DataView(deflated.buffer).setUint16(8, 8, true);
    new DataView(deflated.buffer).setUint16(cdOffset + 10, 8, true);
    expect(() => verifyStoreZip(deflated)).toThrow(StoreZipError);

    // 5. Data Descriptor bit (0x0008) in flags
    const withDD = new Uint8Array(built.bytes);
    new DataView(withDD.buffer).setUint16(6, 0x0008, true);
    new DataView(withDD.buffer).setUint16(cdOffset + 8, 0x0008, true);
    expect(() => verifyStoreZip(withDD)).toThrow(StoreZipError);
  });

  test("rejects LFH/CD mismatch, payload tampering, overlapping ranges, and out-of-bounds slices", () => {
    const { webp1, webp2 } = makeValidItems();
    const built = buildStoreZip([webp1, webp2]);
    const eocdPos = built.bytes.length - 22;
    const cdOffset = new DataView(built.bytes.buffer).getUint32(eocdPos + 16, true);

    // 1. LFH/CD filename mismatch (mutate 1 byte in LFH name)
    const nameMismatch = new Uint8Array(built.bytes);
    nameMismatch[30] = 0x58; // 'X'
    expect(() => verifyStoreZip(nameMismatch)).toThrow(StoreZipError);

    // 2. Payload byte flipped (CRC-32 & SHA-256 mismatch)
    const tamperedPayload = new Uint8Array(built.bytes);
    const flipPos = built.entries[0]!.offset + 12;
    tamperedPayload[flipPos] = (tamperedPayload[flipPos]! ^ 0xff) & 0xff;
    expect(() => verifyStoreZip(tamperedPayload)).toThrow(StoreZipError);

    // 3. Overlapping / shifted second entry localHeaderOffset in CD
    const overlapping = new Uint8Array(built.bytes);
    const firstCdLen = 46 + built.entries[0]!.member.length;
    new DataView(overlapping.buffer).setUint32(cdOffset + firstCdLen + 42, 0, true);
    expect(() => verifyStoreZip(overlapping)).toThrow(StoreZipError);

    // 4. Unsorted CD entries (swap entry 0 and entry 1 in CD)
    const secondCdLen = 46 + built.entries[1]!.member.length;
    const unsorted = new Uint8Array(built.bytes);
    const cd0 = built.bytes.slice(cdOffset, cdOffset + firstCdLen);
    const cd1 = built.bytes.slice(cdOffset + firstCdLen, cdOffset + firstCdLen + secondCdLen);
    unsorted.set(cd1, cdOffset);
    unsorted.set(cd0, cdOffset + secondCdLen);
    expect(() => verifyStoreZip(unsorted)).toThrow(StoreZipError);

    // 5. Out-of-bounds and below-min-offset direct slice
    expect(() =>
      sliceVerifiedMember(built.bytes, built.entries[0]!.member, 109, built.entries[0]!.bytes),
    ).toThrow(StoreZipError);
    expect(() =>
      sliceVerifiedMember(built.bytes, built.entries[0]!.member, built.entries[0]!.offset, built.bytes.length),
    ).toThrow(StoreZipError);
  });
});
