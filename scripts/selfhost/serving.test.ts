import assert from "node:assert/strict";
import { test } from "node:test";
import type { CfResult } from "./cf.ts";
import { readServing, servingProblems, type ServedVersion } from "./serving.ts";

const since = "2026-12-16T03:41:26.000Z";
const v = (over: Partial<ServedVersion>): ServedVersion => ({
  id: "v-new",
  percentage: 100,
  tag: "bf9140698abc",
  triggeredBy: "upload",
  createdOn: "2026-12-16T03:42:00.000Z",
  ...over,
});

void test("every Worker wholly on the deployed commit passes", () => {
  assert.deepEqual(
    servingProblems(
      [
        { worker: "run-auth", versions: [v({})] },
        { worker: "run-api", versions: [v({ id: "v-api" })] },
      ],
      "bf9140698abc",
      since,
    ),
    [],
  );
});

void test("a Worker left on an earlier upload is named", () => {
  const problems = servingProblems(
    [
      { worker: "run-auth", versions: [v({})] },
      {
        worker: "run-api",
        versions: [v({ id: "v-old", tag: "c00ff5a64def" })],
      },
    ],
    "bf9140698abc",
    since,
  );
  assert.equal(problems.length, 1);
  assert.match(
    problems[0]!,
    /^run-api serves v-old, uploaded from c00ff5a64def/,
  );
});

void test("an untagged version is not taken for this deploy's", () => {
  const problems = servingProblems(
    [{ worker: "run-api", versions: [v({ tag: null })] }],
    "bf9140698abc",
    since,
  );
  assert.match(problems[0]!, /with no commit tag/);
});

void test("a split between two versions fails, whatever their tags", () => {
  const problems = servingProblems(
    [
      {
        worker: "run-api",
        versions: [v({ percentage: 90 }), v({ id: "v-old", percentage: 10 })],
      },
    ],
    "bf9140698abc",
    since,
  );
  assert.match(problems[0]!, /^run-api is split: v-new 90%.*v-old 10%/);
});

void test("a secret set during the deploy keeps the Worker on it; one set before doesn't", () => {
  const during = v({
    tag: null,
    triggeredBy: "secret",
    createdOn: "2026-12-16T03:43:00.000Z",
  });
  const before = v({
    tag: null,
    triggeredBy: "secret",
    createdOn: "2026-12-16T03:30:00.000Z",
  });
  assert.deepEqual(
    servingProblems(
      [{ worker: "run-engine", versions: [during] }],
      "bf9140698abc",
      since,
    ),
    [],
  );
  assert.equal(
    servingProblems(
      [{ worker: "run-engine", versions: [before] }],
      "bf9140698abc",
      since,
    ).length,
    1,
  );
});

void test("readServing reads the newest deployment's versions and their annotations", async () => {
  const calls: string[][] = [];
  const out = (o: unknown): CfResult => ({
    code: 0,
    stdout: JSON.stringify(o),
    stderr: "",
  });
  const serving = await readServing(async (args) => {
    calls.push(args);
    if (args[1] === "deployments")
      return out({
        deployments: [
          { versions: [{ version_id: "v-new", percentage: 100 }] },
          { versions: [{ version_id: "v-old", percentage: 100 }] },
        ],
      });
    return out({
      annotations: {
        "workers/tag": "bf9140698abc",
        "workers/triggered_by": "upload",
      },
      created_on: "2026-12-16T03:42:00.000Z",
    });
  }, "run-api");
  assert.deepEqual(serving, { worker: "run-api", versions: [v({})] });
  assert.deepEqual(calls, [
    ["workers", "deployments", "list", "--worker", "run-api"],
    ["workers", "versions", "get", "v-new", "--worker", "run-api"],
  ]);
});

void test("readServing says which call failed", async () => {
  await assert.rejects(
    readServing(
      async () => ({ code: 1, stdout: "", stderr: "[10007] not found" }),
      "run-api",
    ),
    /run-api's deployments: .*10007/,
  );
});
