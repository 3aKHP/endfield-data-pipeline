/**
 * Accessors for decoded game data. The client's JSON and tables are loosely
 * typed, so the build reads them through these helpers instead of `any`: they
 * keep JavaScript's lenient property semantics while staying type-checkable.
 */

/** A decoded object: a table row, a config record, a mission node. */
export type Row = Record<string, unknown>;

export function isObject(value: unknown): value is Row {
  return typeof value === "object" && value !== null;
}

/** `value.a.b` for loosely typed data; primitives and `null` yield `undefined`. */
export function at(value: unknown, path: string): unknown {
  let v = value;
  for (const key of path.split(".")) {
    if (!isObject(v)) return undefined;
    v = v[key];
  }
  return v;
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** `Object.values` for non-null objects; anything else is empty, as with `x ?? {}`. */
export function valuesOf(value: unknown): unknown[] {
  return isObject(value) ? Object.values(value) : [];
}

/** `Object.entries` for non-null objects. */
export function entriesOf(value: unknown): Array<[string, unknown]> {
  return isObject(value) ? Object.entries(value) : [];
}

/** Look a localization key up in a table of strings. */
export function wordOf(table: unknown, key: unknown): string | undefined {
  return str(property(table, key));
}

/** `table[key]` for loosely typed data; keys are taken literally, dots included. */
function property(table: unknown, key: unknown): unknown {
  return isObject(table) ? table[String(key)] : undefined;
}

/** A row of a table by key, the way `table[key]` resolves. */
export function rowOf(table: unknown, key: unknown): Row | undefined {
  const value = property(table, key);
  return isObject(value) ? value : undefined;
}

/** A value SQLite can bind: `undefined` becomes `null`, anything else is kept or stringified. */
export function bindable(value: unknown): string | number | bigint | boolean | Uint8Array | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  return String(value);
}
