// A running CI job's token (GITHUB_TOKEN) at its repository: what it writes within its workflow's
// `permissions`, as github-actions[bot] (JOB_ID, no account); what it can't, whatever they say; that
// it starts no run and has no inbox; that it ends with its job; and its requests' charge.
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actBy, actOf, byOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { JOB_ID } from "@githost/directory/read";
import type { JobPerms } from "@githost/lib/claims";
import type { State as RateState } from "@githost/lib/ratelimit";
import { describe, expect, it } from "vitest";
import { JOB_LIMITS } from "../src/ci/ci-job-rate-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as PushHooksOps from "../src/pushhooks/pushhooks-ops.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const HEAD = "a".repeat(40);
const AT = 1_765_000_000_000;
const OWNER = 11;

interface World {
  readonly stub: DurableObjectStub<RepoDomain>;
  readonly repoId: number;
  readonly run: number;
  readonly job: number;
}

const inSql = <T>(w: World, fn: (sql: SqlStorage) => T): Promise<T> =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.transactionSync(() => fn(state.storage.sql)),
  );

let made = 0;

/**
 * A private repository with one run and its one running job. `rerunBy`: someone other than the
 * owner, whose push the run is for, ran it again.
 */
async function world(rerunBy?: number): Promise<World> {
  const repoId = 7_000 + made++;
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const created = await stub.fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + construct },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "job-" + String(repoId),
      visibility: "private",
    }),
  });
  expect(created.status).toBe(201);
  const person = { accountId: OWNER, ownerId: null };
  const ids = await runInDurableObject(
    stub,
    (_i: RepoDomain, state: DurableObjectState) =>
      state.storage.transactionSync(() => {
        const { sql } = state.storage;
        const ci = CiRunsSql.registerWorkflow(
          sql,
          repoId,
          { path: ".githost/workflows/ci.yml", name: "CI" },
          AT,
        );
        const run = CiRunsSql.insertRun(
          sql,
          repoId,
          {
            workflowId: ci.workflowId,
            title: null,
            event: "push",
            headOid: HEAD,
            headBranch: "main",
            actor: person,
            triggeringActor:
              rerunBy === undefined
                ? person
                : { accountId: rerunBy, ownerId: null },
            act:
              rerunBy === undefined
                ? ActsSql.put(sql, actBy(person))
                : ActsSql.put(
                    sql,
                    actOf(rerunBy, null, {
                      cause: ActsSql.put(sql, actBy(person)),
                    }),
                  ),
            status: "in_progress",
            noSecrets: null,
            pulls: [],
          },
          AT,
        );
        const job = CiSql.insertCheck(
          sql,
          repoId,
          {
            kind: "job",
            headOid: HEAD,
            headBranch: "main",
            name: "build",
            creator: person,
            status: "in_progress",
            conclusion: null,
            detailsUrl: null,
            externalId: null,
            startedAt: AT,
            completedAt: null,
            output: null,
            job: {
              runId: run.runId,
              suiteId: run.suiteId,
              attempt: 1,
              key: "build",
              needs: [],
            },
          },
          AT,
        );
        sql.exec(
          "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
          HEAD,
        );
        return { run: run.runId, job: job.checkId };
      }),
  );
  return { stub, repoId, ...ids };
}

const token = (
  w: World,
  perms: JobPerms,
  over: { repoId?: number; attempt?: number } = {},
): Promise<string> =>
  testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    aud: ["api", "repo"],
    sub: {
      kind: "job",
      repoId: over.repoId ?? w.repoId,
      run: w.run,
      job: w.job,
      attempt: over.attempt ?? 1,
      perms,
    },
  });

async function ask<T = Record<string, unknown>>(
  w: World,
  seal: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly body: T }> {
  const r = await w.stub.fetch("https://repo" + path, {
    method,
    headers: { authorization: "Bearer " + seal },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return {
    status: r.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

const endJob = (w: World) =>
  inSql(
    w,
    (sql) =>
      sql.exec(
        "UPDATE ci_checks SET status = 'completed', conclusion = 'success' WHERE check_id = ?",
        w.job,
      ).rowsWritten,
  );

const WRITES: JobPerms = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  checks: "write",
  actions: "write",
};

const charge = (w: World, seal: string, over: object = {}, late = false) =>
  ask<RateState>(w, seal, "POST", "/ci/job/rate", {
    meter: {
      resource: "core",
      cost: 1,
      write: false,
      conditional: false,
      ...over,
    },
    late,
  });

describe("what a job's token writes", () => {
  it("opens, comments on and labels an issue as github-actions[bot], telling its inbox nothing", async () => {
    const w = await world();
    const seal = await token(w, { issues: "write" });
    const issue = await ask(w, seal, "POST", "/issues", { title: "Flaky" });
    expect(issue.status, JSON.stringify(issue.body)).toBe(201);
    expect(issue.body).toMatchObject({
      author: { accountId: JOB_ID, ownerId: null },
    });
    const comment = await ask<{ commentId: number }>(
      w,
      seal,
      "POST",
      "/issues/1/comments",
      { body: "Failed on main" },
    );
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    expect(comment.body).toMatchObject({ author: { accountId: JOB_ID } });
    const edited = await ask(
      w,
      seal,
      "PATCH",
      "/issues/comments/" + String(comment.body.commentId),
      { body: "Fixed" },
    );
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const inboxes = await runInDurableObject(w.stub, (d: RepoDomain) => {
      const context = d.initContext();
      return context === undefined
        ? []
        : [...new Set(ReplicationOps.pending(context).map((r) => r.dest))];
    });
    expect(
      inboxes.filter((d) => d.includes("inbox") && d.includes("-")),
    ).toEqual([]);
  });

  it("makes a release, a check run and a status", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    const check = await ask(w, seal, "POST", "/ci/checks", {
      name: "lint",
      headOid: HEAD,
      status: "completed",
      conclusion: "success",
    });
    expect(check.status, JSON.stringify(check.body)).toBe(201);
    expect(check.body).toMatchObject({ creator: { accountId: JOB_ID } });
    const status = await ask(w, seal, "POST", "/ci/statuses/" + HEAD, {
      state: "success",
      context: "deploy",
    });
    expect(status.status, JSON.stringify(status.body)).toBe(201);
    const release = await ask(w, seal, "POST", "/releases", {
      tag: "v1",
      draft: true,
    });
    expect(release.status, JSON.stringify(release.body)).toBe(201);
    expect(release.body).toMatchObject({ author: { accountId: JOB_ID } });
  });

  it("sets off no register.ts hook, not even one for anyone's act", async () => {
    const w = await world();
    const heard = (): Promise<string[]> =>
      inSql(w, (sql) =>
        sql
          .exec<{ event: string }>(
            "SELECT payload ->> '$.event' AS event FROM actor_queue WHERE type = 'pushhooks/event'",
          )
          .toArray()
          .map((r) => r.event),
      );
    await inSql(w, (sql) => {
      PushHooksSql.writeRegistration(
        sql,
        {
          ref: "refs/heads/main",
          registration: {
            tree: "d".repeat(40),
            bundle: "e".repeat(40),
            hooks: (
              ["issues", "issue_comment", "check_run", "status"] as const
            ).map((event) => ({
              module: "register.ts",
              name: "hear_" + event,
              event,
              ref: null,
              paths: null,
              content: false,
              partial: false,
              work: false,
              catches: false,
              from: "anyone" as const,
            })),
            builtins: { "keep-comments": null },
          },
          code: "export default 1;",
        },
        {
          act: actOf(OWNER, null, { login: "octo" }),
          ref: "refs/heads/main",
          old: "0".repeat(40),
          new: "a".repeat(40),
          pull: null,
        },
        AT,
      );
    });
    const seal = await token(w, WRITES);
    for (const [path, body] of [
      ["/issues", { title: "Flaky" }],
      ["/issues/1/comments", { body: "Failed on main" }],
      [
        "/ci/checks",
        {
          name: "lint",
          headOid: HEAD,
          status: "completed",
          conclusion: "success",
        },
      ],
      ["/ci/statuses/" + HEAD, { state: "success", context: "deploy" }],
    ] as const)
      expect([path, (await ask(w, seal, "POST", path, body)).status]).toEqual([
        path,
        201,
      ]);
    expect(await heard()).toEqual([]);
    // The same hooks hear a person: one of the job's own events, as if they had done it.
    await inSql(w, (sql) => {
      PushHooksOps.recorded(
        sql,
        1,
        {
          type: "issues.opened",
          actor: { accountId: OWNER, ownerId: null },
          subject: { kind: "issue", id: "1" },
          payload: { title: "Flaky" },
        },
        byOf(sql, "stranger"),
        AT,
      );
    });
    expect(await heard()).toEqual(["issues"]);
  });

  it("writes nothing its permissions leave out, and starts no run", async () => {
    const w = await world();
    const reads = await token(w, { contents: "read", issues: "read" });
    expect((await ask(w, reads, "GET", "/issues")).status).toBe(200);
    expect(
      (await ask(w, reads, "POST", "/issues", { title: "x" })).status,
    ).toBe(403);
    expect(
      (await ask(w, reads, "POST", "/releases", { tag: "v1" })).status,
    ).toBe(403);
    const writes = await token(w, WRITES);
    await ask(w, writes, "POST", "/issues", { title: "Opened by a job" });
    expect(
      await inSql(
        w,
        (sql) =>
          sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_dispatches")
            .one().n,
      ),
    ).toBe(0);
  });

  it("never writes variables, secrets or settings, with actions: write or not", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    for (const [method, path, body] of [
      ["PUT", "/ci/retention", { days: 3 }],
      ["PUT", "/ci/caches/policy", {}],
      ["POST", "/ci/variables", { name: "A", value: "b" }],
      ["PUT", "/ci/secrets/A", {}],
      ["DELETE", "/ci/secrets/A", undefined],
    ] as const)
      expect([path, (await ask(w, seal, method, path, body)).status]).toEqual([
        path,
        403,
      ]);
  });

  it("opens a pull request that keeps the people its run acts for", async () => {
    const RERUN_BY = 12;
    const w = await world(RERUN_BY);
    const seal = await token(w, WRITES);
    const pull = await ask(w, seal, "POST", "/pulls", {
      title: "Bump",
      head: { ref: "bump", oid: "b".repeat(40), repoId: w.repoId },
      base: { ref: "main", oid: HEAD, repoId: w.repoId },
    });
    expect(pull.status, JSON.stringify(pull.body)).toBe(201);
    const kept = await inSql(w, (sql) =>
      ["pulls", "pull_revisions"].map((table) =>
        sql
          .exec<{ act: number }>(`SELECT act FROM ${table}`)
          .toArray()
          .map((row) => {
            const act = ActsSql.select(sql, row.act);
            return {
              by: act.accountId,
              people: ActsSql.peopleOf(sql, act).toSorted((a, b) => a - b),
            };
          }),
      ),
    );
    const of = { by: JOB_ID, people: [OWNER, RERUN_BY] };
    expect(kept).toEqual([[of], [of]]);
  });

  it("does nothing that takes an account: no reaction, no approval of a run", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    await ask(w, seal, "POST", "/issues", { title: "One" });
    for (const [method, path, body] of [
      ["POST", "/issues/1/reactions", { content: "+1" }],
      ["POST", "/ci/runs/" + String(w.run) + "/approve", undefined],
    ] as const) {
      const r = await ask(w, seal, method, path, body);
      expect([path, r.status, JSON.stringify(r.body)]).toEqual([
        path,
        403,
        expect.any(String),
      ]);
    }
  });
});

describe("when a job's token stops", () => {
  it("is nothing at another repository, for a replaced attempt, or once its job ends", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    expect((await charge(w, seal)).status).toBe(200);
    const other = await token(w, WRITES, { repoId: w.repoId + 500 });
    expect((await ask(w, other, "GET", "/issues")).status).toBe(404);
    expect((await charge(w, other)).status).toBe(401);
    expect(
      (await charge(w, await token(w, WRITES, { attempt: 2 }))).status,
    ).toBe(401);
    await endJob(w);
    expect((await charge(w, seal)).status).toBe(401);
    expect((await ask(w, seal, "POST", "/issues", { title: "x" })).status).toBe(
      404,
    );
  });
});

describe("a job's requests", () => {
  it("are charged 1,000 an hour, graphql apart, refused past it without counting", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    const first = await charge(w, seal);
    expect(first.body).toMatchObject({
      refused: null,
      core: { limit: 1000, used: 1, remaining: 999 },
      graphql: { limit: 1000, used: 0 },
    });
    expect(
      (await charge(w, seal, { resource: "graphql", cost: 1000 })).body,
    ).toMatchObject({ refused: null, graphql: { remaining: 0 } });
    expect((await charge(w, seal, { resource: "graphql" })).body).toMatchObject(
      {
        refused: "primary",
        graphql: { used: 1000 },
      },
    );
    // The free ask still answers; a conditional read doesn't; a late charge is never refused.
    expect((await charge(w, seal, { cost: 999 })).body.refused).toBe(null);
    expect((await charge(w, seal, { cost: 0 })).body.refused).toBe(null);
    expect(
      (await charge(w, seal, { cost: 0, conditional: true })).body.refused,
    ).toBe("primary");
    expect(
      (await charge(w, seal, { conditional: true }, true)).body,
    ).toMatchObject({ refused: null, core: { used: 1001, remaining: 0 } });
  });

  it("are held to a minute's writes, and begin afresh when the hour ends", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    for (let i = 0; i < JOB_LIMITS.writesPerMinute; i++)
      expect((await charge(w, seal, { write: true })).body.refused).toBe(null);
    const over = await charge(w, seal, { write: true });
    expect(over.body.refused).toBe("secondary");
    expect(over.body.retryAfter).toBeGreaterThan(0);
    expect((await charge(w, seal)).body.refused).toBe(null);
    await inSql(
      w,
      (sql) =>
        sql.exec("UPDATE ci_job_rates SET reset = 1, minute_reset = 1")
          .rowsWritten,
    );
    expect((await charge(w, seal, { write: true })).body).toMatchObject({
      refused: null,
      core: { used: 1 },
    });
  });

  it("refuses a meter it can't read", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    for (const over of [{ resource: "web" }, { cost: -1 }, { write: "yes" }])
      expect((await charge(w, seal, over)).status).toBe(400);
  });
});
