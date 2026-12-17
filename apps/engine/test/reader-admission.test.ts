// A reader's admission (src/reader-admission.ts): builds weighed by memory, a queue in order, a
// deadline that frees the place, and builds too large for a reader never admitted.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ENGINE_CLASSES } from "../src/engine-classes.ts";
import {
  Admission,
  buildWeight,
  endsFlight,
  FlightHolds,
  fitsReader,
  READER_MEMORY,
  readerBudget,
  watchingFollow,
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
    assert.equal(buildWeight(undefined), 400 * 2 ** 20);
    assert.equal(buildWeight(1000), 400 * 2 ** 20 + 256_000);
    assert.ok(fitsReader(30_000_000));
    assert.ok(!fitsReader(60_000_000), "that one is the writer's");
  });

  void it("lets every engine class hold one build of its most objects", () => {
    // A build past a class's memory would be admitted alone and run it out of memory: its object
    // limit (set by a push's memory) has to hold a clone of that many objects too, with the
    // process's own share and the gate's pressure margin left.
    for (const c of ENGINE_CLASSES) {
      if (c.maxObjects === null) continue;
      assert.ok(
        buildWeight(c.maxObjects) <= 0.9 * c.memory,
        `${c.instance}: a build of ${c.maxObjects} objects is ${buildWeight(c.maxObjects)} bytes, past 90% of ${c.memory}`,
      );
    }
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

void describe("a flight's room", () => {
  void it("is held from the head until the flight ends, and given back once", () => {
    const t = manualTimers();
    const holds = new FlightHolds(600_000, t.timer);
    let released = 0;
    holds.hold("a", () => (released += 1));
    assert.deepEqual(holds.flights(), ["a"]);
    assert.equal(released, 0);
    holds.end("a");
    holds.end("a");
    assert.equal(released, 1);
    assert.deepEqual(holds.flights(), []);
    t.fire();
    assert.equal(released, 1, "the cap's timer was cancelled");
  });

  void it("goes back at the cap when no follow sees the end", () => {
    const t = manualTimers();
    const holds = new FlightHolds(600_000, t.timer);
    let released = 0;
    holds.hold("a", () => (released += 1));
    t.fire();
    assert.equal(released, 1);
    assert.deepEqual(holds.flights(), []);
  });

  void it("is held once for a flight two requests share: the second's room goes back at once", () => {
    const t = manualTimers();
    const holds = new FlightHolds(600_000, t.timer);
    const back: string[] = [];
    holds.hold("a", () => back.push("first"));
    holds.hold("a", () => back.push("second"));
    assert.deepEqual(back, ["second"]);
    holds.end("a");
    assert.deepEqual(back, ["second", "first"]);
  });

  void it("ends at done, inline or failed, and at nothing else", () => {
    assert.ok(endsFlight('{"done":true,"total":9,"trailer":"x","parts":1}'));
    assert.ok(endsFlight('{"inline":"UEFDSw==","total":4,"trailer":"x"}'));
    assert.ok(endsFlight('{"failed":true,"reason":"r"}'));
    for (const line of [
      '{"stored":3}',
      '{"progress":{"written":1}}',
      "{}",
      "",
      "not json",
      "[1]",
    ])
      assert.ok(!endsFlight(line), line);
  });

  void it("looks only at a line's start, however long an inline line is", async () => {
    const big = "A".repeat(1_400_000);
    const text = `{"stored":0}\n{"inline":"${big}","total":4,"trailer":"x"}\n`;
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 1000)
          c.enqueue(bytes.slice(i, i + 1000));
        c.close();
      },
    });
    let ends = 0;
    const out = await new Response(
      watchingFollow(body, () => (ends += 1)),
    ).text();
    assert.equal(out.length, text.length);
    assert.equal(ends, 1);
  });

  void it("passes a follow through unchanged, and sees its end across chunks, once", async () => {
    const text =
      '{"stored":0}\n{}\n{"done":true,"total":9,"trailer":"x","parts":1}\n';
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 7)
          c.enqueue(bytes.slice(i, i + 7));
        c.close();
      },
    });
    let ends = 0;
    const out = await new Response(
      watchingFollow(body, () => (ends += 1)),
    ).text();
    assert.equal(out, text);
    assert.equal(ends, 1);
  });
});
