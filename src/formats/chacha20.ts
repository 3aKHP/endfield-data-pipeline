/**
 * Pure TypeScript RFC 8439 ChaCha20 implementation.
 *
 * Works identically across Bun and Node.js without depending on OpenSSL-only
 * `createDecipheriv("chacha20")`. Supports arbitrary 32-bit block counters for
 * seekable VFS slice decryption.
 */

function rotl32(v: number, n: number): number {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function quarterRound(
  s: Uint32Array,
  a: number,
  b: number,
  c: number,
  d: number,
): void {
  s[a] = (s[a]! + s[b]!) >>> 0;
  s[d] = rotl32(s[d]! ^ s[a]!, 16);
  s[c] = (s[c]! + s[d]!) >>> 0;
  s[b] = rotl32(s[b]! ^ s[c]!, 12);
  s[a] = (s[a]! + s[b]!) >>> 0;
  s[d] = rotl32(s[d]! ^ s[a]!, 8);
  s[c] = (s[c]! + s[d]!) >>> 0;
  s[b] = rotl32(s[b]! ^ s[c]!, 7);
}

/**
 * XOR `input` with the RFC 8439 ChaCha20 keystream and write into `output`.
 * `output` may alias `input` for in-place decryption.
 */
export function chacha20Xor(
  key: Uint8Array,
  nonce: Uint8Array,
  counter: number,
  input: Uint8Array,
  output: Uint8Array = new Uint8Array(input.length),
): Uint8Array {
  if (key.length !== 32) {
    throw new Error(`ChaCha20 key must be 32 bytes, got ${key.length}`);
  }
  if (nonce.length !== 12) {
    throw new Error(`ChaCha20 nonce must be 12 bytes, got ${nonce.length}`);
  }
  if (output.length < input.length) {
    throw new Error(
      `ChaCha20 output buffer too small (${output.length} < ${input.length})`,
    );
  }

  const kView = new DataView(key.buffer, key.byteOffset, 32);
  const nView = new DataView(nonce.buffer, nonce.byteOffset, 12);
  const base = new Uint32Array(16);
  // "expand 32-byte k"
  base[0] = 0x61707865;
  base[1] = 0x3320646e;
  base[2] = 0x79622d32;
  base[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) {
    base[4 + i] = kView.getUint32(i * 4, true);
  }
  base[12] = counter >>> 0;
  base[13] = nView.getUint32(0, true);
  base[14] = nView.getUint32(4, true);
  base[15] = nView.getUint32(8, true);

  const state = new Uint32Array(16);
  const block = new Uint8Array(64);
  const bView = new DataView(block.buffer);

  for (let offset = 0; offset < input.length; offset += 64) {
    state.set(base);
    for (let r = 0; r < 10; r++) {
      quarterRound(state, 0, 4, 8, 12);
      quarterRound(state, 1, 5, 9, 13);
      quarterRound(state, 2, 6, 10, 14);
      quarterRound(state, 3, 7, 11, 15);
      quarterRound(state, 0, 5, 10, 15);
      quarterRound(state, 1, 6, 11, 12);
      quarterRound(state, 2, 7, 8, 13);
      quarterRound(state, 3, 4, 9, 14);
    }
    for (let i = 0; i < 16; i++) {
      bView.setUint32(i * 4, (state[i]! + base[i]!) >>> 0, true);
    }
    base[12] = (base[12]! + 1) >>> 0;

    const len = Math.min(64, input.length - offset);
    for (let i = 0; i < len; i++) {
      output[offset + i] = input[offset + i]! ^ block[i]!;
    }
  }
  return output;
}
