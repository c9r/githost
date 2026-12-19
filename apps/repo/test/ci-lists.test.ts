// The ci aspect's workflows, runs and jobs: what the reads return and how they page. Runs are made
// with CiRunsSql directly, as the trigger will make them, since no route makes one yet.
import * as EventsSql from "../src/events/events-sql.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actBy, byOf } from "./fixtures/acts.ts";
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type * as Ci from "../src/ci/ci.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const HEAD = "a".repeat(40);
const AT = 1_765_000_000_000;
const person: Repo.Actor = { accountId: 11, ownerId: null };

async function fresh(name: string): Promise<DurableObjectStub<RepoDomain>> {
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + seal },
    body: JSON.stringify({
      repoId: 1,
      ownerId: 11,
      tenantId: 11,
      name,
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  return stub;
}

/** Writes with the object's own SQL, in one transaction. */
const seed = <T>(
  stub: DurableObjectStub<RepoDomain>,
  fn: (sql: SqlStorage) => T,
): Promise<T> =>
  runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.transactionSync(() => fn(state.storage.sql)),
  );

/** An anonymous read: the repository is public. */
async function get<T>(
  stub: DurableObjectStub<RepoDomain>,
  path: string,
): Promise<{ status: number; body: T }> {
  const res = await stub.fetch("https://repo" + path);
  return { status: res.status, body: await res.json<T>() };
}

const run = (
  workflowId: number,
  over: Partial<CiRunsSql.RunInsert> = {},
): CiRunsSql.RunInsert => ({
  workflowId,
  title: null,
  event: "push",
  headOid: HEAD,
  headBranch: "main",
  actor: person,
  triggeringActor: person,
  status: "queued",
  pulls: [],
  act: Acts.NOBODY,
  noSecrets: null,
  ...over,
});

const finish = (sql: SqlStorage, runId: number, conclusion: Ci.Conclusion) =>
  sql.exec(
    "UPDATE ci_runs SET status = 'completed', conclusion = ? WHERE run_id = ?",
    conclusion,
    runId,
  );

describe("ci workflows, runs and jobs", () => {
  it("lists workflows and runs newest first, numbered per workflow, filtered by each key", async () => {
    const stub = await fresh("ci-runs-list");
    await seed(stub, (sql) => {
      const ci = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      const nightly = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/nightly.yml", name: "Nightly" },
        AT,
      );
      // Registering again keeps the id and follows the file's name.
      expect(
        CiRunsSql.registerWorkflow(
          sql,
          1,
          { path: ".githost/workflows/ci.yml", name: "CI" },
          AT + 1,
        ).workflowId,
      ).toBe(ci.workflowId);
      const a = CiRunsSql.insertRun(sql, 1, run(ci.workflowId), AT);
      CiRunsSql.insertRun(
        sql,
        1,
        run(ci.workflowId, {
          event: "pull_request",
          headBranch: "wrap",
          pulls: [2],
        }),
        AT,
      );
      CiRunsSql.insertRun(
        sql,
        1,
        run(nightly.workflowId, { event: "schedule" }),
        AT,
      );
      finish(sql, a.runId, "success");
    });

    // The count is the repository's, whatever the page holds.
    const onePage = await get<Ci.WorkflowsPage>(stub, "/ci/workflows?limit=1");
    expect(onePage.body).toMatchObject({ total: 2, next: "1" });
    expect(onePage.body.items).toHaveLength(1);
    const wf = await get<Ci.WorkflowsPage>(stub, "/ci/workflows");
    expect(wf.body.total).toBe(2);
    expect(wf.body.items.map((w) => [w.workflowId, w.name])).toEqual([
      [1, "CI"],
      [2, "Nightly"],
    ]);
    expect((await get<Ci.WorkflowVal>(stub, "/ci/workflows/2")).body.path).toBe(
      ".githost/workflows/nightly.yml",
    );
    expect((await get(stub, "/ci/workflows/9")).status).toBe(404);

    const all = await get<Repo.Page<Ci.RunVal>>(stub, "/ci/runs");
    expect(
      all.body.items.map((r) => [r.runId, r.workflowName, r.runNumber]),
    ).toEqual([
      [3, "Nightly", 1],
      [2, "CI", 2],
      [1, "CI", 1],
    ]);
    expect(all.body.next).toBeNull();
    const ids = async (q: string) =>
      (await get<Repo.Page<Ci.RunVal>>(stub, "/ci/runs" + q)).body.items.map(
        (r) => r.runId,
      );
    expect(await ids("?workflow=1")).toEqual([2, 1]);
    expect(await ids("?branch=wrap")).toEqual([2]);
    expect(await ids("?event=schedule")).toEqual([3]);
    expect(await ids("?status=success")).toEqual([1]);
    expect(await ids("?status=queued")).toEqual([3, 2]);
    expect(await ids("?head=" + HEAD + "&event=push")).toEqual([1]);
    expect(await ids("?workflow=1&branch=main&status=completed")).toEqual([1]);

    const first = await get<Repo.Page<Ci.RunVal>>(stub, "/ci/runs?limit=2");
    expect(first.body.items.map((r) => r.runId)).toEqual([3, 2]);
    expect(first.body.next).toBe("2");
    expect(await ids("?limit=2&cursor=" + String(first.body.next))).toEqual([
      1,
    ]);

    const wfRuns = await get<Repo.Page<Ci.RunVal>>(
      stub,
      "/ci/workflows/1/runs",
    );
    expect(wfRuns.body.items.map((r) => r.runId)).toEqual([2, 1]);
    expect((await get(stub, "/ci/workflows/9/runs")).status).toBe(404);

    const one = await get<Ci.RunVal>(stub, "/ci/runs/2");
    expect(one.body).toMatchObject({
      runId: 2,
      workflowPath: ".githost/workflows/ci.yml",
      event: "pull_request",
      headBranch: "wrap",
      pulls: [2],
      attempt: 1,
      cancelRequested: false,
      approved: null,
      noSecrets: null,
      actor: person,
    });
    expect((await get(stub, "/ci/runs/9")).status).toBe(404);
    expect((await get(stub, "/ci/runs?status=bogus")).status).toBe(400);
    expect((await get(stub, "/ci/runs?head=abc")).status).toBe(422);
  });

  it("filters by actor, and answers totals kept as runs are made and settle (none past one filter)", async () => {
    const stub = await fresh("ci-runs-totals");
    const agent: Repo.Actor = { accountId: 2_000_001, ownerId: 11 };
    await seed(stub, (sql) => {
      const ci = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      const a = CiRunsSql.insertRun(sql, 1, run(ci.workflowId), AT);
      CiRunsSql.insertRun(
        sql,
        1,
        run(ci.workflowId, { actor: agent, headBranch: "wrap" }),
        AT,
      );
      CiRunsSql.insertRun(sql, 1, run(ci.workflowId, { actor: agent }), AT);
      // Settled through the writer the runner's reports use, then re-run: the triggers follow
      // status and conclusion both ways.
      CiRunsSql.updateRunState(
        sql,
        a.runId,
        { status: "completed", conclusion: "failure" },
        AT + 1,
      );
    });
    type Page = { items: { runId: number }[]; total: number | null };
    const page = async (q: string) =>
      (await get<Page>(stub, "/ci/runs" + q)).body;
    const ids = async (q: string) => (await page(q)).items.map((r) => r.runId);
    expect(await ids("?actor=2000001")).toEqual([3, 2]);
    expect(await ids("?actor=11")).toEqual([1]);
    expect(await ids("?actor=99")).toEqual([]);
    expect((await page("")).total).toBe(3);
    expect((await page("?actor=2000001")).total).toBe(2);
    expect((await page("?actor=99")).total).toBe(0);
    expect((await page("?workflow=1")).total).toBe(3);
    expect((await page("?branch=wrap")).total).toBe(1);
    expect((await page("?status=queued")).total).toBe(2);
    expect((await page("?status=failure")).total).toBe(1);
    expect((await page("?limit=1")).total).toBe(3);
    // Two filters: no total is kept for the pair.
    expect((await page("?actor=2000001&branch=wrap")).total).toBeNull();
    expect(await ids("?actor=2000001&branch=wrap")).toEqual([2]);

    await seed(stub, (sql) => {
      CiRunsSql.startAttempt(
        sql,
        1,
        2,
        { by: person, act: Acts.NOBODY, noSecrets: null },
        AT + 2,
      );
    });
    expect((await page("?status=queued")).total).toBe(3);
    expect((await page("?status=failure")).total).toBe(0);
    expect((await page("?status=completed")).total).toBe(0);
    expect((await page("")).total).toBe(3);
  });

  it("is whoever asked for it again's, when a hook began it; a stranger's code stays a stranger's", async () => {
    const stub = await fresh("ci-runs-foreign");
    const got = await seed(stub, (sql) => {
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      return (["mod", "stranger", "writer"] as const).map((standing) => {
        const { act } = byOf(sql, standing);
        const { runId } = CiRunsSql.insertRun(
          sql,
          1,
          run(workflowId, { act }),
          AT,
        );
        const again = ActsSql.put(sql, actBy(person, { cause: act }));
        CiRunsSql.startAttempt(
          sql,
          runId,
          2,
          { by: person, act: again, noSecrets: null },
          AT + 1,
        );
        return EventsSql.standingOf(sql, CiRunsSql.selectBy(sql, 1, runId));
      });
    });
    expect(got).toEqual(["writer", "stranger", "writer"]);
  });

  it("a page filtered by two keys walks at most RUN_WINDOW runs, coming back short with a next", async () => {
    const stub = await fresh("ci-runs-window");
    await seed(stub, (sql) => {
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      // The one match is the oldest; RUN_WINDOW + 5 newer runs on main don't match.
      CiRunsSql.insertRun(sql, 1, run(workflowId, { event: "schedule" }), AT);
      for (let i = 0; i < CiRunsSql.RUN_WINDOW + 5; i++)
        CiRunsSql.insertRun(sql, 1, run(workflowId), AT);
    });
    const first = await get<Repo.Page<Ci.RunVal>>(
      stub,
      "/ci/runs?branch=main&event=schedule",
    );
    expect(first.body.items).toEqual([]);
    // The window was the newest RUN_WINDOW runs: the next page starts below the last one walked.
    // Runs 1006 down to 7: the next page starts below run 7.
    expect(first.body.next).toBe("7");
    const second = await get<Repo.Page<Ci.RunVal>>(
      stub,
      "/ci/runs?branch=main&event=schedule&cursor=" + String(first.body.next),
    );
    expect(second.body.items.map((r) => r.runId)).toEqual([1]);
    expect(second.body.next).toBeNull();
    // A numbered page counts through the same window, which ended first: refused, not empty.
    const counted = await get(
      stub,
      "/ci/runs?branch=main&event=schedule&skip=30",
    );
    expect(counted.status).toBe(422);
    // One filter counts in its index, so it has no window.
    const deep = await get<Repo.Page<Ci.RunVal>>(
      stub,
      "/ci/runs?branch=main&limit=10&skip=1000",
    );
    expect(deep.body.items.map((r) => r.runId)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(deep.body.next).toBeNull();
  });

  it("lists a run's jobs by attempt; a job carries its workflow and event; a check run isn't a job", async () => {
    const stub = await fresh("ci-runs-jobs");
    await seed(stub, (sql) => {
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      const r = CiRunsSql.insertRun(sql, 1, run(workflowId), AT);
      for (const [key, needs] of [
        ["build", []],
        ["test", ["build"]],
      ] as const)
        CiSql.insertCheck(
          sql,
          1,
          {
            kind: "job",
            headOid: HEAD,
            headBranch: "main",
            name: key,
            creator: person,
            status: "queued",
            conclusion: null,
            detailsUrl: null,
            externalId: null,
            startedAt: null,
            completedAt: null,
            output: null,
            job: { runId: r.runId, suiteId: r.suiteId, attempt: 1, key, needs },
          },
          AT,
        );
      CiSql.insertCheck(
        sql,
        1,
        {
          kind: "check",
          headOid: HEAD,
          headBranch: null,
          name: "lint",
          creator: person,
          status: "queued",
          conclusion: null,
          detailsUrl: null,
          externalId: null,
          startedAt: null,
          completedAt: null,
          output: null,
        },
        AT,
      );
    });
    const jobs = await get<Ci.JobsPage>(stub, "/ci/runs/1/jobs");
    // Two jobs; the check run on the same head isn't one.
    expect(jobs.body.total).toBe(2);
    expect(
      jobs.body.items.map((j) => [
        j.checkId,
        j.key,
        j.needs,
        j.workflowName,
        j.runEvent,
        j.attempt,
      ]),
    ).toEqual([
      [1, "build", [], "CI", "push", 1],
      [2, "test", ["build"], "CI", "push", 1],
    ]);
    const paged = await get<Repo.Page<Ci.CheckVal>>(
      stub,
      "/ci/runs/1/attempts/1/jobs?limit=1&cursor=1",
    );
    expect(paged.body.items.map((j) => j.checkId)).toEqual([2]);
    expect((paged.body as Ci.JobsPage).total).toBe(2);
    expect(jobs.body.states).toEqual({
      failed: 0,
      canceled: 0,
      running: 0,
      waiting: 2,
    });
    // A failure on a page that isn't shown is still told of.
    await seed(stub, (sql) =>
      sql.exec(
        "UPDATE ci_checks SET status = 'completed', conclusion = 'failure' WHERE check_id = 2",
      ),
    );
    const other = await get<Ci.JobsPage>(stub, "/ci/runs/1/jobs?limit=1");
    expect(other.body.items.map((j) => j.checkId)).toEqual([1]);
    expect(other.body.states).toMatchObject({ failed: 1, waiting: 1 });
    expect(other.body.failing).toEqual([{ checkId: 2, name: "test" }]);
    await seed(stub, (sql) =>
      sql.exec(
        "UPDATE ci_checks SET status = 'queued', conclusion = NULL WHERE check_id = 2",
      ),
    );
    expect((await get(stub, "/ci/runs/1/attempts/2/jobs")).status).toBe(404);
    expect((await get(stub, "/ci/runs/9/jobs")).status).toBe(404);
    expect((await get<Ci.CheckVal>(stub, "/ci/jobs/2")).body).toMatchObject({
      kind: "job",
      runId: 1,
      suiteId: 1,
      name: "test",
    });
    // The app's check run: a check, not a job.
    expect((await get(stub, "/ci/jobs/3")).status).toBe(404);
    expect(
      (await get<Ci.CheckVal>(stub, "/ci/checks/3")).body.workflowName,
    ).toBe(null);
  });
});
