// CI dispatch: a recorded push becomes one pending dispatch, and ci/dispatch admits it at the payer's
// Tenant and hands it to the Runner, a few a step, backing off while no runner takes it.
import type * as Repo from "../src/repo/repo.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actBy, actOf, byOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type * as Dispatch from "../src/ci/ci-dispatch.ts";
import * as CiDispatchOps from "../src/ci/ci-dispatch-ops.ts";
import * as CiDispatchSql from "../src/ci/ci-dispatch-sql.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Tenant from "../src/repo/tenant-port.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const ZERO = "0".repeat(40);
const OWNER = 11;
const person: Repo.Actor = { accountId: OWNER, ownerId: null };

interface World {
  readonly stub: DurableObjectStub<RepoDomain>;
  readonly sent: Dispatch.Wire[];
  readonly admits: number[];
  readonly engineCalls: [string, unknown][];
  readonly repoId: number;
  /** What the Runner answers next: taken unless set. */
  runner: Dispatch.Sent;
  admit: Tenant.Admitted;
}

let next = 1;

async function world(): Promise<World> {
  const repoId = 900 + next++;
  const name = "ci-" + String(repoId);
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const w: World = {
    stub,
    sent: [],
    admits: [],
    engineCalls: [],
    repoId,
    runner: { kind: "taken" },
    admit: { ok: true },
  };
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = {
      tenant: {
        role: () => Promise.reject(new Error("no role reads here")),
        reserve: () => Promise.reject(new Error("no reserves here")),
        admitCi: (_t, body) => {
          w.admits.push(body.repoId);
          return Promise.resolve(w.admit);
        },
        settle: () => Promise.resolve(),
        deliver: (_t, b) =>
          Promise.resolve({ acked: b.events.at(-1)?.seq ?? 0, refused: [] }),
        unlist: () => Promise.resolve(),
        teamIds: () => Promise.resolve([]),
        expandTeams: () => Promise.resolve([]),
      },
      directory: {
        logins: (ids: readonly number[]) =>
          Promise.resolve(
            new Map(
              ids.map((id): [number, string] => [
                id,
                id === OWNER ? "acme" : "u" + String(id),
              ]),
            ),
          ),
      } as unknown as Repo.Ports["directory"],
      inbox: {} as Repo.Ports["inbox"],
      engine: {
        ...noEngine,
        code: <T>(_g: unknown, action: string, params: unknown) => {
          w.engineCalls.push([action, params]);
          return Promise.resolve({
            ok: true as const,
            value: {
              files: [
                { path: ".github/workflows/ci.yml", content: "on: push" },
              ],
              truncated: false,
            } as T,
          });
        },
      },
      runner: {
        dispatch: (d) => {
          w.sent.push(d);
          return Promise.resolve(w.runner);
        },
      },
    };
  });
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
      ownerId: OWNER,
      tenantId: OWNER,
      name,
      visibility: "private",
    }),
  });
  expect(made.status).toBe(201);
  return w;
}

/** Record a ref move as a push does, in one transaction. */
async function pushed(
  w: World,
  ref: string,
  old: string,
  now: string,
  actor: Repo.Actor | null = person,
): Promise<void> {
  await runInDurableObject(
    w.stub,
    (instance: RepoDomain, state: DurableObjectState) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      state.storage.transactionSync(() =>
        RecordEvent.event(
          context,
          {
            type: "refs.pushed",
            actor,
            subject: { kind: "ref", id: ref },
            payload: { ref, old, new: now, forced: false, session: null },
          },
          Date.now(),
        ),
      );
    },
  );
}

/** Every dispatch row, oldest first. */
const rows = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{
        state: string;
        tries: number;
        error: string | null;
        eventId: string | null;
      }>(
        "SELECT state, tries, error, event_id AS eventId FROM ci_dispatches ORDER BY created_at, rowid",
      )
      .toArray(),
  );

/** One ci/dispatch step at `now`. */
const step = (w: World, now = Date.now()) =>
  runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    // As the alarm would: the ci/dispatch due by now is claimed and runs.
    context.sql.exec(
      "DELETE FROM actor_queue WHERE type = 'ci/dispatch' AND scheduled <= ?",
      now,
    );
    await CiDispatchOps.sendDue(context, now);
  });

/** The queued ci/dispatch messages' due times. */
const queued = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{ scheduled: number }>(
        "SELECT scheduled FROM actor_queue WHERE type = 'ci/dispatch' AND claimedAt IS NULL",
      )
      .toArray()
      .map((r) => r.scheduled),
  );

describe("dispatchFor", () => {
  const event = (payload: Record<string, string | boolean | null>) => ({
    type: "refs.pushed" as const,
    actor: person,
    subject: { kind: "ref" as const, id: String(payload.ref) },
    payload,
  });
  it("makes a push of a branch or tag, and nothing for a deletion, other refs or the merge queue", () => {
    expect(
      CiDispatchOps.dispatchFor(
        event({ ref: "refs/heads/main", old: A, new: B }),
      ),
    ).toEqual({ event: "push", sha: B, ref: "refs/heads/main", before: A });
    expect(
      CiDispatchOps.dispatchFor(
        event({ ref: "refs/tags/v1", old: ZERO, new: B }),
      ),
    ).toEqual({
      event: "push",
      sha: B,
      ref: "refs/tags/v1",
      before: undefined,
    });
    for (const p of [
      { ref: "refs/heads/main", old: A, new: ZERO },
      { ref: "refs/pull/1/head", old: A, new: B },
      { ref: "refs/for/main", old: ZERO, new: B },
      { ref: "refs/heads/gh-readonly-queue/main/pr-1-" + A, old: ZERO, new: B },
      { ref: "refs/heads/main", old: A, new: "not-an-oid" },
    ])
      expect(CiDispatchOps.dispatchFor(event(p)), p.ref).toBeUndefined();
  });

  it("backs off 15 s, doubling, to every 5 minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 9].map(CiDispatchOps.retryDelay)).toEqual([
      15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000,
    ]);
  });
});

describe("ci/dispatch", () => {
  it("records one pending dispatch per push event, queues one step, and sends it admitted", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    await pushed(w, "refs/heads/topic", A, B);
    await pushed(w, "refs/heads/main", A, ZERO); // a deletion starts nothing
    await pushed(w, "refs/heads/main", ZERO, B, null); // made for no one: nothing
    expect((await rows(w)).map((r) => r.state)).toEqual(["pending", "pending"]);
    expect(await queued(w)).toHaveLength(1);
    await step(w);
    expect(w.admits).toHaveLength(2);
    expect(w.sent).toMatchObject([
      {
        event: "push",
        ref: "refs/heads/main",
        sha: A,
        actor: "acme",
      },
      {
        event: "push",
        ref: "refs/heads/topic",
        sha: B,
        before: A,
        actor: "acme",
      },
    ]);
    expect(w.sent[0]?.repo).toMatch(/^acme\/ci-\d+$/);
    expect(w.sent[0]?.dispatchId).not.toBe(w.sent[1]?.dispatchId);
    expect((await rows(w)).map((r) => r.state)).toEqual(["sent", "sent"]);
    expect(await queued(w)).toEqual([]);
  });

  it("makes one dispatch of an event recorded twice", async () => {
    const w = await world();
    await runInDurableObject(
      w.stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        const event = {
          type: "refs.pushed" as const,
          actor: person,
          subject: { kind: "ref" as const, id: "refs/heads/main" },
          payload: { ref: "refs/heads/main", old: ZERO, new: A },
          seq: 41,
        };
        state.storage.transactionSync(() => {
          CiDispatchOps.record(context, context.entity.repoId, event, 1);
          CiDispatchOps.record(context, context.entity.repoId, event, 2);
        });
      },
    );
    expect(await rows(w)).toMatchObject([{ eventId: "e41", state: "pending" }]);
  });

  it("refuses a dispatch when the payer is over its CI minutes, sending nothing", async () => {
    const w = await world();
    w.admit = {
      ok: false,
      reason: "over-limit",
      message: "acme has used 2,000 CI minutes",
    };
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    expect(w.sent).toEqual([]);
    expect(await rows(w)).toMatchObject([
      { state: "refused", error: "acme has used 2,000 CI minutes" },
    ]);
  });

  it("tries again with backoff while no runner takes it, then fails it past the horizon", async () => {
    const w = await world();
    w.runner = { kind: "retry", error: "runner: 503 not ported" };
    await pushed(w, "refs/heads/main", ZERO, A);
    const t0 = Date.now();
    await step(w, t0);
    expect(await rows(w)).toMatchObject([
      { state: "pending", tries: 1, error: "runner: 503 not ported" },
    ]);
    // Armed for the retry, not now.
    expect(await queued(w)).toEqual([t0 + 15_000]);
    await step(w, t0 + 1_000); // not due yet: nothing sent
    expect(w.sent).toHaveLength(1);
    await step(w, t0 + 15_000);
    expect(w.sent).toHaveLength(2);
    expect((await rows(w))[0]?.tries).toBe(2);
    await step(w, t0 + CiDispatchOps.DISPATCH_HORIZON_MS + 60 * 60_000);
    expect(w.sent).toHaveLength(2);
    expect(await rows(w)).toMatchObject([{ state: "failed" }]);
    expect((await rows(w))[0]?.error).toMatch(
      /^No runner took this run in 6 hours \(last: runner: 503/,
    );
    expect(await queued(w)).toEqual([]);
  });

  it("sends at most a batch a step, and arms the next step at once for the rest", async () => {
    const w = await world();
    for (let i = 0; i < CiDispatchOps.DISPATCH_BATCH + 2; i++)
      await pushed(w, "refs/heads/b" + String(i), ZERO, A);
    const now = Date.now();
    await step(w, now);
    expect(w.sent).toHaveLength(CiDispatchOps.DISPATCH_BATCH);
    expect(await queued(w)).toHaveLength(1);
    expect((await queued(w))[0]).toBeLessThanOrEqual(now);
    await step(w, now);
    expect(w.sent).toHaveLength(CiDispatchOps.DISPATCH_BATCH + 2);
    expect(await queued(w)).toEqual([]);
  });

  it("makes a pull_request dispatch of a pull opened, reopened or pushed to, never a fork's", async () => {
    const w = await world();
    const sent = await runInDurableObject(
      w.stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        const repoId = context.entity.repoId;
        const pull = (headRepoId: number): number => {
          const number = IssuesSql.allocateNumber(
            state.storage.sql,
            "pull",
            null,
            1,
          );
          IssuesSql.insert(state.storage.sql, {
            repoId,
            number,
            title: "Fix the parser",
            body: "",
            author: person,
            isPull: true,
            authorRelation: "owner",
            milestone: null,
            createdAt: 1,
          });
          PullsSql.insert(state.storage.sql, {
            number,
            head: { ref: "refs/heads/fix", oid: B, repoId: headRepoId },
            base: { ref: "refs/heads/main", oid: A, repoId },
            draft: false,
            maintainerCanModify: true,
            waitingOn: { kind: "reviewers", accounts: [] },
          });
          return number;
        };
        const mine = pull(repoId);
        const fork = pull(repoId + 1000);
        const event = (
          type:
            | "pulls.opened"
            | "pulls.synchronized"
            | "pulls.reopened"
            | "pulls.edited",
          n: number,
        ) =>
          state.storage.transactionSync(() =>
            RecordEvent.event(
              context,
              {
                type,
                actor: person,
                subject: { kind: "pull", id: String(n) },
                payload: {},
              },
              Date.now(),
            ),
          );
        event("pulls.opened", mine);
        event("pulls.synchronized", mine);
        event("pulls.reopened", mine);
        event("pulls.edited", mine); // not a trigger
        event("pulls.opened", fork); // a fork's head: not yet
        return state.storage.sql
          .exec<{ body: string }>(
            "SELECT body FROM ci_dispatches ORDER BY created_at, rowid",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.body));
      },
    );
    const pr = (action: string) => ({
      event: "pull_request",
      sha: B,
      ref: "refs/pull/1/head",
      pr: {
        number: 1,
        baseRef: "main",
        baseSha: A,
        headRef: "fix",
        action,
        title: "Fix the parser",
      },
    });
    expect(sent).toEqual([pr("opened"), pr("synchronize"), pr("reopened")]);
  });

  it("serves a sent dispatch's workflow files at its own commit, to that dispatch's claims only", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    await pushed(w, "refs/heads/topic", ZERO, B);
    w.runner = { kind: "retry", error: "runner: down" };
    const ids = await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ id: string }>(
            "SELECT dispatch_id AS id FROM ci_dispatches ORDER BY created_at, rowid",
          )
          .toArray()
          .map((r) => r.id),
    );
    const [first, second] = ids;
    if (first === undefined || second === undefined)
      throw new Error("two dispatches");
    // Only the first is sent: the second stays pending.
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        CiDispatchSql.markSent(
          state.storage.sql,
          { dispatchId: first },
          Date.now(),
        ),
    );
    const claims = (dispatch: string, repoId = w.repoId) =>
      testSeal({
        iss: "repo",
        key: TEST_KEYS.repoPrivate,
        sub: { kind: "dispatch", repoId, dispatch },
      });
    const read = async (id: string, seal: string | null) =>
      w.stub.fetch("https://repo/ci/dispatches/" + id + "/workflows", {
        headers: seal === null ? {} : { authorization: "Bearer " + seal },
      });
    const ok = await read(first, await claims(first));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      files: [{ path: ".github/workflows/ci.yml", content: "on: push" }],
      truncated: false,
    });
    // The commit is the dispatch's own.
    expect(w.engineCalls).toEqual([["workflows", { commit: A }]]);
    // Another dispatch's claims, another repository's, none, and a pending dispatch's own.
    expect((await read(first, await claims(second))).status).toBe(403);
    expect((await read(first, await claims(first, w.repoId + 1))).status).toBe(
      403,
    );
    expect((await read(first, null)).status).toBe(401);
    expect((await read(second, await claims(second))).status).toBe(404);
    expect(w.engineCalls).toHaveLength(1);
  });

  it("registers a run of a sent dispatch's workflow once, its jobs queued, to that dispatch's claims only", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    const id = await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ id: string }>("SELECT dispatch_id AS id FROM ci_dispatches")
          .one().id,
    );
    const seal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: id },
    });
    const register = (body: unknown, as = seal) =>
      w.stub.fetch("https://repo/ci/dispatches/" + id + "/runs", {
        method: "POST",
        headers: {
          authorization: "Bearer " + as,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const body = {
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      title: "Fix the parser",
      jobs: [
        { key: "build", name: "build" },
        { key: "test", name: "test (node 24)", needs: ["build"] },
      ],
    };
    const made = await register(body);
    expect(made.status, await made.clone().text()).toBe(201);
    const run = await made.json<{
      runId: number;
      runNumber: number;
      jobs: { key: string; jobId: number }[];
    }>();
    expect(run).toMatchObject({
      runNumber: 1,
      jobs: [{ key: "build" }, { key: "test" }],
    });
    // Again (a runner's retry): the same run, nothing more.
    const again = await register(body);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(run);
    // The run and its jobs, as the reads show them.
    const read = await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        CiRunsSql.selectRun(state.storage.sql, w.repoId, run.runId),
    );
    expect(read).toMatchObject({
      event: "push",
      headOid: A,
      headBranch: "main",
      status: "queued",
      title: "Fix the parser",
      actor: person,
    });
    // Refused: a needs that isn't a job, a path outside .github/workflows, another dispatch's claims.
    expect(
      (
        await register({
          ...body,
          workflowPath: ".github/workflows/b.yml",
          jobs: [{ key: "a", name: "a", needs: ["z"] }],
        })
      ).status,
    ).toBe(400);
    expect((await register({ ...body, workflowPath: "ci.yml" })).status).toBe(
      400,
    );
    const other = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: "another" },
    });
    expect((await register(body, other)).status).toBe(403);
  });

  it("keeps the step within the Repo's alarm budget", () => {
    expect(1 + CiDispatchOps.DISPATCH_BATCH * 2).toBeLessThanOrEqual(12);
  });

  it("only moves a pending dispatch", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const id = state.storage.sql
          .exec<{ id: string }>("SELECT dispatch_id AS id FROM ci_dispatches")
          .one().id;
        CiDispatchSql.markRetry(
          state.storage.sql,
          { dispatchId: id },
          0,
          "late",
        );
        CiDispatchSql.markEnded(
          state.storage.sql,
          { dispatchId: id },
          "failed",
          "late",
        );
      },
    );
    expect(await rows(w)).toMatchObject([
      { state: "sent", tries: 0, error: null },
    ]);
  });
});
