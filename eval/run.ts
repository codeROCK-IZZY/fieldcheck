// Three inspectors, one 20-item checklist, a network that loses 15% of requests and 15% of
// responses, and stretches offline. 500 sessions per design. Writes eval/reports/.
//
//   fieldcheck              field-level ops, outbox with op ids, server deduplicates
//   ops, no idempotency     the same ops, but the server can't tell a retry from a new op
//   whole record, last save wins   the device sends its copy of the record; the server keeps
//                           the latest one it received
//
// Truth is computed from every edit anyone made: each field's final value should be its
// latest edit (by HLC), and each comment should appear exactly once.

import { mkdirSync, writeFileSync } from "node:fs";
import { apply, compareHlc, content, emptyInspection, type Inspection, type Op } from "../src/core/model";
import { Device, ServerLog, type Transport } from "../src/core/sync";

const quick = process.argv.includes("--quick");
const SESSIONS = quick ? 100 : 500;
let seed = 4242;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const STATUSES = ["ok", "issue", "n/a"] as const;
const REC = "site-17";

class Flaky implements Transport {
  constructor(
    private readonly server: { push(o: Op[]): { accepted: number }; pull(n: number): { ops: Op[]; cursor: number } },
    private readonly loss: number,
  ) {}
  async push(ops: Op[]) {
    if (rand() < this.loss) throw new Error("request lost");
    const r = this.server.push(ops);
    if (rand() < this.loss) throw new Error("response lost");
    return r;
  }
  async pull(since: number) {
    if (rand() < this.loss) throw new Error("request lost");
    return this.server.pull(since);
  }
}

// The common API shape: "POST /comments {text}", where the server assigns the id. A retry
// after a lost response is indistinguishable from a second comment.
class NoDedupServer extends ServerLog {
  private n = 0;
  override push(ops: Op[]) {
    for (const op of ops) this.log.push(op.kind === "append" ? { ...op, id: `server-${++this.n}` } : op);
    return { accepted: ops.length };
  }
}

interface Result {
  converged: boolean;
  fields: number;
  lostFieldEdits: number;
  comments: number;
  duplicateComments: number;
  missingComments: number;
  conflictsFlagged: number;
}

function edit(d: { set(f: string, v: string): void; append(f: string, v: string): void }, who: string, step: number): void {
  const r = rand();
  const item = `i${1 + Math.floor(rand() * 20)}`;
  if (r < 0.55) d.set(`status:${item}`, pick(STATUSES));
  else if (r < 0.8) d.set(`note:${item}`, `${who} note ${step}`);
  else if (r < 0.97) d.append("comments", `${who}: comment ${step}`);
  else d.set("signedOffBy", who);
}

function truth(all: Op[]): { fields: Map<string, string>; comments: Set<string> } {
  const best = new Map<string, Op>();
  const comments = new Set<string>();
  for (const op of all) {
    if (op.kind === "append") comments.add(op.value);
    else {
      const b = best.get(op.field);
      if (!b || compareHlc(op.at, b.at) > 0) best.set(op.field, op);
    }
  }
  return { fields: new Map([...best].map(([k, v]) => [k, v.value])), comments };
}

function score(final: Inspection, all: Op[], replicas: Inspection[], conflicts: number): Result {
  const t = truth(all);
  let lost = 0;
  for (const [f, v] of t.fields) if (final.fields[f]?.value !== v) lost++;
  const listed = (final.lists.comments ?? []).map((c) => c.value);
  const counts = new Map<string, number>();
  for (const c of listed) counts.set(c, (counts.get(c) ?? 0) + 1);
  let dup = 0;
  for (const n of counts.values()) dup += n - 1;
  let missing = 0;
  for (const c of t.comments) if (!counts.has(c)) missing++;
  return {
    converged: replicas.every((r) => content(r) === content(final)),
    fields: t.fields.size,
    lostFieldEdits: lost,
    comments: t.comments.size,
    duplicateComments: dup,
    missingComments: missing,
    conflictsFlagged: conflicts,
  };
}

async function opsSession(dedupe: boolean): Promise<Result> {
  let clock = 1_000_000;
  const now = () => (clock += Math.floor(rand() * 5000));
  const server = dedupe ? new ServerLog() : new NoDedupServer();
  const net = new Flaky(server, 0.15);
  const devices = ["ana", "ben", "chi"].map((n) => Device.fresh(n, now));
  const all: Op[] = [];
  for (let step = 0; step < 60; step++) {
    const d = pick(devices);
    const who = d.state.device;
    edit({ set: (f, v) => all.push(d.set(REC, f, v)), append: (f, v) => all.push(d.append(REC, f, v)) }, who, step);
    if (rand() < 0.35) await d.sync(net).catch(() => undefined); // often offline or failing
  }
  const reliable: Transport = { push: async (o) => server.push(o), pull: async (n) => server.pull(n) };
  for (let round = 0; round < 3; round++) for (const d of devices) await d.sync(reliable);
  const final = server.state(REC);
  // Devices keep their own copy of each comment plus the server's; compare what the server holds.
  const replicas = dedupe ? devices.map((d) => d.record(REC)) : [final];
  return score(final, all, replicas, final.conflicts.length);
}

async function wholeRecordSession(): Promise<Result> {
  // Each device holds a full copy; syncing sends it and the server keeps the newest arrival,
  // then the device takes the server's copy.
  let clock = 1_000_000;
  const now = () => (clock += Math.floor(rand() * 5000));
  let serverCopy: Inspection = emptyInspection(REC);
  const devices = ["ana", "ben", "chi"].map((n) => ({ dev: Device.fresh(n, now), copy: emptyInspection(REC) }));
  const all: Op[] = [];
  const syncWhole = (x: (typeof devices)[number], reliable: boolean) => {
    if (!reliable && rand() < 0.15) return; // request lost
    serverCopy = x.copy;
    if (!reliable && rand() < 0.15) return; // response lost: device keeps its copy
    x.copy = serverCopy;
  };
  for (let step = 0; step < 60; step++) {
    const x = pick(devices);
    const who = x.dev.state.device;
    const record = (op: Op) => {
      all.push(op);
      x.copy = apply(x.copy, op);
    };
    edit({ set: (f, v) => record(x.dev.set(REC, f, v)), append: (f, v) => record(x.dev.append(REC, f, v)) }, who, step);
    if (rand() < 0.35) syncWhole(x, false);
  }
  for (const x of devices) syncWhole(x, true);
  // A final refresh, so every device shows the server's copy: they agree, on whatever survived.
  for (const x of devices) x.copy = serverCopy;
  return score(serverCopy, all, devices.map((x) => x.copy), 0);
}

async function main(): Promise<void> {
  const designs: Record<string, () => Promise<Result>> = {
    fieldcheck: () => opsSession(true),
    "ops, no idempotency": () => opsSession(false),
    "whole record, last save wins": wholeRecordSession,
  };
  const out: Record<string, Record<string, number>> = {};
  for (const [name, run] of Object.entries(designs)) {
    const agg = { sessions: 0, converged: 0, fields: 0, lostFieldEdits: 0, sessionsLosingEdits: 0, comments: 0, duplicateComments: 0, missingComments: 0, conflictsFlagged: 0 };
    for (let i = 0; i < SESSIONS; i++) {
      const r = await run();
      agg.sessions++;
      agg.converged += r.converged ? 1 : 0;
      agg.fields += r.fields;
      agg.lostFieldEdits += r.lostFieldEdits;
      agg.sessionsLosingEdits += r.lostFieldEdits || r.missingComments ? 1 : 0;
      agg.comments += r.comments;
      agg.duplicateComments += r.duplicateComments;
      agg.missingComments += r.missingComments;
      agg.conflictsFlagged += r.conflictsFlagged;
    }
    out[name] = agg;
  }
  mkdirSync("eval/reports", { recursive: true });
  writeFileSync("eval/reports/results.json", JSON.stringify(out, null, 2) + "\n");
  const pct = (a: number, b: number) => `${((100 * a) / b).toFixed(1)}%`;
  const md = [
    "# Evaluation",
    "",
    `${SESSIONS} sessions per design: 3 inspectors, 60 edits, 15% of requests and 15% of responses lost.`,
    "",
    "| Design | Devices agree at the end | Fields whose latest edit was lost | Comments lost | Comments duplicated | Concurrent edits flagged |",
    "|---|---|---|---|---|---|",
    ...Object.entries(out).map(
      ([k, a]) =>
        `| ${k} | ${pct(a.converged!, a.sessions!)} | ${a.lostFieldEdits} of ${a.fields} (${pct(a.lostFieldEdits!, a.fields!)}) | ${a.missingComments} of ${a.comments} | ${a.duplicateComments} | ${a.conflictsFlagged} |`,
    ),
    "",
  ];
  writeFileSync("eval/reports/summary.md", md.join("\n"));
  console.log(md.join("\n"));
  if (process.argv.includes("--gate")) {
    const f = out.fieldcheck!;
    if (f.converged !== f.sessions || f.lostFieldEdits || f.duplicateComments || f.missingComments) {
      console.error("GATE FAILED");
      process.exit(1);
    }
  }
}

void main();
