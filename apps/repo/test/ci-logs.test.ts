// A run attempt's logs as one ZIP (ci-logs-ops.ts claimRunLogs, ci-service.ts): 404 until every job
// of the attempt finished, one build at a time per attempt (a mark the Repo DO holds), a dead
// build's mark taken over past its timeout, and RepoService's download, which builds through
// EngineDomain (a fake here: it stores what the Container would) and streams the ZIP from R2.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { LogsZipRequest } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import type * as Ci from "../src/ci/ci.ts";
import type { LogsZip } from "../src/ci/ci-service.ts";
import * as CiLogsOps from "../src/ci/ci-logs-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const HEAD = "a".repeat(40);
const person: Repo.Actor = { accountId: 11, ownerId: null };

let next = 0;

/** A new public repository `r<repoId>`, so RepoService finds it by id. */
async function fresh(
  visibility: "public" | "private" = "public",
): Promise<{ stub: DurableObjectStub<RepoDomain>; repoId: number }> {
  const repoId = 7100 + next++;
  const name = "r" + String(repoId);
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
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "logs-" + String(repoId),
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return { stub, repoId };
}

/** Writes with the object's own SQL, in one transaction. */
const seed = <T>(
  stub: DurableObjectStub<RepoDomain>,
  fn: (sql: SqlStorage) => T,
): Promise<T> =>
  runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.transactionSync(() => fn(state.storage.sql)),
  );

/** A run of `names` jobs at attempt 1, each queued: the run's id and its jobs' ids. */
function runOf(
  sql: SqlStorage,
  repoId: number,
  names: readonly string[],
): { runId: number; jobs: number[] } {
  const now = Date.now();
  const { workflowId } = CiRunsSql.registerWorkflow(
    sql,
    repoId,
    { path: ".githost/workflows/ci.yml", name: "CI" },
    now,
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
      standing: "writer",
    },
    now,
  );
  const jobs = names.map(
    (key) =>
      CiSql.insertCheck(
        sql,
        repoId,
        {
          kind: "job",
          headOid: HEAD,
          headBranch: "main",
          name: key,
          creator: person,
          status: "in_progress",
          conclusion: null,
          detailsUrl: null,
          externalId: null,
          startedAt: now,
          completedAt: null,
          output: null,
          job: {
            runId: run.runId,
            suiteId: run.suiteId,
            attempt: 1,
            key,
            needs: [],
          },
        },
        now,
      ).checkId,
  );
  return { runId: run.runId, jobs };
}

/** Job `jobId` finished at `at`, its log of `bytes` stored then (null: no log). */
function finished(
  sql: SqlStorage,
  jobId: number,
  at: number,
  bytes: number | null,
): void {
  sql.exec(
    "UPDATE ci_checks SET status = 'completed', conclusion = 'success', completed_at = ?, log_bytes = ?, log_at = ? WHERE check_id = ?",
    at,
    bytes,
    bytes === null ? null : at,
    jobId,
  );
}

/** A call to the Repo DO, anonymous (the repository is public). */
async function post<T>(
  stub: DurableObjectStub<RepoDomain>,
  path: string,
  body: unknown = {},
): Promise<{ status: number; body: T }> {
  const res = await stub.fetch("https://repo" + path, {
    method: "POST",
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

const claim = (stub: DurableObjectStub<RepoDomain>, runId: number) =>
  post<Ci.RunLogs>(stub, "/ci/runs/" + String(runId) + "/logs/claim");

describe("a run's logs ZIP", () => {
  it("is 404 until every job of the attempt finished, and for a run or attempt that isn't", async () => {
    const { stub, repoId } = await fresh();
    const { runId, jobs } = await seed(stub, (sql) =>
      runOf(sql, repoId, ["build", "test"]),
    );
    const [build, test] = jobs;
    if (build === undefined || test === undefined) throw new Error("2 jobs");
    expect((await claim(stub, runId)).status).toBe(404);
    await seed(stub, (sql) => finished(sql, build, Date.now(), 10));
    // One job still running: still 404, and nothing taken.
    expect((await claim(stub, runId)).status).toBe(404);
    expect(
      await seed(stub, (sql) =>
        sql.exec("SELECT count(*) AS n FROM ci_logs_zips").one(),
      ),
    ).toEqual({ n: 0 });
    await seed(stub, (sql) => finished(sql, test, Date.now(), null));
    expect((await claim(stub, 99)).status).toBe(404);
    expect(
      (await post(stub, "/ci/runs/" + String(runId) + "/attempts/2/logs/claim"))
        .status,
    ).toBe(404);
    // Complete: the first claim builds, from the jobs whose logs are stored only.
    const first = await claim(stub, runId);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      state: "build",
      runId,
      attempt: 1,
      key: "ci/r" + String(repoId) + "/logs-zip/" + String(runId) + "/1",
      jobs: [
        {
          key: "ci/r" + String(repoId) + "/logs/" + String(build),
          name: "build",
        },
      ],
    });
  });

  it("takes one build at a time per attempt, settles it by its token, and retakes a dead one", async () => {
    const { stub, repoId } = await fresh();
    const { runId, jobs } = await seed(stub, (sql) => {
      const r = runOf(sql, repoId, ["build", "test"]);
      for (const j of r.jobs) finished(sql, j, Date.now(), 20);
      return r;
    });
    const zipKey =
      "ci/r" + String(repoId) + "/logs-zip/" + String(runId) + "/1";
    const first = await claim(stub, runId);
    if (first.body.state !== "build") throw new Error("the first claim builds");
    // Its grant names exactly the jobs' logs and the ZIP, writing this repository.
    expect(first.body.scope).toEqual({
      read: ["r" + String(repoId)],
      keys: [
        ...jobs.map((j) => "ci/r" + String(repoId) + "/logs/" + String(j)),
        zipKey,
      ],
      forget: [],
    });
    // A second download while it builds: come back shortly, and no second build.
    expect((await claim(stub, runId)).body).toEqual({
      state: "building",
      runId,
      attempt: 1,
      retryAfter: CiLogsOps.BUILDING_RETRY_S,
    });
    const settle = (what: "built" | "release", body: unknown) =>
      post(
        stub,
        "/ci/runs/" + String(runId) + "/attempts/1/logs/" + what,
        body,
      );
    // Another token settles nothing.
    expect(
      (await settle("built", { token: "not-the-token", bytes: 5 })).status,
    ).toBe(200);
    expect((await settle("release", { token: "not-the-token" })).status).toBe(
      204,
    );
    expect((await claim(stub, runId)).body.state).toBe("building");

    // The build died: past the timeout, the next download takes the mark over.
    await seed(stub, (sql) =>
      sql.exec(
        "UPDATE ci_logs_zips SET started_at = ?",
        Date.now() - CiLogsOps.BUILD_TIMEOUT_MS - 1,
      ),
    );
    const retaken = await claim(stub, runId);
    if (retaken.body.state !== "build")
      throw new Error("a dead build is retaken");
    expect(retaken.body.token).not.toBe(first.body.token);
    // The dead build's late word changes nothing; the new one's settles it.
    await settle("built", { token: first.body.token, bytes: 1 });
    expect((await claim(stub, runId)).body.state).toBe("building");
    await settle("built", { token: retaken.body.token, bytes: 345 });
    expect((await claim(stub, runId)).body).toEqual({
      state: "built",
      runId,
      attempt: 1,
      key: zipKey,
      bytes: 345,
    });
    expect((await settle("built", { token: retaken.body.token })).status).toBe(
      422,
    );
  });

  it("is built by RepoService's first download, streamed from R2, and served built after", async () => {
    const { stub, repoId } = await fresh();
    const { runId } = await seed(stub, (sql) => {
      const r = runOf(sql, repoId, ["build"]);
      for (const j of r.jobs) finished(sql, j, Date.now(), 20);
      return r;
    });
    const builds: LogsZipRequest[] = [];
    const zipBytes = new TextEncoder().encode("PK\u0005\u0006 a ZIP");
    let fail = true;
    const logsZip: LogsZip = async (_access, req) => {
      builds.push(req);
      if (fail) throw new HttpError({ status: 502, message: "engine down" });
      await env.packs.put(req.key, zipBytes);
      return { key: req.key, bytes: zipBytes.byteLength, entries: 1 };
    };
    const download = () =>
      handleRepoService(
        new Request(
          "https://repo/ci/" +
            String(repoId) +
            "/runs/" +
            String(runId) +
            "/logs",
        ),
        env,
        { logsZip },
      );
    // The engine fails: the download fails, and the mark is let go, so the next one builds at once.
    expect((await download()).status).toBe(502);
    fail = false;
    const res = await download();
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-length")).toBe(String(zipBytes.byteLength));
    expect(res.headers.get("content-disposition")).toBe(
      "attachment; filename=logs_" + String(runId) + ".zip",
    );
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(zipBytes);
    expect(builds.map((b) => b.key)).toEqual([
      "ci/r" + String(repoId) + "/logs-zip/" + String(runId) + "/1",
      "ci/r" + String(repoId) + "/logs-zip/" + String(runId) + "/1",
    ]);
    // Built: the next download is served without a build.
    const again = await download();
    expect(again.status).toBe(200);
    await again.arrayBuffer();
    expect(builds).toHaveLength(2);
    // An attempt still running is 404 here too, before any build.
    const running = await seed(stub, (sql) => runOf(sql, repoId, ["lint"]));
    const none = await handleRepoService(
      new Request(
        "https://repo/ci/" +
          String(repoId) +
          "/runs/" +
          String(running.runId) +
          "/attempts/1/logs",
      ),
      env,
      { logsZip },
    );
    expect(none.status).toBe(404);
    expect(builds).toHaveLength(2);
  });

  it("isn't a stranger's to download from a private repository", async () => {
    const { stub, repoId } = await fresh("private");
    const { runId } = await seed(stub, (sql) => {
      const r = runOf(sql, repoId, ["build"]);
      for (const j of r.jobs) finished(sql, j, Date.now(), 20);
      return r;
    });
    expect((await claim(stub, runId)).status).toBe(404);
  });
});
