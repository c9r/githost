import assert from "node:assert/strict";
import { test } from "node:test";
import {
  builtShape,
  liveShape,
  uploadProblems,
  type BuiltConfig,
  type LiveVersion,
  type Shape,
} from "./drops.ts";

// The case that found it: the engine stopped exporting RunnerDomain, the live repo still bound it,
// and the engine uploads before repo.
const liveEngine: LiveVersion = {
  exports: {
    EngineDomain: { type: "durable-object" },
    RunnerDomain: { type: "durable-object" },
  },
  bindings: [
    { type: "durable_object_namespace", class_name: "EngineDomain" },
    { type: "durable_object_namespace", class_name: "RunnerDomain" },
    { type: "r2_bucket" },
  ],
};
const liveRepo: LiveVersion = {
  exports: {
    Beacon: { type: "worker" },
    RepoDomain: { type: "durable-object" },
  },
  bindings: [
    { type: "durable_object_namespace", class_name: "RepoDomain" },
    {
      type: "durable_object_namespace",
      class_name: "EngineDomain",
      script_name: "run-engine",
    },
    {
      type: "durable_object_namespace",
      class_name: "RunnerDomain",
      script_name: "run-engine",
    },
  ],
};
const builtEngine = (
  exports: NonNullable<BuiltConfig["exports"]>,
): BuiltConfig => ({
  exports,
  env: {
    EngineDomain: {
      type: "durable-object",
      worker: "run-engine",
      exportName: "EngineDomain",
    },
    packs: { type: "r2" },
  },
});
const builtRepo: BuiltConfig = {
  exports: {
    Beacon: { type: "worker" },
    RepoDomain: { type: "durable-object" },
  },
  env: {
    RepoDomain: {
      type: "durable-object",
      worker: "run-repo",
      exportName: "RepoDomain",
    },
    EngineDomain: {
      type: "durable-object",
      worker: "run-engine",
      exportName: "EngineDomain",
    },
  },
};
const order = ["run-engine", "run-repo"];
const live = (): Map<string, Shape> =>
  new Map([
    ["run-engine", liveShape("run-engine", [liveEngine])],
    ["run-repo", liveShape("run-repo", [liveRepo])],
  ]);
const planned = (engine: BuiltConfig): Map<string, Shape> =>
  new Map([
    ["run-engine", builtShape("run-engine", engine)],
    ["run-repo", builtShape("run-repo", builtRepo)],
  ]);

void test("dropping a class a live Worker still binds is refused, naming the binder", () => {
  const problems = uploadProblems(
    order,
    live(),
    planned(builtEngine({ EngineDomain: { type: "durable-object" } })),
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /run-engine drops .* RunnerDomain/);
  assert.match(problems[0]!, /run-repo still binds it/);
});

void test("a tombstone doesn't help while a live Worker still binds the class", () => {
  const problems = uploadProblems(
    order,
    live(),
    planned(
      builtEngine({
        EngineDomain: { type: "durable-object" },
        RunnerDomain: { type: "durable-object", state: "deleted" },
      }),
    ),
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /run-repo still binds it/);
});

void test("keeping the class one more release passes", () => {
  assert.deepEqual(
    uploadProblems(
      order,
      live(),
      planned(
        builtEngine({
          EngineDomain: { type: "durable-object" },
          RunnerDomain: { type: "durable-object" },
        }),
      ),
    ),
    [],
  );
});

void test("once nothing binds it, dropping needs the tombstone, and passes with it", () => {
  const unbound = new Map(live());
  unbound.set("run-repo", builtShape("run-repo", builtRepo));
  const without = uploadProblems(
    order,
    unbound,
    planned(builtEngine({ EngineDomain: { type: "durable-object" } })),
  );
  assert.equal(without.length, 1);
  assert.match(without[0]!, /without a tombstone/);
  assert.deepEqual(
    uploadProblems(
      order,
      unbound,
      planned(
        builtEngine({
          EngineDomain: { type: "durable-object" },
          RunnerDomain: { type: "durable-object", state: "deleted" },
        }),
      ),
    ),
    [],
  );
});

void test("binding a class its Worker doesn't export yet is refused", () => {
  const repo: BuiltConfig = {
    ...builtRepo,
    env: {
      ...builtRepo.env,
      JobDomain: {
        type: "durable-object",
        worker: "run-engine",
        exportName: "JobDomain",
      },
    },
  };
  // repo before the engine: the engine's new class isn't there yet.
  const problems = uploadProblems(
    ["run-repo", "run-engine"],
    live(),
    new Map([
      [
        "run-engine",
        builtShape(
          "run-engine",
          builtEngine({
            EngineDomain: { type: "durable-object" },
            JobDomain: { type: "durable-object" },
            RunnerDomain: { type: "durable-object" },
          }),
        ),
      ],
      ["run-repo", builtShape("run-repo", repo)],
    ]),
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /run-repo binds run-engine's .* JobDomain/);
});

void test("a first deploy (nothing live) passes in leaves-first order", () => {
  assert.deepEqual(
    uploadProblems(
      order,
      new Map(),
      planned(builtEngine({ EngineDomain: { type: "durable-object" } })),
    ),
    [],
  );
});

void test("a version listing no exports still shows its own classes through its bindings", () => {
  const s = liveShape("run-engine", [{ bindings: liveEngine.bindings! }]);
  assert.deepEqual([...s.classes].sort(), ["EngineDomain", "RunnerDomain"]);
});
