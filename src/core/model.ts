// The data model and its merge rule, shared by the app, the server and the simulation.
//
// An inspection is a checklist. Every change is a small operation on one field ("item 3's
// status is now 'issue'") or an append ("add this comment"), never "here is the whole record".
// Two inspectors who change different items offline both keep their work. Two who change the
// same item get last-writer-wins by hybrid logical clock, the loser's value is kept, and the
// pair is flagged so a person can look at it.
//
// Hybrid logical clocks (Kulkarni et al., 2014) order operations close to wall-clock order,
// but never let a device with a slow clock produce a timestamp older than something it has
// already seen.

export type Status = "ok" | "issue" | "n/a";

export interface Hlc {
  wall: number; // ms
  count: number;
  device: string;
}

export const compareHlc = (a: Hlc, b: Hlc): number => a.wall - b.wall || a.count - b.count || (a.device < b.device ? -1 : a.device > b.device ? 1 : 0);
export const hlcKey = (h: Hlc): string => `${h.wall}.${h.count}.${h.device}`;

export class Clock {
  private last: Hlc;
  constructor(
    readonly device: string,
    private readonly now: () => number = Date.now,
  ) {
    this.last = { wall: 0, count: 0, device };
  }
  tick(): Hlc {
    const wall = Math.max(this.now(), this.last.wall);
    this.last = { wall, count: wall === this.last.wall ? this.last.count + 1 : 0, device: this.device };
    return this.last;
  }
  /** Fold in a timestamp seen from elsewhere so later ticks come after it. */
  observe(h: Hlc): void {
    const wall = Math.max(this.now(), this.last.wall, h.wall);
    const count = wall === this.last.wall && wall === h.wall ? Math.max(this.last.count, h.count) + 1 : wall === this.last.wall ? this.last.count + 1 : wall === h.wall ? h.count + 1 : 0;
    this.last = { wall, count, device: this.device };
  }
}

export type Op =
  | { id: string; record: string; kind: "set"; field: string; value: string; at: Hlc; base: string | null }
  | { id: string; record: string; kind: "append"; field: string; value: string; at: Hlc };

export interface FieldValue {
  value: string;
  at: Hlc;
}

export interface Conflict {
  field: string;
  kept: FieldValue;
  overwritten: FieldValue;
}

export interface Inspection {
  id: string;
  fields: Record<string, FieldValue>; // "status:i3", "note:i3", "signedOffBy"
  lists: Record<string, { value: string; at: Hlc; opId: string }[]>; // "comments"
  conflicts: Conflict[];
}

export const emptyInspection = (id: string): Inspection => ({ id, fields: {}, lists: {}, conflicts: [] });

/**
 * Apply one operation. Idempotent: applying an op twice changes nothing. Commutative: any
 * order of the same set of ops gives the same fields and lists. Conflicts are recorded when a
 * `set` was made without having seen the value it competes with (its `base` differs).
 */
export function apply(rec: Inspection, op: Op): Inspection {
  if (op.kind === "append") {
    const list = rec.lists[op.field] ?? [];
    if (list.some((x) => x.opId === op.id)) return rec;
    const next = [...list, { value: op.value, at: op.at, opId: op.id }].sort((a, b) => compareHlc(a.at, b.at));
    return { ...rec, lists: { ...rec.lists, [op.field]: next } };
  }
  const cur = rec.fields[op.field];
  if (cur && hlcKey(cur.at) === hlcKey(op.at)) return rec; // the same op again
  const incoming = { value: op.value, at: op.at };
  const concurrent = cur !== undefined && op.base !== hlcKey(cur.at) && cur.value !== op.value;
  let conflicts = rec.conflicts;
  if (concurrent && cur) {
    const [kept, overwritten] = compareHlc(op.at, cur.at) > 0 ? [incoming, cur] : [cur, incoming];
    const key = `${op.field}|${hlcKey(kept.at)}|${hlcKey(overwritten.at)}`;
    if (!conflicts.some((c) => `${c.field}|${hlcKey(c.kept.at)}|${hlcKey(c.overwritten.at)}` === key)) {
      conflicts = [...conflicts, { field: op.field, kept, overwritten }];
    }
  }
  if (cur && compareHlc(op.at, cur.at) < 0) return conflicts === rec.conflicts ? rec : { ...rec, conflicts };
  return { ...rec, fields: { ...rec.fields, [op.field]: incoming }, conflicts };
}

/** The user-visible content, for comparing replicas (conflict flags can differ in order). */
export function content(rec: Inspection): string {
  const fields = Object.keys(rec.fields)
    .sort()
    .map((k) => `${k}=${rec.fields[k]!.value}`);
  const lists = Object.keys(rec.lists)
    .sort()
    .map((k) => `${k}=[${rec.lists[k]!.map((x) => x.value).join("|")}]`);
  return [...fields, ...lists].join("\n");
}
