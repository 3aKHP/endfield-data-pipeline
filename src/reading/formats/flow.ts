/**
 * Action flow of a `LevelScriptData` file: the actions, the events that enter
 * them, trigger zones and reachability. Only the branch layouts verified so
 * far are recognized; every other shape is reported by name instead of guessed.
 */

export interface ActionHeader {
  start: number;
  /** Offset of the header proper. */
  p: number;
  type: number;
  id: number;
  uid: string;
}

export interface EventHeader extends ActionHeader {
  /** First action of the event, or `-1`. */
  first: number;
}

export interface ActionNode extends ActionHeader {
  /** End offset of the action record. */
  end: number;
  next: number;
  branches: number[];
}

export interface DecodedScript {
  events: EventHeader[];
  nodes: ActionNode[];
}

export type DecodeFailure =
  | "format"
  | "empty"
  | "count"
  | "duplicate"
  | "sections"
  | "truncated"
  | "entry"
  | "size"
  | "edge"
  | "fork-size"
  | "fork-edge";

const ACTIONS_WITH_BRANCHES: readonly number[] = [1230, 1275];
const UID = /^[a-f0-9]{8}$/i;

function headers(b: Buffer, pool: string[]): ActionHeader[] {
  const rows: ActionHeader[] = [];
  for (let start = 7; start + 18 <= b.length; start++) {
    const p = start + (b[start] === 250 ? 3 : 1);
    if (
      p + 17 > b.length ||
      b[p + 1] !== 0 ||
      b[p + 6] !== 0 ||
      b.readUInt32LE(p + 11) !== 1 ||
      b[p + 16] !== 1
    ) {
      continue;
    }
    const uid = pool[b.readUInt32LE(p + 7)];
    if (!uid || !UID.test(uid)) continue;
    rows.push({
      start,
      p,
      type: p === start + 1 ? b[start]! : b.readUInt16LE(start + 1),
      id: b.readInt32LE(p + 2),
      uid,
    });
    start = p - 1;
  }
  return rows;
}

/** Decode a script, or name the reason the layout is not understood. */
export function decode(b: Buffer, pool: string[]): DecodedScript | DecodeFailure {
  if (b.length < 15 || b.readUIntLE(0, 3) !== 0x03021c) return "format";
  const n = b.readUInt32LE(3);
  const rows = headers(b, pool);
  if (n === 0) return "empty";
  if (rows.length < n || rows[0]?.start !== 7) return "count";
  if (new Set(rows.slice(0, n).map((r) => r.id)).size !== n) return "duplicate";
  const actions = rows.slice(0, n);
  const ids = new Set(actions.map((r) => r.id));
  let split = -1;
  for (let i = n; i < rows.length; i++) {
    const e = rows[i]!;
    if (
      b.readUInt32LE(e.start - 4) === rows.length - i &&
      (i === n
        ? b.readUInt32LE(e.start - 8) === 0
        : b.readUInt32LE(rows[n]!.start - 4) === i - n)
    ) {
      split = i;
      break;
    }
  }
  if (split < 0) return "sections";
  const events: EventHeader[] = [];
  for (const r of rows.slice(split)) {
    if (r.p + 30 > b.length) return "truncated";
    const first = b.readInt32LE(r.p + 26);
    if (first !== -1 && !ids.has(first)) return "entry";
    events.push({ ...r, first });
  }
  const nodes: ActionNode[] = [];
  for (const [i, r] of actions.entries()) {
    const end = rows[i + 1]!.start - (i === n - 1 ? (split === n ? 8 : 4) : 0);
    if (r.p + 21 > end) return "size";
    const next = b.readInt32LE(r.p + 17);
    if (next !== -1 && !ids.has(next)) return "edge";
    const branches: number[] = [];
    if (ACTIONS_WITH_BRANCHES.includes(r.type)) {
      if (r.p + 25 > end) return "fork-size";
      const count = b.readUInt32LE(r.p + 21);
      if (r.p + 25 + count * 4 > end) return "fork-size";
      for (let j = 0; j < count; j++) {
        const target = b.readInt32LE(r.p + 25 + j * 4);
        if (target !== -1 && !ids.has(target)) return "fork-edge";
        branches.push(target);
      }
    }
    nodes.push({ ...r, end, next, branches });
  }
  return { events, nodes };
}

export interface Zone {
  /** String pool key of the shape. */
  uid: string;
  /** Offset of the shape record inside the script. */
  pos: number;
  kind: number;
  center: number[];
  radius: number;
  angles: number[];
  size: number[];
}

/**
 * The trigger shape of an event of type 204. It refers to a local shape by
 * string pool key; match inside one script only, because the same short keys
 * recur in unrelated files.
 */
export function zone(b: Buffer, e: ActionHeader, pool: string[]): Zone | undefined {
  if (e.type !== 204 || e.p + 62 > b.length || b[e.p + 57] !== 4) return undefined;
  const key = b.subarray(e.p + 58, e.p + 62);
  const uid = pool[key.readUInt32LE()];
  if (!uid || !UID.test(uid)) return undefined;
  let pos = e.p + 62;
  let found: Zone | undefined;
  while ((pos = b.indexOf(key, pos)) >= 0) {
    if (b.readUInt32LE(pos - 49) === 6 && b[pos - 45] === 0) {
      const kind = b.readUInt32LE(pos - 16);
      if (found || ![1, 2].includes(kind)) return undefined;
      const v = [44, 40, 36, 32, 28, 24, 20, 12, 8, 4].map((d) => b.readFloatLE(pos - d));
      if (!v.every(Number.isFinite)) return undefined;
      found = {
        uid,
        pos: pos - 44,
        kind,
        center: v.slice(0, 3),
        radius: v[3]!,
        angles: v.slice(4, 7),
        size: v.slice(7),
      };
    }
    pos += 4;
  }
  return found;
}

/** Whether a tracking position lies inside a trigger shape. A spatial candidate only. */
export function inside(z: Zone, point: Buffer | null): boolean {
  if (!point) return false;
  const v = z.center.map((c, i) => point.readFloatLE(i * 4) - c);
  if (z.kind === 2) return z.radius > 0 && Math.hypot(...v) <= z.radius;
  if (z.kind !== 1) return false;
  // Inverse of a Z-X-Y Euler rotation. This is a spatial candidate only.
  for (const i of [1, 0, 2]) {
    const j = (i + 1) % 3;
    const k = (i + 2) % 3;
    const a = (-z.angles[i]! * Math.PI) / 180;
    const x = v[j]!;
    const y = v[k]!;
    v[j] = x * Math.cos(a) - y * Math.sin(a);
    v[k] = x * Math.sin(a) + y * Math.cos(a);
  }
  return v.every((x, i) => z.size[i]! > 0 && Math.abs(x) <= z.size[i]! / 2);
}

/** The links of an action that reachability depends on. */
export type Links = Pick<ActionNode, "id" | "next" | "branches">;

/** Every action reachable from `first` by following next and branch links. */
export function trace(nodes: ReadonlyArray<Links>, first: number): Set<number> {
  const map = new Map(nodes.map((n) => [n.id, n]));
  const pending = [first];
  const seen = new Set<number>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === -1 || seen.has(id)) continue;
    const n = map.get(id);
    if (!n) throw new Error("missing action " + id);
    seen.add(id);
    pending.push(n.next, ...n.branches);
  }
  return seen;
}
