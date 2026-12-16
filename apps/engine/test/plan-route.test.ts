// The planning calls (src/plan-route.ts) over the real workflow.wasm: what crosses the wire is what
// plan.ts says, a file that can't be planned is an answer and not a fault, and one call leaves
// nothing for the next. What the planning decides is crates/workflow's own tests'.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, describe, it } from "node:test";
import { buildWasm } from "../../../scripts/build.ts";
import type * as Plan from "../src/plan.ts";
import { MAX_PLAN, planRoute } from "../src/plan-route.ts";

const SHA = "a".repeat(40);
const CI = `on: push
jobs:
  build:
    runs-on: ubuntu-latest
    outputs: { v: "1" }
    steps: [{ run: make }]
  test:
    needs: build
    strategy: { matrix: { os: [a, b] } }
    runs-on: ubuntu-latest
    steps: [{ run: 'echo \${{ secrets.KEY }}' }]
`;

let module: WebAssembly.Module;
before(async () => {
  await buildWasm();
  module = await WebAssembly.compile(
    await readFile(new URL("../build/workflow.wasm", import.meta.url)),
  );
});

const event: Plan.Event = {
  repo: "acme/web",
  event: "push",
  sha: SHA,
  ref: "refs/heads/main",
  actor: "ann",
};
const body = (input: unknown) =>
  new Response(typeof input === "string" ? input : JSON.stringify(input));

async function start(content: string): Promise<Plan.Planned<Plan.Started>> {
  const input: Plan.Start = {
    files: [{ path: ".github/workflows/ci.yml", content }],
    event,
  };
  const res = await planRoute("start", body(input), module);
  return (await res.json()) as Plan.Planned<Plan.Started>;
}

async function step(
  run: Plan.Run,
  jobs: readonly Plan.JobNow[],
): Promise<Plan.Stepped> {
  const input: Plan.Step = {
    path: run.path,
    source: CI,
    github: run.github,
    inputs: run.inputs,
    vars: {},
    cancelled: false,
    jobs,
  };
  const res = await planRoute("step", body(input), module);
  const got = (await res.json()) as Plan.Planned<Plan.Stepped>;
  if (got.ok === undefined) throw new Error(got.error);
  return got.ok;
}

const waiting = (j: Plan.Job): Plan.JobNow => ({
  ...j,
  state: "waiting",
  conclusion: null,
  continues: false,
  outputs: {},
});

void describe("planRoute", () => {
  void it("starts a run and takes it through its jobs, naming each one's secrets", async () => {
    const started = await start(CI);
    const run = started.ok?.runs[0];
    if (run === undefined) throw new Error(started.error);
    assert.deepEqual(
      run.jobs.map((j) => [j.key, j.needs, j.late]),
      [
        ["build", [], false],
        ["test (a)", ["build"], false],
        ["test (b)", ["build"], false],
      ],
    );
    const jobs = run.jobs.map(waiting);
    const first = await step(run, jobs);
    assert.deepEqual(
      first.ready.map((r) => r.key),
      ["build"],
    );
    assert.equal(first.ready[0]?.secrets.includes("KEY"), false);
    const next = await step(
      run,
      jobs.map((j) =>
        j.key === "build"
          ? {
              ...j,
              state: "done",
              conclusion: "success",
              outputs: { v: "1" },
            }
          : j,
      ),
    );
    assert.deepEqual(
      next.ready.map((r) => [r.key, r.secrets.includes("KEY"), r.allSecrets]),
      [
        ["test (a)", true, false],
        ["test (b)", true, false],
      ],
    );
    assert.deepEqual(next.ready[0]?.needs, {
      build: { result: "success", outputs: { v: "1" } },
    });
  });

  void it("answers why a file can't run, and why a call can't be read", async () => {
    const bad = await start("on: push\njobs: [");
    assert.match(bad.ok?.runs[0]?.error ?? "", /Invalid workflow file/);
    const res = await planRoute("step", body("{}"), module);
    assert.equal(res.status, 200);
    assert.equal(
      typeof ((await res.json()) as Plan.Planned<unknown>).error,
      "string",
    );
  });

  void it("keeps nothing from one call to the next", async () => {
    const one = await start(CI);
    await start("on: push\njobs: {a: {runs-on: x, steps: [{run: other}]}}");
    assert.deepEqual(await start(CI), one);
  });

  void it("refuses a call past its size, and any other route", async () => {
    await assert.rejects(
      planRoute("start", body("x".repeat(MAX_PLAN + 1)), module),
      { status: 413 },
    );
    await assert.rejects(planRoute("other", body("{}"), module), {
      status: 404,
    });
  });
});
