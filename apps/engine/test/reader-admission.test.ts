// A reader's admission (src/reader-admission.ts): builds weighed by memory, a queue in order, a
// deadline that frees the place, and builds too large for a reader never admitted.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Admission,
  buildWeight,
  fitsReader,
  READER_MEMORY,
  readerBudget,
} from "../src/reader-admission.ts";

/** Timers the test fires by hand. */
function manualTimers(): {
  timer: (ms: number, done: () => void) => () => void;
  fire: () => void;
} {
  const pending = new Set<() => void>();
  return {
    timer: (_ms, done) => {
      pending.add(done);
      return () => pending.delete(done);
    },
    fire: () => {
      for (const d of [...pending]) {
        pending.delete(d);
        d();
      }
    },
  };
}

void describe("reader admission", () => {
  void it("weighs a build by its objects, as eng-flight's bound does", () => {
    assert.equal(buildWeight(undefined), 100 * 2 ** 20);
    assert.equal(buildWeight(1000), 100 * 2 ** 20 + 2_048_000);
    assert.ok(fitsReader(5_000_000));
    assert.ok(!fitsReader(40_000_000), "that one is the writer's");
  });

  void it("admits while there's room, then queues in order, and a release lets the next in", async () => {
    const a = new Admission(300);
    const t = manualTimers();
    const one = await a.enter(200, 1000, t.timer);
    assert.ok(one !== undefined);
    const order: string[] = [];
    const two = a.enter(200, 1000, t.timer).then((r) => {
      order.push("two");
      return r;
    });
    const three = a.enter(50, 1000, t.timer).then((r) => {
      order.push("three");
      return r;
    });
    assert.equal(a.queued(), 2, "the small one doesn't overtake");
    one();
    const r2 = await two;
    const r3 = await three;
    assert.deepEqual(order, ["two", "three"]);
    assert.equal(a.inFlight(), 250);
    r2?.();
    r3?.();
    assert.equal(a.inFlight(), 0);
  });

  void it("refuses at once with no wait, after its deadline with one, and a build larger than the budget always", async () => {
    const a = new Admission(100);
    const t = manualTimers();
    const held = await a.enter(100, 0, t.timer);
    assert.ok(held !== undefined);
    assert.equal(await a.enter(10, 0, t.timer), undefined);
    const waiting = a.enter(10, 1000, t.timer);
    t.fire();
    assert.equal(await waiting, undefined);
    assert.equal(a.queued(), 0);
    held();
    assert.equal(await a.enter(101, 1000, t.timer), undefined);
    assert.ok(!a.fits(101));
  });

  void it("releases once, however often it's called", async () => {
    const a = new Admission(100);
    const r = await a.enter(60, 0);
    assert.ok(r !== undefined);
    r();
    r();
    assert.equal(a.inFlight(), 0);
  });

  void it("budgets a reader's memory less the shared caches and a tenth", () => {
    assert.equal(readerBudget(128 * 2 ** 20), 0);
    assert.ok(readerBudget(READER_MEMORY) < READER_MEMORY);
  });
});
