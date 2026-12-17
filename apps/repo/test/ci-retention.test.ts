// CI log retention (ci-retention-ops.ts): the setting an admin reads and writes (GitHub's
// artifact-and-log-retention, 1 to 90 days), reads that decide expiry by it as it is now, and
// ci/prune, which deletes expired logs and logs ZIPs a batch a step in one engine call (a fake
// here, recording each call), marks them, and arms the next step.
import * as Acts from "../src/acts/acts.ts";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub, SqlStorage } from "@cloudflare/workers-types";
import type { Granted } from "@githost/engine/contract";
import { importIssuerKeys, openClaims } from "@githost/lib/claims";
import { describe, expect, it } from "vitest";
import type * as Ci from "../src/ci/ci.ts";
import * as CiRetentionOps from "../src/ci/ci-retention-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const HEAD = "a".repeat(40);
const OWNER = 11;
const person: Repo.Actor = { accountId: OWNER, ownerId: null };
const DAY = CiSql.DAY_MS;

/** What the fake engine saw: each delete's grant and keys. It fails while `down` is set. */
interface World {
  deletes: { granted: Granted; keys: string[] }[];
  down: boolean;
}

let next = 0;

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

/** A constructed public repository owned by OWNER, whose engine deletes logs into `world`. */
async function repository(world: World): Promise<number> {
  const repoId = 7600 + next++;
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        deleteLogs(granted, keys) {
          if (world.down)
            return Promise.reject(new Error("engine unreachable"));
          world.deletes.push({ granted, keys: [...keys] });
          return Promise.resolve(keys.length);
        },
      },
    };
  });
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + seal },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "retention-" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  return repoId;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

/** A person signed in: OWNER owns the repository (admin, no Tenant call). */
async function as(id: number): Promise<Record<string, string>> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id,
      login: "u" + String(id),
      owner: null,
      chain: [],
      token: null,
      grantVersion: null,
      credential: { kind: "signed-in" },
      session: null,
    },
  });
  return { authorization: "Bearer " + seal };
}

/** A call to the Repo DO as `who` (undefined: anonymous): its status and JSON body. */
async function call<T>(
  repoId: number,
  method: string,
  path: string,
  who: number | undefined,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await stub(repoId).fetch("https://repo" + path, {
    method,
    headers: who === undefined ? {} : await as(who),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

/** PUT /ci/retention as the owner. */
const putDays = (repoId: number, days: unknown) =>
  call<Ci.LogRetention>(repoId, "PUT", "/ci/retention", OWNER, { days });

/**
 * A completed run of `count` jobs at attempt 1, each with a log stored at `at`: the run's id and
 * its jobs' ids.
 */
function runWithLogs(
  sql: SqlStorage,
  repoId: number,
  count: number,
  at: number,
): { runId: number; jobs: number[] } {
  const { workflowId } = CiRunsSql.registerWorkflow(
    sql,
    repoId,
    { path: ".githost/workflows/ci.yml", name: "CI" },
    at,
  );
  const run = CiRunsSql.insertRun(
    sql,
    repoId,
    {
      workflowId,
      title: null,
      event: "push",
      headOid: HEAD,
      headBranch: "main",
      actor: person,
      triggeringActor: person,
      status: "in_progress",
      pulls: [],
      act: Acts.NOBODY,
      noSecrets: null,
    },
    at,
  );
  const jobs: number[] = [];
  for (let i = 0; i < count; i++)
    jobs.push(
      CiSql.insertCheck(
        sql,
        repoId,
        {
          kind: "job",
          headOid: HEAD,
          headBranch: "main",
          name: "job " + String(i),
          creator: person,
          status: "in_progress",
          conclusion: null,
          detailsUrl: null,
          externalId: null,
          startedAt: at,
          completedAt: null,
          output: null,
          job: {
            runId: run.runId,
            suiteId: run.suiteId,
            attempt: 1,
            key: "job-" + String(i),
            needs: [],
          },
        },
        at,
      ).checkId,
    );
  sql.exec(
    "UPDATE ci_checks SET status = 'completed', conclusion = 'success', completed_at = ?, " +
      "log_bytes = 10, log_at = ? WHERE run_id = ?",
    at,
    at,
    run.runId,
  );
  return { runId: run.runId, jobs };
}

/** A built logs ZIP of run `runId`'s attempt 1, built at `at`. */
function builtZip(sql: SqlStorage, runId: number, at: number): void {
  sql.exec(
    "INSERT INTO ci_logs_zips (run_id, attempt, state, token, started_at, bytes, built_at) " +
      "VALUES (?, 1, 'built', 'built-token', ?, 99, ?)",
    runId,
    at,
    at,
  );
}

const seed = <T>(repoId: number, fn: (sql: SqlStorage) => T): Promise<T> =>
  inRepo(repoId, (c) => c.storage.transactionSync(() => fn(c.sql)));

/** The one queued ci/prune's due time, and how many ci/prune messages wait. */
const armed = (
  sql: SqlStorage,
): { due: number | undefined; queued: number } => ({
  due: sql
    .exec<{ due: number }>("SELECT due FROM ci_prune_armed WHERE id = 1")
    .toArray()[0]?.due,
  queued: sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM actor_queue WHERE type = 'ci/prune'",
    )
    .one().n,
});

const plan = (repoId: number, jobId: number) =>
  call(repoId, "GET", "/ci/jobs/" + String(jobId) + "/log/plan", undefined);

describe("CI log retention's setting", () => {
  it("reads 90 days until set, sets 1 to 90, and refuses anything else", async () => {
    const repoId = await repository({ deletes: [], down: false });
    expect(await call(repoId, "GET", "/ci/retention", OWNER)).toEqual({
      status: 200,
      body: { days: 90, maxDays: 90 },
    });
    expect(await putDays(repoId, 30)).toEqual({
      status: 200,
      body: { days: 30, maxDays: 90 },
    });
    expect(
      (await call<Ci.LogRetention>(repoId, "GET", "/ci/retention", OWNER)).body
        .days,
    ).toBe(30);
    for (const days of [1, 90])
      expect((await putDays(repoId, days)).body.days).toBe(days);
    for (const days of [0, 91, -1, 1.5, "30", null, undefined])
      expect((await putDays(repoId, days)).status).toBe(422);
    expect(
      (await call<Ci.LogRetention>(repoId, "GET", "/ci/retention", OWNER)).body
        .days,
    ).toBe(90);
  });

  it("is an admin's alone, to read and to write", async () => {
    const repoId = await repository({ deletes: [], down: false });
    for (const who of [undefined, 22]) {
      const read = await call(repoId, "GET", "/ci/retention", who);
      expect(read.status).toBeGreaterThanOrEqual(401);
      expect(read.status).toBeLessThanOrEqual(404);
      const write = await call(repoId, "PUT", "/ci/retention", who, {
        days: 5,
      });
      expect(write.status).toBeGreaterThanOrEqual(401);
      expect(write.status).toBeLessThanOrEqual(404);
    }
    const days = await inRepo(repoId, (c) => CiSql.selectRetentionDays(c.sql));
    expect(days).toBe(90);
  });
});

describe("expiry under the setting", () => {
  it("decides a log's and a ZIP's expiry by the retention as it is now", async () => {
    // The engine is down, so the prune a shortened retention arms (the Domain's alarm) deletes
    // nothing here: this is the reads' own decision.
    const repoId = await repository({ deletes: [], down: true });
    const tenDaysAgo = Date.now() - 10 * DAY;
    const { runId, jobs } = await seed(repoId, (sql) => {
      const r = runWithLogs(sql, repoId, 1, tenDaysAgo);
      builtZip(sql, r.runId, tenDaysAgo);
      return r;
    });
    const [job] = jobs;
    if (job === undefined) throw new Error("one job");
    const claim = () =>
      call<Ci.RunLogs>(
        repoId,
        "POST",
        "/ci/runs/" + String(runId) + "/logs/claim",
        undefined,
        {},
      );
    expect((await plan(repoId, job)).status).toBe(200);
    expect((await claim()).body.state).toBe("built");
    // Shortened past their age: both expired, and the job says so.
    await putDays(repoId, 5);
    expect((await plan(repoId, job)).status).toBe(410);
    expect((await claim()).status).toBe(410);
    const shown = await call<Ci.CheckVal>(
      repoId,
      "GET",
      "/ci/jobs/" + String(job),
      undefined,
    );
    expect(shown.body.log).toBe("expired");
    expect(shown.body.logExpiresAt).toBe(tenDaysAgo + 5 * DAY);
    // Lengthened again before any prune: stored once more, as GitHub's applies to what's kept.
    await putDays(repoId, 30);
    expect((await plan(repoId, job)).status).toBe(200);
    expect((await claim()).body.state).toBe("built");
  });
});

describe("ci/prune", () => {
  it("deletes at most a batch in one engine call, marks it, and arms the next step at once when full", async () => {
    const world: World = { deletes: [], down: false };
    const repoId = await repository(world);
    const old = Date.now() - 100 * DAY;
    const fresh = Date.now() - DAY;
    const { expired, zipRun, kept } = await seed(repoId, (sql) => {
      const a = runWithLogs(sql, repoId, CiRetentionOps.PRUNE_BATCH + 2, old);
      builtZip(sql, a.runId, old + 1);
      const b = runWithLogs(sql, repoId, 1, fresh);
      return { expired: a.jobs, zipRun: a.runId, kept: b.jobs };
    });
    const repo = "r" + String(repoId);
    const keyOf = (j: number) => "ci/" + repo + "/logs/" + String(j);
    const zipKey = "ci/" + repo + "/logs-zip/" + String(zipRun) + "/1";

    // Step 1: a full batch, the oldest logs, in one call; marked; the next step armed for now.
    const now1 = Date.now();
    await inRepo(repoId, (c) => CiRetentionOps.prune(c, now1));
    expect(world.deletes).toHaveLength(1);
    const first = world.deletes[0];
    if (first === undefined) throw new Error("one delete");
    expect(first.keys).toEqual(
      expired.slice(0, CiRetentionOps.PRUNE_BATCH).map(keyOf),
    );
    // Its grant writes this repository and names exactly those keys.
    expect(first.granted.scope.keys).toEqual(first.keys);
    const opened = await openClaims(first.granted.grant, {
      keys: await importIssuerKeys(
        TEST_KEYS.principalPublic,
        TEST_KEYS.servicePublic,
      ),
      self: "engine",
      now: Date.now(),
    });
    expect(opened.claims).toMatchObject({
      purpose: "log",
      repo,
      write: repo,
    });
    await inRepo(repoId, (c) => {
      expect(armed(c.sql)).toEqual({ due: now1, queued: 1 });
      const gone = c.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM ci_checks WHERE log_gone_at IS NOT NULL",
        )
        .one().n;
      expect(gone).toBe(CiRetentionOps.PRUNE_BATCH);
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'ci/prune'");
    });

    // Step 2: the rest, logs then the ZIP; less than a batch, so the next is the kept log's expiry.
    const now2 = Date.now();
    await inRepo(repoId, (c) => CiRetentionOps.prune(c, now2));
    expect(world.deletes.map((d) => d.keys)).toEqual([
      first.keys,
      [...expired.slice(CiRetentionOps.PRUNE_BATCH).map(keyOf), zipKey],
    ]);
    await inRepo(repoId, (c) => {
      expect(armed(c.sql)).toEqual({ due: fresh + 90 * DAY, queued: 1 });
      expect(c.sql.exec("SELECT 1 FROM ci_logs_zips").toArray().length).toBe(0);
    });

    // Nothing more has expired: a step makes no engine call.
    await inRepo(repoId, (c) => CiRetentionOps.prune(c, Date.now()));
    expect(world.deletes).toHaveLength(2);

    // A pruned log reads expired, even with the retention lengthened; the kept one is stored.
    const [prunedJob] = expired;
    const [keptJob] = kept;
    if (prunedJob === undefined || keptJob === undefined)
      throw new Error("jobs");
    await putDays(repoId, 90);
    expect((await plan(repoId, prunedJob)).status).toBe(410);
    expect(
      (
        await call<Ci.CheckVal>(
          repoId,
          "GET",
          "/ci/jobs/" + String(prunedJob),
          undefined,
        )
      ).body.log,
    ).toBe("expired");
    expect((await plan(repoId, keptJob)).status).toBe(200);
    expect(
      (
        await call(
          repoId,
          "POST",
          "/ci/runs/" + String(zipRun) + "/logs/claim",
          undefined,
          {},
        )
      ).status,
    ).toBe(410);
  });

  it("marks nothing when the engine fails, and arms its own retry", async () => {
    const world: World = { deletes: [], down: true };
    const repoId = await repository(world);
    await seed(repoId, (sql) =>
      runWithLogs(sql, repoId, 3, Date.now() - 100 * DAY),
    );
    const now = Date.now();
    await inRepo(repoId, (c) => CiRetentionOps.prune(c, now));
    await inRepo(repoId, (c) => {
      expect(armed(c.sql).due).toBe(now + CiRetentionOps.PRUNE_RETRY_MS);
      expect(
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM ci_checks WHERE log_gone_at IS NOT NULL",
          )
          .one().n,
      ).toBe(0);
    });
    // Up again: the same keys are deleted then.
    world.down = false;
    await inRepo(repoId, (c) => CiRetentionOps.prune(c, Date.now()));
    expect(world.deletes.map((d) => d.keys.length)).toEqual([3]);
  });

  it("is armed at once by a shortened retention", async () => {
    const world: World = { deletes: [], down: false };
    const repoId = await repository(world);
    const stored = Date.now() - 10 * DAY;
    const { jobs } = await seed(repoId, (sql) =>
      runWithLogs(sql, repoId, 1, stored),
    );
    await inRepo(repoId, (c) => {
      expect(armed(c.sql)).toEqual({ due: undefined, queued: 0 });
    });
    await putDays(repoId, 5);
    // The Domain's alarm runs it (here, unless it already has): the log is deleted.
    for (let i = 0; i < 3 && world.deletes.length === 0; i++)
      await runDurableObjectAlarm(stub(repoId));
    expect(world.deletes.map((d) => d.keys)).toEqual([
      jobs.map((j) => "ci/r" + String(repoId) + "/logs/" + String(j)),
    ]);
    await inRepo(repoId, (c) => {
      expect(armed(c.sql)).toEqual({ due: undefined, queued: 0 });
    });
  });
});
