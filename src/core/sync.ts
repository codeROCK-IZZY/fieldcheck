// The sync protocol between a device and the server.
//
// Device: every edit becomes an op, is applied locally at once, and goes into an outbox that
// is saved with the data. `sync()` sends the outbox, then pulls everything new since its
// cursor. A request that times out is simply sent again later with the same op ids. The server
// ignores ids it has seen, so a lost response can't create a duplicate comment.
//
// Server: an append-only log of ops with a sequence number, deduplicated by op id. "Since
// cursor N" is a slice of the log, so a device that was offline for a week gets exactly what
// it missed.

import { apply, Clock, emptyInspection, hlcKey, type Inspection, type Op } from "./model";

export interface Transport {
  push(ops: Op[]): Promise<{ accepted: number }>;
  pull(since: number): Promise<{ ops: Op[]; cursor: number }>;
}

export class ServerLog {
  readonly log: Op[] = [];
  private readonly seen = new Set<string>();
  push(ops: Op[]): { accepted: number } {
    let accepted = 0;
    for (const op of ops) {
      if (this.seen.has(op.id)) continue;
      this.seen.add(op.id);
      this.log.push(op);
      accepted++;
    }
    return { accepted };
  }
  pull(since: number): { ops: Op[]; cursor: number } {
    return { ops: this.log.slice(since), cursor: this.log.length };
  }
  state(id: string): Inspection {
    return this.log.filter((o) => o.record === id).reduce(apply, emptyInspection(id));
  }
}

export interface DeviceState {
  device: string;
  records: Record<string, Inspection>;
  outbox: Op[];
  cursor: number;
  counter: number;
}

export class Device {
  readonly clock: Clock;
  constructor(
    public state: DeviceState,
    now: () => number = Date.now,
  ) {
    this.clock = new Clock(state.device, now);
  }

  static fresh(device: string, now?: () => number): Device {
    return new Device({ device, records: {}, outbox: [], cursor: 0, counter: 0 }, now);
  }

  record(id: string): Inspection {
    return this.state.records[id] ?? emptyInspection(id);
  }

  private nextId(): string {
    this.state.counter++;
    return `${this.state.device}-${this.state.counter}`;
  }

  private local(op: Op): Op {
    this.state.records[op.record] = apply(this.record(op.record), op);
    this.state.outbox.push(op);
    return op;
  }

  set(record: string, field: string, value: string): Op {
    const cur = this.record(record).fields[field];
    return this.local({ id: this.nextId(), record, kind: "set", field, value, at: this.clock.tick(), base: cur ? hlcKey(cur.at) : null });
  }

  append(record: string, field: string, value: string): Op {
    return this.local({ id: this.nextId(), record, kind: "append", field, value, at: this.clock.tick() });
  }

  /** Push the outbox, then pull. Throws if the network fails; the outbox is kept for the next try. */
  async sync(t: Transport): Promise<void> {
    if (this.state.outbox.length) {
      const sending = [...this.state.outbox];
      await t.push(sending);
      const sent = new Set(sending.map((o) => o.id));
      this.state.outbox = this.state.outbox.filter((o) => !sent.has(o.id));
    }
    const { ops, cursor } = await t.pull(this.state.cursor);
    for (const op of ops) {
      this.clock.observe(op.at);
      this.state.records[op.record] = apply(this.record(op.record), op);
    }
    this.state.cursor = cursor;
  }
}
