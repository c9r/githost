import assert from "node:assert/strict";
import { test } from "node:test";
import type { CfResult } from "./cf.ts";
import {
  behind,
  orgTenantsOf,
  PROBED_TENANTS,
  readServing,
  servingProblems,
  waitForObjects,
  type ServedVersion,
} from "./serving.ts";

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

const TAG = "bf9140698abc";
const OLD = "c00ff5a64def";

void test("orgTenantsOf reads cf d1 query's rows, once each, at most PROBED_TENANTS", () => {
  assert.deepEqual(
    orgTenantsOf([
      { results: [{ tenant: 1 }, { tenant: 7 }, { tenant: 7 }], success: true },
    ]),
    [1, 7],
  );
  assert.deepEqual(orgTenantsOf([{ results: [] }]), []);
  const many = Array.from({ length: 15 }, (_, i) => ({ tenant: i + 1 }));
  assert.equal(orgTenantsOf([{ results: many }]).length, PROBED_TENANTS);
  assert.throws(
    () => orgTenantsOf([{ results: [{ tenant: "7" }] }]),
    /isn't an id/,
  );
  assert.throws(() => orgTenantsOf([{ error: "x" }]), /no rows/);
});

void test("behind passes only web and the Tenant both on the tag, and says which isn't", () => {
  assert.equal(
    behind({ tenant: 7, answer: { web: TAG, tenant: TAG, repo: null } }, TAG),
    undefined,
  );
  assert.equal(
    behind({ tenant: 7, answer: { web: TAG, tenant: null, repo: null } }, TAG),
    "t7: the Tenant on earlier code (no /version)",
  );
  assert.equal(
    behind({ tenant: 7, answer: { web: OLD, tenant: OLD, repo: null } }, TAG),
    `t7: web on ${OLD}, the Tenant on ${OLD}`,
  );
  assert.equal(
    behind({ tenant: 7, answer: "web answered 502" }, TAG),
    "t7: web answered 502",
  );
});

/** A fetch answering from `script`, by round, for each Tenant; every URL asked kept in `asked`. */
function fakeFetch(
  script: (round: number, tenant: number) => Response | Error,
  asked: string[],
  round: () => number,
): typeof fetch {
  return (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    asked.push(url.pathname + url.search);
    const a = script(round(), Number(url.searchParams.get("tenant")));
    return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
  };
}

void test("waitForObjects polls until each Tenant runs the tag, and asks a settled one no more", async () => {
  let t = 0;
  let rounds = 0;
  const asked: string[] = [];
  const said: string[] = [];
  const problems = await waitForObjects({
    host: "githost.example",
    tag: TAG,
    tenants: [1, 7],
    say: (l) => said.push(l),
    // Tenant 1 is on it at once; tenant 7's object answers 404 (earlier code) for two rounds.
    fetch: fakeFetch(
      (round, tenant) =>
        Response.json({
          web: TAG,
          tenant: tenant === 7 && round < 2 ? null : TAG,
          repo: null,
        }),
      asked,
      () => rounds,
    ),
    now: () => t,
    sleep: (ms) => {
      t += ms;
      rounds++;
      return Promise.resolve();
    },
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(asked, [
    "/healthz/version?tenant=1",
    "/healthz/version?tenant=7",
    "/healthz/version?tenant=7",
    "/healthz/version?tenant=7",
  ]);
  assert.equal(t, 30_000);
  // A line when what's waited on changes, not every round.
  assert.deepEqual(said, [
    `  1 of 2 on ${TAG}; waiting on t7: the Tenant on earlier code (no /version)`,
    `  2 of 2 on ${TAG}`,
  ]);
});

void test("waitForObjects gives up after its wait, naming what's still behind", async () => {
  let t = 0;
  const asked: string[] = [];
  const problems = await waitForObjects({
    host: "githost.example",
    tag: TAG,
    tenants: [7, 9],
    say: () => undefined,
    fetch: fakeFetch(
      (_round, tenant) =>
        tenant === 9
          ? new Error("connect ECONNREFUSED")
          : Response.json({ web: TAG, tenant: OLD, repo: null }),
      asked,
      () => 0,
    ),
    now: () => t,
    sleep: (ms) => {
      t += ms;
      return Promise.resolve();
    },
  });
  assert.deepEqual(problems, [
    `t7: the Tenant on ${OLD}`,
    "t9: no answer (connect ECONNREFUSED)",
  ]);
  // Ten minutes, every 15 s: the first ask and 40 more.
  assert.equal(asked.length, 2 * 41);
  assert.ok(t <= 10 * 60_000);
});

void test("waitForObjects reads web's own 404 as earlier code, and another status as itself", async () => {
  const problems = await waitForObjects({
    host: "githost.example",
    tag: TAG,
    tenants: [3, 4],
    say: () => undefined,
    fetch: fakeFetch(
      (_round, tenant) =>
        new Response("nope", { status: tenant === 3 ? 404 : 503 }),
      [],
      () => 0,
    ),
    waitMs: 0,
    sleep: () => Promise.resolve(),
  });
  assert.deepEqual(problems, [
    "t3: web on no tag, the Tenant on earlier code (no /version)",
    "t4: web answered 503",
  ]);
});
