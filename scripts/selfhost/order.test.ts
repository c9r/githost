import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkerSpec } from "../../config/workers.ts";
import { WORKERS } from "../../config/workers.ts";
import { afterFirst, against, deployOrder, first } from "./order.ts";

const spec = (role: string, binds: WorkerSpec["binds"]): WorkerSpec =>
  ({ role, binds }) as unknown as WorkerSpec;

void describe("deployOrder", () => {
  void it("puts each Worker after what it binds, but by engine → api", () => {
    const order = deployOrder();
    for (const w of WORKERS)
      for (const e of w.binds)
        if (e.against !== true && (e.mode ?? "production") === "production")
          assert.ok(
            order.indexOf(e.to) < order.indexOf(w.role),
            `${w.role} after ${e.to}`,
          );
    assert.equal(order.length, WORKERS.length);
  });

  void it("still refuses a cycle that isn't marked", () => {
    assert.throws(
      () =>
        deployOrder([
          spec("a", [{ to: "b", classes: [] }] as never),
          spec("b", [{ to: "a", classes: [] }] as never),
        ]),
      /binding cycle/,
    );
  });
});

void describe("first", () => {
  void it("has engine up first without the edge only when api isn't live, and engine is in the deploy", () => {
    assert.deepEqual(against(), [{ role: "engine", to: "api" }]);
    const all = deployOrder();
    assert.deepEqual(
      first(all, () => false),
      ["engine"],
    );
    assert.deepEqual(
      first(all, (r) => r === "api"),
      [],
    );
    assert.deepEqual(
      first(["web"], () => false),
      [],
    );
  });

  void it("after engine's first upload, uploads it again with the edge once api is up", () => {
    const order = deployOrder();
    const again = afterFirst(order, ["engine"]);
    assert.equal(again.length, order.length);
    assert.equal(again.indexOf("engine"), again.indexOf("api") + 1);
    assert.deepEqual(afterFirst(order, []), order);
  });
});
