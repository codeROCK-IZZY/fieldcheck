import { describe, expect, it } from "vitest";
import { apply, Clock, compareHlc, content, emptyInspection, type Op } from "../src/core/model";
import { Device, ServerLog, type Transport } from "../src/core/sync";

const R = "r1";
const direct = (s: ServerLog): Transport => ({ push: async (o) => s.push(o), pull: async (n) => s.pull(n) });

describe("hybrid logical clock", () => {
  it("never goes backwards, even when the wall clock does", () => {
    let now = 1000;
    const c = new Clock("a", () => now);
    const a = c.tick();
    now = 500; // the device's clock was corrected backwards
    const b = c.tick();
    expect(compareHlc(b, a)).toBeGreaterThan(0);
  });

  it("orders after anything it has observed", () => {
    const c = new Clock("a", () => 10);
    c.observe({ wall: 5000, count: 3, device: "b" });
    expect(compareHlc(c.tick(), { wall: 5000, count: 3, device: "b" })).toBeGreaterThan(0);
  });
});

describe("merge", () => {
  it("is idempotent and order-independent", () => {
    const a = Device.fresh("a");
    const b = Device.fresh("b");
    const ops: Op[] = [a.set(R, "status:i1", "ok"), b.set(R, "status:i1", "issue"), a.append(R, "comments", "x"), b.set(R, "note:i2", "leak")];
    const forward = ops.reduce(apply, emptyInspection(R));
    const backward = [...ops].reverse().reduce(apply, emptyInspection(R));
    const twice = [...ops, ...ops].reduce(apply, emptyInspection(R));
    expect(content(backward)).toBe(content(forward));
    expect(content(twice)).toBe(content(forward));
  });

  it("flags a concurrent edit of the same field, not a sequential one", async () => {
    const server = new ServerLog();
    const a = Device.fresh("a");
    const b = Device.fresh("b");
    a.set(R, "status:i1", "ok");
    await a.sync(direct(server));
    await b.sync(direct(server));
    b.set(R, "status:i1", "issue"); // b saw a's value: sequential
    await b.sync(direct(server));
    expect(server.state(R).conflicts).toHaveLength(0);
    a.set(R, "note:i1", "from a");
    b.set(R, "note:i1", "from b"); // neither saw the other: concurrent
    await a.sync(direct(server));
    await b.sync(direct(server));
    await a.sync(direct(server));
    const state = server.state(R);
    expect(state.conflicts).toHaveLength(1);
    expect(state.conflicts[0]!.field).toBe("note:i1");
    expect(content(a.record(R))).toBe(content(state));
  });
});

describe("sync over a bad network", () => {
  it("a lost response doesn't duplicate a comment", async () => {
    const server = new ServerLog();
    const d = Device.fresh("a");
    d.append(R, "comments", "valve replaced");
    let first = true;
    const lossy: Transport = {
      push: async (o) => {
        const r = server.push(o);
        if (first) {
          first = false;
          throw new Error("response lost");
        }
        return r;
      },
      pull: async (n) => server.pull(n),
    };
    await expect(d.sync(lossy)).rejects.toThrow();
    expect(d.state.outbox).toHaveLength(1); // kept for the retry
    await d.sync(lossy);
    expect(server.state(R).lists.comments).toHaveLength(1);
    expect(d.state.outbox).toHaveLength(0);
  });

  it("a device offline for a long time gets exactly what it missed", async () => {
    const server = new ServerLog();
    const a = Device.fresh("a");
    const b = Device.fresh("b");
    for (let i = 0; i < 50; i++) a.set(R, `status:i${i % 10}`, i % 2 ? "ok" : "issue");
    await a.sync(direct(server));
    await b.sync(direct(server));
    expect(content(b.record(R))).toBe(content(server.state(R)));
    expect(b.state.cursor).toBe(50);
  });
});
