/**
 * Linear-time RFC 8259 recursive-descent JSON parser that rejects duplicate
 * object keys at every nesting level (including Unicode-escaped collisions).
 */
import { ArtworkContractError } from "./contract.js";

const MAX_JSON_DEPTH = 128;

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

class StrictJsonParser {
  private pos = 0;
  private readonly len: number;

  constructor(
    private readonly text: string,
    private readonly label: string,
  ) {
    this.len = text.length;
  }

  private fail(msg: string): never {
    throw new ArtworkContractError(`${this.label}: ${msg} (at offset ${this.pos})`);
  }

  private skipWs(): void {
    while (this.pos < this.len) {
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        this.pos++;
      } else {
        break;
      }
    }
  }

  parseRoot(): unknown {
    this.skipWs();
    if (this.pos >= this.len) {
      this.fail("empty JSON input");
    }
    const value = this.parseValue(0);
    this.skipWs();
    if (this.pos !== this.len) {
      this.fail("unexpected trailing token");
    }
    return value;
  }

  private parseValue(depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) {
      this.fail(`JSON nesting exceeds max depth ${MAX_JSON_DEPTH}`);
    }
    this.skipWs();
    if (this.pos >= this.len) {
      this.fail("unexpected end of JSON input");
    }
    const c = this.text.charCodeAt(this.pos);
    if (c === 0x7b) return this.parseObject(depth + 1); // '{'
    if (c === 0x5b) return this.parseArray(depth + 1); // '['
    if (c === 0x22) return this.parseString(); // '"'
    if (c === 0x74) return this.parseLiteral("true", true);
    if (c === 0x66) return this.parseLiteral("false", false);
    if (c === 0x6e) return this.parseLiteral("null", null);
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return this.parseNumber();
    this.fail(`unexpected character ${JSON.stringify(this.text[this.pos] ?? "")}`);
  }

  private parseLiteral<T>(word: string, value: T): T {
    if (this.text.startsWith(word, this.pos)) {
      this.pos += word.length;
      return value;
    }
    this.fail(`expected ${word}`);
  }

  private parseString(): string {
    if (this.text.charCodeAt(this.pos) !== 0x22) {
      this.fail("expected string");
    }
    this.pos++;
    let out = "";
    let chunkStart = this.pos;

    while (this.pos < this.len) {
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x22) {
        out += this.text.slice(chunkStart, this.pos);
        this.pos++;
        return out;
      }
      if (c < 0x20) {
        this.fail("unescaped control character in string");
      }
      if (c === 0x5c) {
        out += this.text.slice(chunkStart, this.pos);
        this.pos++;
        if (this.pos >= this.len) {
          this.fail("unterminated escape sequence");
        }
        const esc = this.text.charCodeAt(this.pos++);
        switch (esc) {
          case 0x22: out += '"'; break;
          case 0x5c: out += "\\"; break;
          case 0x2f: out += "/"; break;
          case 0x62: out += "\b"; break;
          case 0x66: out += "\f"; break;
          case 0x6e: out += "\n"; break;
          case 0x72: out += "\r"; break;
          case 0x74: out += "\t"; break;
          case 0x75: {
            if (this.pos + 4 > this.len) {
              this.fail("incomplete \\uXXXX escape");
            }
            for (let i = 0; i < 4; i++) {
              if (!isHexDigit(this.text.charCodeAt(this.pos + i))) {
                this.fail("invalid hex digit in \\uXXXX escape");
              }
            }
            const hex = this.text.slice(this.pos, this.pos + 4);
            out += String.fromCharCode(Number.parseInt(hex, 16));
            this.pos += 4;
            break;
          }
          default:
            this.fail(`invalid escape sequence \\${String.fromCharCode(esc)}`);
        }
        chunkStart = this.pos;
        continue;
      }
      this.pos++;
    }
    this.fail("unterminated string");
  }

  private parseNumber(): number {
    const start = this.pos;
    if (this.text.charCodeAt(this.pos) === 0x2d) this.pos++;
    if (this.pos >= this.len) this.fail("invalid number");

    const first = this.text.charCodeAt(this.pos);
    if (first === 0x30) {
      this.pos++;
    } else if (first >= 0x31 && first <= 0x39) {
      this.pos++;
      while (this.pos < this.len) {
        const d = this.text.charCodeAt(this.pos);
        if (d < 0x30 || d > 0x39) break;
        this.pos++;
      }
    } else {
      this.fail("invalid number");
    }

    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x2e) {
      this.pos++;
      const fracStart = this.pos;
      while (this.pos < this.len) {
        const d = this.text.charCodeAt(this.pos);
        if (d < 0x30 || d > 0x39) break;
        this.pos++;
      }
      if (this.pos === fracStart) this.fail("invalid number fraction");
    }

    if (this.pos < this.len) {
      const e = this.text.charCodeAt(this.pos);
      if (e === 0x65 || e === 0x45) {
        this.pos++;
        if (this.pos < this.len) {
          const sign = this.text.charCodeAt(this.pos);
          if (sign === 0x2b || sign === 0x2d) this.pos++;
        }
        const expStart = this.pos;
        while (this.pos < this.len) {
          const d = this.text.charCodeAt(this.pos);
          if (d < 0x30 || d > 0x39) break;
          this.pos++;
        }
        if (this.pos === expStart) this.fail("invalid number exponent");
      }
    }

    const num = Number(this.text.slice(start, this.pos));
    if (!Number.isFinite(num)) {
      this.fail("non-finite JSON number");
    }
    return num;
  }

  private parseArray(depth: number): unknown[] {
    this.pos++; // '['
    const out: unknown[] = [];
    this.skipWs();
    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x5d) {
      this.pos++;
      return out;
    }
    while (true) {
      out.push(this.parseValue(depth));
      this.skipWs();
      if (this.pos >= this.len) this.fail("unterminated array");
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x5d) {
        this.pos++;
        return out;
      }
      if (c !== 0x2c) this.fail("expected ',' or ']' in array");
      this.pos++;
    }
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.pos++; // '{'
    const obj: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.skipWs();
    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x7d) {
      this.pos++;
      return obj;
    }
    while (true) {
      this.skipWs();
      if (this.pos >= this.len || this.text.charCodeAt(this.pos) !== 0x22) {
        this.fail("expected object key string");
      }
      const key = this.parseString();
      if (seen.has(key)) {
        this.fail(`duplicate JSON key ${JSON.stringify(key)}`);
      }
      seen.add(key);
      this.skipWs();
      if (this.pos >= this.len || this.text.charCodeAt(this.pos) !== 0x3a) {
        this.fail("expected ':' after object key");
      }
      this.pos++;
      const value = this.parseValue(depth);
      Object.defineProperty(obj, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      this.skipWs();
      if (this.pos >= this.len) this.fail("unterminated object");
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x7d) {
        this.pos++;
        return obj;
      }
      if (c !== 0x2c) this.fail("expected ',' or '}' in object");
      this.pos++;
    }
  }
}

/** Parse UTF-8 JSON text while rejecting duplicate object keys at every nesting level. */
export function parseJsonNoDuplicateKeys(text: string, label: string): unknown {
  return new StrictJsonParser(text, label).parseRoot();
}
