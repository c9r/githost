import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Role, WorkerSpec } from "../../config/workers.ts";
import { WORKERS } from "../../config/workers.ts";
import { afterFirst, against, deployOrder, first } from "./order.ts";

/** A real Worker's spec with its bindings replaced. */
function spec(role: Role, binds: WorkerSpec["binds"]): WorkerSpec {
  const w = WORKERS.find((x) => x.role === role);
  if (w === undefined) throw new Error(`no Worker ${role}`);
  return { ...w, binds };
}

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
          spec("web", [{ to: "mcp", classes: [] }]),
          spec("mcp", [{ to: "web", classes: [] }]),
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
