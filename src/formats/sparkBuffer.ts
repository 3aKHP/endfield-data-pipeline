/**
 * SparkBuffer binary table (`Data/TableCfg/*.bytes`) decoder.
 *
 * Adapted from `mary-ext/endfield-kitchensink` (0BSD).
 * Converts decoded SparkBuffer map tables into int64-safe JSON compatible with
 * Endfield-MCP's data contract (int64 values outside JS safe integer range are
 * serialized as decimal strings so i18n hashes never lose precision).
 */

const SparkType = {
  Bool: 0,
  Byte: 1,
  Int: 2,
  Long: 3,
  Float: 4,
  Double: 5,
  Enum: 6,
  String: 7,
  Bean: 8,
  Array: 9,
  Map: 10,
} as const;

export type SparkBean = { [field: string]: SparkValue };
export type SparkValue =
  | boolean
  | number
  | bigint
  | string
  | null
  | SparkValue[]
  | SparkBean;

interface TypeRef {
  type: number;
  typeHash: number;
  key: TypeRef | null;
  element: TypeRef | null;
}

interface BeanType {
  name: string;
  fields: { name: string; ref: TypeRef }[];
}

export interface SparkTable {
  name: string;
  entries: [key: number | bigint | string, value: SparkValue][];
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function align(at: number, to: number): number {
  return Math.ceil(at / to) * to;
}

class SparkView {
  private readonly view: DataView;
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8(at: number): number {
    if (at < 0 || at >= this.bytes.length) {
      throw new Error(`SparkBuffer OOB u8 at ${at}`);
    }
    return this.bytes[at]!;
  }

  i32(at: number): number {
    if (at < 0 || at + 4 > this.bytes.length) {
      throw new Error(`SparkBuffer OOB i32 at ${at}`);
    }
    return this.view.getInt32(at, true);
  }

  u32(at: number): number {
    if (at < 0 || at + 4 > this.bytes.length) {
      throw new Error(`SparkBuffer OOB u32 at ${at}`);
    }
    return this.view.getUint32(at, true);
  }

  i64(at: number): bigint {
    if (at < 0 || at + 8 > this.bytes.length) {
      throw new Error(`SparkBuffer OOB i64 at ${at}`);
    }
    return this.view.getBigInt64(at, true);
  }

  f32(at: number): number {
    if (at < 0 || at + 4 > this.bytes.length) {
      throw new Error(`SparkBuffer OOB f32 at ${at}`);
    }
    return this.view.getFloat32(at, true);
  }

  f64(at: number): number {
    if (at < 0 || at + 8 > this.bytes.length) {
      throw new Error(`SparkBuffer OOB f64 at ${at}`);
    }
    return this.view.getFloat64(at, true);
  }

  cString(at: number): [string, number] {
    if (at < 0 || at >= this.bytes.length) {
      throw new Error(`SparkBuffer OOB cString at ${at}`);
    }
    let end = at;
    while (end < this.bytes.length && this.bytes[end] !== 0) {
      end++;
    }
    if (end >= this.bytes.length) {
      throw new Error(`Unterminated SparkBuffer cString at ${at}`);
    }
    const str = Buffer.from(this.bytes.subarray(at, end)).toString("utf-8");
    return [str, end + 1];
  }
}

export function parseSparkTable(bytes: Uint8Array): SparkTable {
  const view = new SparkView(bytes);
  let pos = 0;

  const readRef = (where: string): TypeRef => {
    const type = view.u8(pos++);
    switch (type) {
      case SparkType.Bool:
      case SparkType.Byte:
      case SparkType.Int:
      case SparkType.Long:
      case SparkType.Float:
      case SparkType.Double:
      case SparkType.String:
        return { type, typeHash: 0, key: null, element: null };
      case SparkType.Enum:
      case SparkType.Bean: {
        pos = align(pos, 4);
        const typeHash = view.u32(pos);
        pos += 4;
        return { type, typeHash, key: null, element: null };
      }
      case SparkType.Array:
        return { type, typeHash: 0, key: null, element: readRef(where) };
      case SparkType.Map: {
        const key = readRef(`${where} key`);
        const element = readRef(`${where} value`);
        return { type, typeHash: 0, key, element };
      }
      default:
        throw new Error(`Unsupported SparkBuffer type ${type} in ${where}`);
    }
  };

  const readCString = (): string => {
    const [val, next] = view.cString(pos);
    pos = next;
    return val;
  };

  const types = new Map<number, BeanType>();
  {
    pos = view.u32(0);
    const count = view.u32(pos);
    pos += 4;
    for (let t = 0; t < count; t++) {
      const kind = view.u8(pos++);
      if (kind !== SparkType.Bean && kind !== SparkType.Enum) {
        throw new Error(`Unsupported SparkBuffer type def kind ${kind}`);
      }
      pos = align(pos, 4);
      const hash = view.u32(pos);
      pos += 4;
      const name = readCString();
      pos = align(pos, 4);
      const memberCount = view.u32(pos);
      pos += 4;
      if (kind === SparkType.Enum) {
        for (let v = 0; v < memberCount; v++) {
          pos = align(view.cString(pos)[1], 4) + 4;
        }
        continue;
      }
      const fields: BeanType["fields"] = [];
      for (let f = 0; f < memberCount; f++) {
        const fieldName = readCString();
        const ref = readRef(`${name}.${fieldName}`);
        fields.push({ name: fieldName, ref });
      }
      types.set(hash, { name, fields });
    }
  }

  pos = view.u32(4);
  const rootKind = view.u8(pos++);
  if (rootKind !== SparkType.Map) {
    throw new Error(`Unsupported SparkBuffer root kind ${rootKind}`);
  }
  const name = readCString();
  const keyRef = readRef(`${name} key`);
  const valueRef = readRef(`${name} value`);

  const read = (ref: TypeRef): SparkValue => {
    switch (ref.type) {
      case SparkType.Bool:
        return view.u8(pos++) !== 0;
      case SparkType.Byte:
        return view.u8(pos++);
      case SparkType.Float: {
        const p = align(pos, 4);
        pos = p + 4;
        return view.f32(p);
      }
      case SparkType.Double: {
        const p = align(pos, 8);
        pos = p + 8;
        return view.f64(p);
      }
      case SparkType.Int:
      case SparkType.Enum: {
        const p = align(pos, 4);
        pos = p + 4;
        return view.i32(p);
      }
      case SparkType.Long: {
        const p = align(pos, 8);
        pos = p + 8;
        return view.i64(p);
      }
      case SparkType.String: {
        const p = align(pos, 4);
        const offset = view.u32(p);
        pos = p + 4;
        return offset === 0xffffffff ? null : view.cString(offset)[0];
      }
      case SparkType.Bean: {
        const p = align(pos, 4);
        const offset = view.u32(p);
        if (offset === 0xffffffff) {
          pos = p + 4;
          return null;
        }
        const bean = readBean(ref.typeHash, offset);
        pos = p + 4;
        return bean;
      }
      case SparkType.Array: {
        const p = align(pos, 4);
        const offset = view.u32(p);
        if (offset === 0xffffffff) {
          pos = p + 4;
          return null;
        }
        const items: SparkValue[] = [];
        const count = view.u32(offset);
        pos = offset + 4;
        for (let i = 0; i < count; i++) {
          items.push(read(ref.element!));
        }
        pos = p + 4;
        return items;
      }
      case SparkType.Map: {
        const p = align(pos, 4);
        const offset = view.u32(p);
        if (offset === 0xffffffff) {
          pos = p + 4;
          return null;
        }
        const out: SparkBean = {};
        for (const [k, v] of readMap(ref.key!, ref.element!, offset, "nested map")) {
          out[String(k)] = v;
        }
        pos = p + 4;
        return out;
      }
      default:
        throw new Error(`Unsupported SparkBuffer value type ${ref.type}`);
    }
  };

  const readBean = (hash: number, start: number): SparkBean => {
    const type = types.get(hash);
    if (!type) {
      throw new Error(`Unknown SparkBuffer bean hash 0x${hash.toString(16)}`);
    }
    const out: SparkBean = {};
    pos = start;
    for (const field of type.fields) {
      out[field.name] = read(field.ref);
    }
    return out;
  };

  const readMap = (
    keyType: TypeRef,
    valueType: TypeRef,
    data: number,
    where: string,
  ): SparkTable["entries"] => {
    if (
      keyType.type !== SparkType.Int &&
      keyType.type !== SparkType.Long &&
      keyType.type !== SparkType.String
    ) {
      throw new Error(
        `Unsupported SparkBuffer key type ${keyType.type} in ${where}`,
      );
    }
    const entries: SparkTable["entries"] = [];
    const slots = view.u32(data);
    for (let s = 0; s < slots; s++) {
      const offset = view.u32(data + 4 + s * 8);
      const count = view.u32(data + 8 + s * 8);
      pos = offset;
      for (let i = 0; i < count; i++) {
        const key = read(keyType);
        const value = read(valueType);
        if (key === null || typeof key === "object" || typeof key === "boolean") {
          throw new Error(`Invalid SparkBuffer map key in ${where}`);
        }
        entries.push([key, value]);
      }
    }
    return entries;
  };

  return { name, entries: readMap(keyRef, valueRef, view.u32(8), name) };
}

/**
 * Convert a SparkValue tree into plain JSON-serializable values.
 * BigInts within JS safe integer range become `number`; larger int64 values
 * (such as i18n text hashes) become exact decimal strings.
 */
export function normalizeSparkValue(val: SparkValue): unknown {
  if (typeof val === "bigint") {
    if (val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT) {
      return Number(val);
    }
    return val.toString();
  }
  if (Array.isArray(val)) {
    return val.map(normalizeSparkValue);
  }
  if (val !== null && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = normalizeSparkValue(v);
    }
    return out;
  }
  return val;
}

/**
 * Convert a decoded SparkTable into a deterministic key-sorted record.
 */
export function sparkTableToRecord(
  table: SparkTable,
): Record<string, unknown> {
  const sorted = [...table.entries].sort((a, b) => {
    const ka = String(a[0]);
    const kb = String(b[0]);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const out: Record<string, unknown> = {};
  for (const [k, v] of sorted) {
    out[String(k)] = normalizeSparkValue(v);
  }
  return out;
}
