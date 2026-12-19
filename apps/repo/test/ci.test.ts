// The ci aspect's checks and statuses: what counts at a commit (the newest per name and context),
// who may write, and what the merge gate reads (CiSql.checkStates).
import { actOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  SqlStorage,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type * as Ci from "../src/ci/ci.ts";
import * as CiOps from "../src/ci/ci-ops.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { recorded } from "../src/repo/acting.ts";

const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);

async function fresh(
  name: string,
  visibility: "public" | "private" = "public",
): Promise<DurableObjectStub<RepoDomain>> {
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
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return stub;
}

/** A person signed in: 11 owns every repository `fresh` makes (admin, no Tenant call). */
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

const post = async (
  stub: DurableObjectStub<RepoDomain>,
  path: string,
  body: unknown,
  method = "POST",
): Promise<Response> =>
  stub.fetch("https://repo" + path, {
    method,
    headers: await as(11),
    body: JSON.stringify(body),
  });

describe("ci checks and statuses", () => {
  it("reports, updates and lists check runs: the newest per name counts", async () => {
    const stub = await fresh("ci-checks");
    const made = await post(stub, "/ci/checks", {
      name: "build",
      headOid: HEAD,
      status: "in_progress",
    });
    expect(made.status).toBe(201);
    const first = await made.json<Ci.CheckVal>();
    expect(first).toMatchObject({
      name: "build",
      status: "in_progress",
      conclusion: null,
      creator: { accountId: 11, ownerId: null },
    });
    const done = await post(
      stub,
      "/ci/checks/" + String(first.checkId),
      {
        conclusion: "failure",
        output: { title: "2 tests failed", summary: "build and lint passed" },
      },
      "PATCH",
    );
    expect(await done.json()).toMatchObject({
      status: "completed",
      conclusion: "failure",
      output: { title: "2 tests failed" },
      version: "2",
    });
    // A rerun: the newest at the name is what counts.
    await post(stub, "/ci/checks", {
      name: "build",
      headOid: HEAD,
      conclusion: "success",
    });
    await post(stub, "/ci/checks", {
      name: "lint",
      headOid: HEAD,
      status: "queued",
    });
    const page = await (
      await stub.fetch("https://repo/ci/commits/" + HEAD + "/checks")
    ).json<Repo.Page<Ci.CheckVal>>();
    expect(page.items.map((c) => [c.name, c.conclusion])).toEqual([
      ["build", "success"],
      ["lint", null],
    ]);
    // can() hides the repository's writes from a stranger; only its creator updates a check run.
    const stranger = await stub.fetch(
      "https://repo/ci/checks/" + String(first.checkId),
      { method: "PATCH", headers: await as(22), body: "{}" },
    );
    expect(stranger.status).toBe(404);
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      const otherWriter: Issues.Acting = recorded({
        actor: { accountId: 33, ownerId: null },
        role: "write",
        relation: "collaborator",
        act: actOf(33),
      });
      expect(() =>
        CiOps.updateCheck(
          { context, claims: undefined, iss: undefined },
          otherWriter,
          first.checkId,
          { conclusion: "success" },
          Date.now(),
        ),
      ).toThrow(/creator/);
    });
    expect(
      (
        await post(
          stub,
          "/ci/checks/" + String(first.checkId),
          { name: "other" },
          "PATCH",
        )
      ).status,
    ).toBe(422);
    expect(
      (await post(stub, "/ci/checks", { name: "x", headOid: "nope" })).status,
    ).toBe(422);
    expect(
      (
        await post(stub, "/ci/checks", {
          name: "x",
          headOid: HEAD,
          status: "completed",
        })
      ).status,
    ).toBe(422);
  });

  it("reads a check suite and a commit's suites, their state from their checks", async () => {
    const stub = await fresh("ci-suites");
    const built = await (
      await post(stub, "/ci/checks", {
        name: "build",
        headOid: HEAD,
        status: "in_progress",
      })
    ).json<Ci.CheckVal>();
    const suiteOf = async (id: number) =>
      (
        await stub.fetch("https://repo/ci/suites/" + String(id))
      ).json<Ci.SuiteVal>();
    expect(await suiteOf(built.suiteId)).toMatchObject({
      suiteId: built.suiteId,
      headOid: HEAD,
      status: "in_progress",
      conclusion: null,
      checks: 1,
      runId: null,
    });
    // Both done: failure outranks success, as GitHub's precedence has it.
    await post(stub, "/ci/checks", {
      name: "lint",
      headOid: HEAD,
      conclusion: "failure",
    });
    await post(stub, "/ci/checks", {
      name: "build",
      headOid: HEAD,
      conclusion: "success",
    });
    const done = await suiteOf(built.suiteId);
    expect(done).toMatchObject({ status: "completed", conclusion: "failure" });
    const listed = await (
      await stub.fetch("https://repo/ci/commits/" + HEAD + "/suites")
    ).json<Ci.SuiteVal[]>();
    expect(listed.map((x) => x.suiteId)).toEqual([built.suiteId]);
    expect(
      await (
        await stub.fetch("https://repo/ci/commits/" + OTHER_HEAD + "/suites")
      ).json(),
    ).toEqual([]);
    expect((await stub.fetch("https://repo/ci/suites/999")).status).toBe(404);
  });

  it("pages a check suite's check runs, the newest per name or every one", async () => {
    const stub = await fresh("ci-suite-checks");
    const write = async (name: string, conclusion: string) =>
      (
        await post(stub, "/ci/checks", { name, headOid: HEAD, conclusion })
      ).json<Ci.CheckVal>();
    const build = await write("build", "failure");
    const lint = await write("lint", "success");
    const rebuilt = await write("build", "success");
    const checksOf = async (q: string) =>
      (
        await stub.fetch(
          "https://repo/ci/suites/" + String(build.suiteId) + "/checks" + q,
        )
      ).json<Ci.SuiteChecks>();
    const latest = await checksOf("");
    expect(latest.items.map((c) => c.checkId)).toEqual([
      lint.checkId,
      rebuilt.checkId,
    ]);
    expect(latest).toMatchObject({ total: 2, next: null });
    const first = await checksOf("?filter=all&limit=2");
    expect(first.items.map((c) => c.checkId)).toEqual([
      build.checkId,
      lint.checkId,
    ]);
    expect(first).toMatchObject({ total: 3, next: String(lint.checkId) });
    const rest = await checksOf("?filter=all&limit=2&cursor=" + first.next);
    expect(rest.items.map((c) => c.checkId)).toEqual([rebuilt.checkId]);
    expect((await stub.fetch("https://repo/ci/suites/999/checks")).status).toBe(
      404,
    );
    expect(
      (
        await stub.fetch(
          "https://repo/ci/suites/" +
            String(build.suiteId) +
            "/checks?filter=x",
        )
      ).status,
    ).toBe(400);
  });

  it("pages check runs by cursor, by name or failing first", async () => {
    const stub = await fresh("ci-check-pages");
    const report = async (name: string, conclusion: string | null) =>
      post(stub, "/ci/checks", {
        name,
        headOid: HEAD,
        ...(conclusion === null ? { status: "in_progress" } : { conclusion }),
      });
    await report("a-lint", "success");
    await report("b-build", "failure");
    await report("c-docs", null);
    await report("d-test", "failure");
    await report("e-types", "success");
    const walk = async (order: string): Promise<string[]> => {
      const names: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const q = new URLSearchParams({ limit: "2" });
        if (order !== "") q.set("order", order);
        if (cursor !== null) q.set("cursor", cursor);
        const page = await (
          await stub.fetch(
            "https://repo/ci/commits/" + HEAD + "/checks?" + q.toString(),
          )
        ).json<Repo.Page<Ci.CheckVal> & { total: number }>();
        // Every page carries the commit's count, not the page's.
        expect(page.total).toBe(5);
        names.push(...page.items.map((c) => c.name));
        cursor = page.next;
        if (cursor === null) break;
      }
      return names;
    };
    expect(await walk("")).toEqual([
      "a-lint",
      "b-build",
      "c-docs",
      "d-test",
      "e-types",
    ]);
    expect(await walk("state")).toEqual([
      "b-build",
      "d-test",
      "c-docs",
      "a-lint",
      "e-types",
    ]);
    const bad = await stub.fetch(
      "https://repo/ci/commits/" + HEAD + "/checks?order=state&cursor=x",
    );
    expect(bad.status).toBe(400);
    await bad.text();
    // One name: its newest run, or none.
    const named = async (name: string) =>
      (
        await stub.fetch(
          "https://repo/ci/commits/" +
            HEAD +
            "/checks?name=" +
            encodeURIComponent(name),
        )
      ).json<Repo.Page<Ci.CheckVal> & { total: number }>();
    const one = await named("d-test");
    expect(one).toMatchObject({ total: 1, next: null });
    expect(one.items.map((c) => [c.name, c.conclusion])).toEqual([
      ["d-test", "failure"],
    ]);
    expect(await named("nope")).toEqual({ items: [], next: null, total: 0 });
  });

  it("lists every status posted at a commit, newest first, by cursor", async () => {
    const stub = await fresh("ci-status-history");
    const report = async (oid: string, context: string, state: string) =>
      post(stub, "/ci/statuses/" + oid, { context, state });
    await report(HEAD, "b", "pending");
    await report(HEAD, "a", "success");
    await report(OTHER_HEAD, "a", "failure");
    await report(HEAD, "b", "success");
    const read = async (q: string) =>
      (
        await stub.fetch("https://repo/ci/commits/" + HEAD + "/statuses" + q)
      ).json<Repo.Page<Ci.StatusVal>>();
    const seen = (p: Repo.Page<Ci.StatusVal>) =>
      p.items.map((s) => [s.context, s.state]);
    const first = await read("?limit=2");
    expect(seen(first)).toEqual([
      ["b", "success"],
      ["a", "success"],
    ]);
    const rest = await read("?limit=2&cursor=" + String(first.next));
    expect(seen(rest)).toEqual([["b", "pending"]]);
    expect(rest.next).toBeNull();
  });

  it("rolls up each commit's state over its check runs and statuses", async () => {
    const stub = await fresh("ci-commit-states");
    const THIRD = "c".repeat(40);
    const NONE = "d".repeat(40);
    await post(stub, "/ci/checks", {
      name: "build",
      headOid: HEAD,
      conclusion: "success",
    });
    await post(stub, "/ci/statuses/" + HEAD, {
      state: "pending",
      context: "deploy",
    });
    await post(stub, "/ci/checks", {
      name: "build",
      headOid: OTHER_HEAD,
      conclusion: "success",
    });
    await post(stub, "/ci/statuses/" + OTHER_HEAD, {
      state: "success",
      context: "deploy",
    });
    await post(stub, "/ci/checks", {
      name: "build",
      headOid: THIRD,
      conclusion: "failure",
    });
    const res = await stub.fetch(
      "https://repo/ci/states?oids=" +
        [HEAD, OTHER_HEAD, THIRD, NONE, HEAD].join(","),
    );
    expect(res.status).toBe(200);
    expect(await res.json<Ci.CommitState[]>()).toEqual([
      {
        oid: HEAD,
        state: "pending",
        total: 2,
        failing: 0,
        canceled: 0,
        pending: 1,
      },
      {
        oid: OTHER_HEAD,
        state: "success",
        total: 2,
        failing: 0,
        canceled: 0,
        pending: 0,
      },
      {
        oid: THIRD,
        state: "failure",
        total: 1,
        failing: 1,
        canceled: 0,
        pending: 0,
      },
      { oid: NONE, state: null, total: 0, failing: 0, canceled: 0, pending: 0 },
    ]);
    const tooMany = await stub.fetch(
      "https://repo/ci/states?oids=" +
        Array.from({ length: 101 }, (_, i) =>
          i.toString(16).padStart(40, "0"),
        ).join(","),
    );
    expect(tooMany.status).toBe(400);
    await tooMany.text();
    const notAnOid = await stub.fetch("https://repo/ci/states?oids=main");
    expect(notAnOid.status).toBe(422);
    await notAnOid.text();
  });

  it("rolls up a commit's checks: counts over every newest, contexts paged checks then statuses", async () => {
    const stub = await fresh("ci-rollup");
    await post(stub, "/ci/checks", {
      name: "build",
      headOid: HEAD,
      conclusion: "failure",
    });
    // A rerun: only the newest per name is counted.
    await post(stub, "/ci/checks", {
      name: "build",
      headOid: HEAD,
      conclusion: "success",
    });
    await post(stub, "/ci/checks", {
      name: "lint",
      headOid: HEAD,
      status: "in_progress",
    });
    await post(stub, "/ci/checks", {
      name: "test",
      headOid: HEAD,
      conclusion: "success",
    });
    await post(stub, "/ci/statuses/" + HEAD, { state: "error", context: "a" });
    await post(stub, "/ci/statuses/" + HEAD, {
      state: "success",
      context: "b",
    });
    const read = async (q: string): Promise<Ci.Rollup> => {
      const res = await stub.fetch(
        "https://repo/ci/commits/" + HEAD + "/rollup" + q,
      );
      expect(res.status).toBe(200);
      return await res.json<Ci.Rollup>();
    };
    const all = await read("");
    expect(all).toMatchObject({
      oid: HEAD,
      checkRunsTotal: 3,
      statusesTotal: 2,
      next: null,
    });
    expect(all.checkCounts).toEqual([
      { status: "completed", conclusion: "success", count: 2 },
      { status: "in_progress", conclusion: null, count: 1 },
    ]);
    expect(all.statusCounts).toEqual([
      { state: "error", count: 1 },
      { state: "success", count: 1 },
    ]);
    expect(all.checks.map((c) => c.name)).toEqual(["build", "lint", "test"]);
    expect(all.statuses.map((s) => s.context)).toEqual(["a", "b"]);
    // Paged by two: checks by name, then statuses by context, the counts on every page.
    const contexts: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page = await read(
        "?limit=2" +
          (cursor === null ? "" : "&cursor=" + encodeURIComponent(cursor)),
      );
      expect(page.checkRunsTotal).toBe(3);
      contexts.push(
        ...page.checks.map((c) => c.name),
        ...page.statuses.map((s) => s.context),
      );
      cursor = page.next;
      if (cursor === null) break;
    }
    expect(contexts).toEqual(["build", "lint", "test", "a", "b"]);
    const bad = await stub.fetch(
      "https://repo/ci/commits/" + HEAD + "/rollup?cursor=x",
    );
    expect(bad.status).toBe(400);
    await bad.text();
    const none = await stub.fetch(
      "https://repo/ci/commits/" + OTHER_HEAD + "/rollup",
    );
    expect(await none.json()).toMatchObject({
      checkRunsTotal: 0,
      statusesTotal: 0,
      checkCounts: [],
      checks: [],
      statuses: [],
      next: null,
    });
  });

  it("posts statuses and combines them: failure over pending over success", async () => {
    const stub = await fresh("ci-statuses");
    const combined = async (): Promise<Ci.CombinedStatus> =>
      (
        await stub.fetch("https://repo/ci/commits/" + HEAD + "/status")
      ).json<Ci.CombinedStatus>();
    expect((await combined()).state).toBe("pending");
    await post(stub, "/ci/statuses/" + HEAD, {
      state: "success",
      context: "a",
    });
    expect((await combined()).state).toBe("success");
    await post(stub, "/ci/statuses/" + HEAD, {
      state: "pending",
      context: "b",
    });
    expect((await combined()).state).toBe("pending");
    await post(stub, "/ci/statuses/" + HEAD, { state: "error", context: "c" });
    const c = await combined();
    expect(c.state).toBe("failure");
    expect(c.statuses.map((s) => s.context)).toEqual(["c", "b", "a"]);
    // The newest per context counts.
    await post(stub, "/ci/statuses/" + HEAD, {
      state: "success",
      context: "c",
    });
    await post(stub, "/ci/statuses/" + HEAD, {
      state: "success",
      context: "b",
    });
    expect((await combined()).state).toBe("success");
    const listed = await (
      await stub.fetch("https://repo/ci/commits/" + HEAD + "/statuses?limit=2")
    ).json<Repo.Page<Ci.StatusVal>>();
    // The list is every status posted, newest first; only the combined status keeps one a context.
    expect(listed.items.map((s) => s.context)).toEqual(["b", "c"]);
    expect(listed.next).toBe(String(listed.items[1]?.statusId));
    // Anonymous readers of a public repository read; they never write.
    expect(
      (
        await stub.fetch("https://repo/ci/statuses/" + HEAD, {
          method: "POST",
          body: JSON.stringify({ state: "success" }),
        })
      ).status,
    ).toBe(401);
  });

  it("bounds what a report carries: URLs, ids and descriptions, and the body itself", async () => {
    const stub = await fresh("ci-bounds");
    const long = (n: number) => "x".repeat(n);
    expect(
      (
        await post(stub, "/ci/checks", {
          name: "build",
          headOid: HEAD,
          detailsUrl: "https://ci.example/" + long(2048),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await post(stub, "/ci/checks", {
          name: "build",
          headOid: HEAD,
          externalId: long(256),
        })
      ).status,
    ).toBe(422);
    // An output carries its title (at most 1024) and its summary, as main's and GitHub's do.
    for (const output of [
      { title: long(1025), summary: "s" },
      { title: "t" },
      { summary: "s" },
    ])
      expect(
        (
          await post(stub, "/ci/checks", {
            name: "build",
            headOid: HEAD,
            output,
          })
        ).status,
      ).toBe(422);
    expect(
      (
        await post(stub, "/ci/statuses/" + HEAD, {
          state: "success",
          description: long(1025),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await post(stub, "/ci/statuses/" + HEAD, {
          state: "success",
          targetUrl: "https://ci.example/" + long(2048),
        })
      ).status,
    ).toBe(422);
    // An address becomes a link, so only http and https are taken.
    for (const url of ["javascript:alert(1)", "data:text/html,x", "/run/1"]) {
      expect(
        (
          await post(stub, "/ci/statuses/" + HEAD, {
            state: "success",
            targetUrl: url,
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await post(stub, "/ci/checks", {
            name: "build",
            headOid: HEAD,
            detailsUrl: url,
          })
        ).status,
      ).toBe(422);
    }
    // Past a MiB, the body is refused before it's read whole.
    expect(
      (
        await post(stub, "/ci/checks", {
          name: "build",
          headOid: HEAD,
          output: { text: long(1024 * 1024) },
        })
      ).status,
    ).toBe(413);
    // Within the bounds, it's taken.
    expect(
      (
        await post(stub, "/ci/checks", {
          name: "build",
          headOid: HEAD,
          detailsUrl: "https://ci.example/run/1",
          externalId: long(255),
        })
      ).status,
    ).toBe(201);
    // A commit takes MAX_STATUSES_PER_COMMIT statuses, every context together (main's 1000).
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO ci_statuses (oid, context, state, creator_id, created_at) SELECT ?, 'c' || i, 'success', 1, 0 FROM n",
          CiOps.MAX_STATUSES_PER_COMMIT,
          HEAD,
        );
      },
    );
    expect(
      (
        await post(stub, "/ci/statuses/" + HEAD, {
          state: "success",
          context: "one-more",
        })
      ).status,
    ).toBe(422);
  });

  it("answers the merge gate's states: each required context exactly, then the failing others", async () => {
    const stub = await fresh("ci-gate");
    await post(stub, "/ci/checks", {
      name: "build",
      headOid: HEAD,
      conclusion: "success",
    });
    await post(stub, "/ci/statuses/" + HEAD, {
      state: "failure",
      context: "build",
    });
    await post(stub, "/ci/checks", {
      name: "docs",
      headOid: HEAD,
      conclusion: "skipped",
    });
    await post(stub, "/ci/checks", {
      name: "flaky",
      headOid: HEAD,
      conclusion: "timed_out",
    });
    await post(stub, "/ci/checks", {
      name: "elsewhere",
      headOid: OTHER_HEAD,
      conclusion: "failure",
    });
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        expect(
          CiSql.checkStates(sql, HEAD, ["build", "docs", "deploy"], []),
        ).toEqual([
          // The check passed, its status failed: the passing one counts, as on main.
          { context: "build", state: "success" },
          { context: "docs", state: "success" },
          // Nothing reported: pending, never passing.
          { context: "deploy", state: "pending" },
          { context: "flaky", state: "failure" },
        ]);
        // Where the rule wants githost's runner, a check posted through the API is only a
        // report: it doesn't pass. Nothing at all is still pending.
        expect(
          CiSql.checkStates(sql, HEAD, ["docs", "deploy"], ["docs", "deploy"]),
        ).toEqual([
          // With who reported it, as they posted it: the blocker's hint names them.
          { context: "docs", state: "reported", reportedBy: "u11" },
          { context: "deploy", state: "pending" },
          { context: "flaky", state: "failure" },
        ]);
        // build's check passed, so its failing status doesn't list it among the failing.
        expect(CiSql.checkStates(sql, HEAD, [], [])).toEqual([
          { context: "flaky", state: "failure" },
        ]);
      },
    );
    // A comment's commit has the checks of the code under it. A job run there by hand counts as the
    // newest, and still does once someone posts a check by its name.
    const said = "5".repeat(40);
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec(
          "INSERT INTO commit_pushes (oid, seq, act, at, stands_for, stands_since) VALUES (?, 1, 0, 0, ?, 1)",
          said,
          HEAD,
        );
        expect(CiSql.checkStates(sql, said, ["docs"], [])).toEqual(
          CiSql.checkStates(sql, HEAD, ["docs"], []),
        );
        const job = (runId: number, oid: string, conclusion: string) => {
          sql.exec(
            "INSERT INTO ci_runs (run_id, workflow_id, run_number, event, head_oid, actor_id, triggering_actor_id, act, " +
              "status, conclusion, suite_id, created_at, updated_at, started_at) " +
              "VALUES (?1, 1, ?1, 'workflow_dispatch', ?2, 1, 1, 0, 'completed', ?3, 1, 0, 0, 0)",
            runId,
            oid,
            conclusion,
          );
          sql.exec(
            "INSERT INTO ci_checks (kind, run_id, attempt, suite_id, head_oid, name, status, conclusion, creator_id, created_at, updated_at) " +
              "VALUES ('job', ?, 1, 1, ?, 'e2e', 'completed', ?, 1, 0, 0)",
            runId,
            oid,
            conclusion,
          );
        };
        job(900, HEAD, "success");
        job(901, said, "failure");
      },
    );
    await post(stub, "/ci/checks", {
      name: "e2e",
      headOid: said,
      conclusion: "success",
    });
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        expect(
          CiSql.checkStates(state.storage.sql, said, ["e2e"], ["e2e"])[0],
        ).toEqual({ context: "e2e", state: "failure" });
      },
    );
  });
});

describe("ci check-run annotations", () => {
  /** An annotation as a write carries it, on `path`'s line `line`. */
  const note = (path: string, line: number, extra: object = {}) => ({
    path,
    startLine: line,
    endLine: line,
    level: "warning",
    message: "unused variable",
    ...extra,
  });
  const output = (annotations: unknown) => ({
    title: "lint",
    summary: "found some",
    annotations,
  });

  it("refuses more than 50 a write, and any annotation that isn't GitHub's", async () => {
    const stub = await fresh("ci-annotations-bounds");
    const fifty = Array.from({ length: 51 }, (_, i) => note("src/a.ts", i + 1));
    const many = await post(stub, "/ci/checks", {
      name: "lint",
      headOid: HEAD,
      output: output(fifty),
    });
    expect(many.status).toBe(422);
    for (const bad of [
      note("", 1),
      note("x".repeat(1025), 1),
      note("src/a.ts", 0),
      note("src/a.ts", 3, { endLine: 2 }),
      note("src/a.ts", 1, { level: "error" }),
      note("src/a.ts", 1, { message: "" }),
      note("src/a.ts", 1, { message: "m".repeat(65_536) }),
      note("src/a.ts", 1, { title: "t".repeat(256) }),
      note("src/a.ts", 1, { rawDetails: "r".repeat(65_536) }),
      note("src/a.ts", 1, { startColumn: 1.5 }),
      "not an object",
    ])
      expect(
        (
          await post(stub, "/ci/checks", {
            name: "lint",
            headOid: HEAD,
            output: output([note("src/ok.ts", 1), bad]),
          })
        ).status,
        JSON.stringify(bad).slice(0, 80),
      ).toBe(422);
    expect(
      (
        await post(stub, "/ci/checks", {
          name: "lint",
          headOid: HEAD,
          output: output("not a list"),
        })
      ).status,
    ).toBe(422);
    // Nothing of a refused write is stored: no check run was made.
    const page = await (
      await stub.fetch("https://repo/ci/commits/" + HEAD + "/checks")
    ).json<Repo.Page<Ci.CheckVal>>();
    expect(page.items).toEqual([]);
  });

  it("stores a write's annotations and appends an update's, both read back", async () => {
    const stub = await fresh("ci-annotations-append");
    const made = await post(stub, "/ci/checks", {
      name: "lint",
      headOid: HEAD,
      status: "in_progress",
      output: output([
        note("./src/b.ts", 7, { startColumn: 9, endColumn: 3, title: "t" }),
        note("/src/a.ts", 2, { endLine: 4, startColumn: 1, endColumn: 2 }),
      ]),
    });
    expect(made.status).toBe(201);
    const check = await made.json<Ci.CheckVal>();
    expect(check.output).toMatchObject({
      annotations: 2,
      annotationsDropped: 0,
    });
    const updated = await post(
      stub,
      "/ci/checks/" + String(check.checkId),
      {
        conclusion: "failure",
        output: output([note("src/a.ts", 1, { level: "failure" })]),
      },
      "PATCH",
    );
    expect(updated.status).toBe(200);
    expect((await updated.json<Ci.CheckVal>()).output).toMatchObject({
      annotations: 3,
      annotationsDropped: 0,
    });
    // Another check run's, at another commit, isn't this commit's.
    await post(stub, "/ci/checks", {
      name: "lint",
      headOid: OTHER_HEAD,
      output: output([note("src/a.ts", 1)]),
    });
    // The check run's, as made, paged by cursor.
    const first = await (
      await stub.fetch(
        "https://repo/ci/checks/" +
          String(check.checkId) +
          "/annotations?limit=2",
      )
    ).json<Ci.CheckAnnotations>();
    expect(first).toMatchObject({ headOid: HEAD, total: 3, dropped: 0 });
    expect(
      first.items.map((a) => [a.path, a.startLine, a.startColumn, a.endColumn]),
    ).toEqual([
      // The leading ./ and / gone; columns swapped on one line, dropped across lines.
      ["src/b.ts", 7, 3, 9],
      ["src/a.ts", 2, null, null],
    ]);
    expect(first.items[0]).toMatchObject({
      checkId: check.checkId,
      level: "warning",
      title: "t",
      message: "unused variable",
      rawDetails: null,
    });
    expect(first.next).not.toBeNull();
    const second = await (
      await stub.fetch(
        "https://repo/ci/checks/" +
          String(check.checkId) +
          "/annotations?limit=2&cursor=" +
          String(first.next),
      )
    ).json<Ci.CheckAnnotations>();
    expect(second.items.map((a) => [a.path, a.level])).toEqual([
      ["src/a.ts", "failure"],
    ]);
    expect(second.next).toBeNull();
    // The commit's, by path and line, with the check run each is from; one file's with `path`.
    const all = await (
      await stub.fetch("https://repo/ci/commits/" + HEAD + "/annotations")
    ).json<Ci.CommitAnnotations>();
    expect(all).toMatchObject({ oid: HEAD, total: 3, dropped: 0 });
    expect(all.items.map((a) => [a.path, a.startLine])).toEqual([
      ["src/a.ts", 1],
      ["src/a.ts", 2],
      ["src/b.ts", 7],
    ]);
    expect(all.items[0]).toMatchObject({
      checkId: check.checkId,
      checkName: "lint",
      kind: "check",
      runId: null,
      conclusion: "failure",
    });
    const one = await (
      await stub.fetch(
        "https://repo/ci/commits/" + HEAD + "/annotations?path=./src/b.ts",
      )
    ).json<Ci.CommitAnnotations>();
    expect(one.items.map((a) => [a.path, a.startLine])).toEqual([
      ["src/b.ts", 7],
    ]);
    // A rerun at the name is what counts: the older run's annotations aren't the commit's.
    await post(stub, "/ci/checks", {
      name: "lint",
      headOid: HEAD,
      conclusion: "success",
    });
    const rerun = await (
      await stub.fetch("https://repo/ci/commits/" + HEAD + "/annotations")
    ).json<Ci.CommitAnnotations>();
    expect(rerun).toEqual({ oid: HEAD, items: [], total: 0, dropped: 0 });
    expect(
      (await stub.fetch("https://repo/ci/checks/999/annotations")).status,
    ).toBe(404);
  });

  it("stores MAX_PER_CHECK a check run and counts the rest as dropped", async () => {
    const stub = await fresh("ci-annotations-cap");
    const check = await (
      await post(stub, "/ci/checks", { name: "lint", headOid: HEAD })
    ).json<Ci.CheckVal>();
    // Near the cap, with SQL: three short of it.
    const near = CiSql.MAX_PER_CHECK - 3;
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
            "INSERT INTO ci_annotations (check_id, path, start_line, end_line, level, message) " +
            "SELECT ?, 'src/z.ts', i, i, 'notice', 'm' FROM n",
          near,
          check.checkId,
        );
        sql.exec(
          "UPDATE ci_checks SET annotations = ? WHERE check_id = ?",
          near,
          check.checkId,
        );
      },
    );
    const five = Array.from({ length: 5 }, (_, i) => note("src/a.ts", i + 1));
    const r = await post(
      stub,
      "/ci/checks/" + String(check.checkId),
      { output: output(five) },
      "PATCH",
    );
    expect(r.status).toBe(200);
    expect((await r.json<Ci.CheckVal>()).output).toMatchObject({
      annotations: CiSql.MAX_PER_CHECK,
      annotationsDropped: 2,
    });
    // Past the cap, every one is counted and none stored.
    const again = await post(
      stub,
      "/ci/checks/" + String(check.checkId),
      { output: output([note("src/a.ts", 9)]) },
      "PATCH",
    );
    expect((await again.json<Ci.CheckVal>()).output).toMatchObject({
      annotations: CiSql.MAX_PER_CHECK,
      annotationsDropped: 3,
    });
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const { n } = state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM ci_annotations WHERE check_id = ?",
            check.checkId,
          )
          .one();
        expect(n).toBe(CiSql.MAX_PER_CHECK);
      },
    );
    // The commit's read is capped at MAX_FOR_SHA, its counts over everything stored and dropped.
    const all = await (
      await stub.fetch("https://repo/ci/commits/" + HEAD + "/annotations")
    ).json<Ci.CommitAnnotations>();
    expect(all.items).toHaveLength(CiSql.MAX_FOR_SHA);
    expect(all).toMatchObject({ total: CiSql.MAX_PER_CHECK, dropped: 3 });
  });

  it("expire with the log, and go a page at a time with the count kept", async () => {
    const stub = await fresh("ci-annotations-expired");
    const check = async (name: string, headOid: string) =>
      (
        await post(stub, "/ci/checks", {
          name,
          headOid,
          status: "completed",
          conclusion: "failure",
          output: output([note("src/a.ts", 1), note("src/a.ts", 2)]),
        })
      ).json<Ci.CheckVal>();
    const old = await check("lint", HEAD);
    const recent = await check("types", HEAD);
    expect(old.annotationsExpiredAt).toBeNull();
    const day = 86_400_000;
    const sql = <T>(fn: (sql: SqlStorage) => T): Promise<T> =>
      runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
        fn(state.storage.sql),
      );
    const left = () =>
      sql((db) =>
        db
          .exec<{ id: number }>("SELECT check_id AS id FROM ci_annotations")
          .toArray()
          .map((r) => r.id),
      );
    const path = "https://repo/ci/checks/" + String(old.checkId);
    const now = Date.now();
    await sql((db) => {
      db.exec(
        "UPDATE ci_checks SET annotations_at = ? WHERE check_id = ?",
        now - 10 * day,
        old.checkId,
      );
      // When the caller says it completed doesn't count, long ago or far ahead.
      db.exec(
        "UPDATE ci_checks SET completed_at = ? WHERE check_id = ?",
        now - 1000 * day,
        recent.checkId,
      );
      db.exec(
        "UPDATE ci_checks SET completed_at = ? WHERE check_id = ?",
        now + 36_500 * day,
        old.checkId,
      );
      expect(CiSql.pruneAnnotations(db, now, 10)).toBe(0);
      CiSql.setRetentionDays(db, 7);
    });
    // Expired by the setting as it is now, before anything has deleted them.
    expect((await stub.fetch(path + "/annotations")).status).toBe(410);
    expect(
      await (
        await stub.fetch("https://repo/ci/commits/" + HEAD + "/annotations")
      ).json(),
    ).toMatchObject({ total: 2, items: [{ checkId: recent.checkId }, {}] });
    await sql((db) => {
      expect(CiSql.pruneAnnotations(db, now, 1)).toBe(1);
      expect(CiSql.pruneAnnotations(db, now, 10)).toBe(1);
      expect(CiSql.pruneAnnotations(db, now, 10)).toBe(0);
      // What went isn't promised again by a longer setting.
      CiSql.setRetentionDays(db, 90);
    });
    expect(await left()).toEqual([recent.checkId, recent.checkId]);
    expect(await (await stub.fetch(path)).json()).toMatchObject({
      output: { annotations: 2 },
      annotationsExpiredAt: now,
    });
    expect((await stub.fetch(path + "/annotations")).status).toBe(410);
    // Annotations added after that are read again, and counted alone.
    await sql((db) =>
      CiSql.appendAnnotations(
        db,
        old.checkId,
        [
          {
            path: "src/a.ts",
            startLine: 3,
            endLine: 3,
            level: "notice",
            message: "again",
          },
        ],
        now,
      ),
    );
    expect(await (await stub.fetch(path)).json()).toMatchObject({
      output: { annotations: 1 },
      annotationsExpiredAt: null,
    });
    const again = await (await stub.fetch(path + "/annotations")).json();
    expect(again).toMatchObject({ items: [{ message: "again" }] });
    expect(again).toHaveProperty("items.length", 1);
  });

  it("read alone when added partway through their expiry", async () => {
    const stub = await fresh("ci-annotations-partway");
    const made = await (
      await post(stub, "/ci/checks", {
        name: "lint",
        headOid: HEAD,
        output: output([note("src/a.ts", 1), note("src/a.ts", 2)]),
      })
    ).json<Ci.CheckVal>();
    const path = "https://repo/ci/checks/" + String(made.checkId);
    const now = Date.now();
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const db = state.storage.sql;
        db.exec(
          "UPDATE ci_checks SET annotations_at = ? WHERE check_id = ?",
          now - 100 * 86_400_000,
          made.checkId,
        );
        // A page of one: the check run's first is gone, its second still stored.
        expect(CiSql.pruneAnnotations(db, now, 1)).toBe(1);
        CiSql.appendAnnotations(
          db,
          made.checkId,
          [
            {
              path: "src/a.ts",
              startLine: 3,
              endLine: 3,
              level: "notice",
              message: "again",
            },
          ],
          now,
        );
      },
    );
    expect(await (await stub.fetch(path)).json()).toMatchObject({
      output: { annotations: 1 },
      annotationsExpiredAt: null,
    });
    const read = await (await stub.fetch(path + "/annotations")).json();
    expect(read).toMatchObject({ items: [{ message: "again" }] });
    expect(read).toHaveProperty("items.length", 1);
  });

  it("isn't read by a caller without checks:read", async () => {
    const stub = await fresh("ci-annotations-private", "private");
    const check = await (
      await post(stub, "/ci/checks", {
        name: "lint",
        headOid: HEAD,
        output: output([note("src/a.ts", 1)]),
      })
    ).json<Ci.CheckVal>();
    expect(check.output.annotations).toBe(1);
    for (const path of [
      "/ci/checks/" + String(check.checkId) + "/annotations",
      "/ci/commits/" + HEAD + "/annotations",
    ]) {
      expect((await stub.fetch("https://repo" + path)).status).toBe(404);
      expect(
        (await stub.fetch("https://repo" + path, { headers: await as(11) }))
          .status,
      ).toBe(200);
    }
  });
});
