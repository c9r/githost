// CI dispatch: a recorded push, pull or group becomes one pending dispatch, and ci/dispatch admits it
// at the payer's Tenant, plans it and registers its runs, a few a step, trying again while it can't.
import type * as Repo from "../src/repo/repo.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actBy, actOf, byOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as CiDispatchOps from "../src/ci/ci-dispatch-ops.ts";
import * as CiDispatchSql from "../src/ci/ci-dispatch-sql.ts";
import { retryDelay } from "../src/ci/ci-retry.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as ReleasesSql from "../src/releases/releases-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { ALARM_BUDGETS } from "../src/routes.ts";
import {
  A,
  B,
  OWNER,
  type World,
  ZERO,
  drive,
  jobsNow,
  person,
  personSeal,
  pushed,
  queued,
  rows,
  runNow,
  runDue,
  says,
  step,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
import { listPack } from "./fixtures/packs.ts";
import { workflow } from "./fixtures/planner-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const CI = ".github/workflows/ci.yml";
const LINT = ".github/workflows/lint.yml";

/** Every run, oldest first: its workflow, and how it stands. */
const allRuns = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) => {
    const { sql } = state.storage;
    const runs = sql
      .exec<{ runId: number }>(
        "SELECT run_id AS runId FROM ci_runs ORDER BY run_id",
      )
      .toArray()
      .map((r) => CiRunsSql.selectRun(sql, w.repoId, r.runId));
    const counted =
      sql
        .exec<{ n: number }>(
          "SELECT n FROM ci_run_counts WHERE dim = '' AND value = ''",
        )
        .toArray()[0]?.n ?? 0;
    expect(counted).toBe(runs.length);
    return runs.map((r) => [r?.workflowPath, r?.status, r?.conclusion]);
  });

/** Why the latest run couldn't run. */
const why = (w: World) =>
  withAccess(w, (a) =>
    a.context.sql
      .exec<{ message: string }>("SELECT message FROM ci_annotations")
      .toArray()
      .map((r) => r.message),
  );

describe("dispatchFor", () => {
  const event = (payload: Record<string, string | boolean | null>) => ({
    type: "refs.pushed" as const,
    actor: person,
    subject: { kind: "ref" as const, id: String(payload.ref) },
    payload,
  });
  it("makes a push of a branch or tag, and nothing for a deletion, other refs or the merge queue's own (groupBuilt starts those)", () => {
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
});

describe("retryDelay", () => {
  it("backs off 15 s, doubling, to every 5 minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 9].map(retryDelay)).toEqual([
      15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000,
    ]);
  });
});

describe("ci/dispatch", () => {
  it("records one pending dispatch per push event, queues one step, and plans each once admitted", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    await pushed(w, "refs/heads/topic", A, B);
    await pushed(w, "refs/heads/main", A, ZERO); // a deletion starts nothing
    await pushed(w, "refs/heads/main", ZERO, B, null); // made for no one: nothing
    expect((await rows(w)).map((r) => r.state)).toEqual(["pending", "pending"]);
    expect(await queued(w)).toHaveLength(1);
    await step(w);
    expect(w.admits).toHaveLength(2);
    expect(w.planned).toMatchObject([
      {
        event: { event: "push", ref: "refs/heads/main", sha: A, actor: "acme" },
      },
      {
        event: {
          event: "push",
          ref: "refs/heads/topic",
          sha: B,
          before: A,
          actor: "acme",
        },
      },
    ]);
    const first = w.planned[0];
    expect(first !== undefined && "event" in first && first.event.repo).toMatch(
      /^acme\/ci-\d+$/,
    );
    expect((await rows(w)).map((r) => r.state)).toEqual(["sent", "sent"]);
    expect(await allRuns(w)).toEqual([
      [CI, "queued", null],
      [CI, "queued", null],
    ]);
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
          CiDispatchOps.record(
            context,
            context.entity,
            event,
            byOf(context.sql),
            1,
          );
          CiDispatchOps.record(
            context,
            context.entity,
            event,
            byOf(context.sql),
            2,
          );
        });
      },
    );
    expect(await rows(w)).toMatchObject([{ eventId: "e41", state: "pending" }]);
  });

  it("refuses a dispatch when the payer is over its CI minutes, starting nothing and saying so", async () => {
    const w = await world();
    w.admit = {
      ok: false,
      reason: "over-limit",
      message: "acme has used 2,000 CI minutes",
    };
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect(await rows(w)).toMatchObject([
      { state: "refused", error: "acme has used 2,000 CI minutes" },
    ]);
    // Never silent: the run it would have started is there, failed, with the plan's words; no job.
    expect(await runNow(w)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    expect(w.started).toEqual([]);
  });

  it("tries again with backoff while the files can't be read, then fails it past the horizon", async () => {
    const w = await world();
    w.files = null;
    await pushed(w, "refs/heads/main", ZERO, A);
    const t0 = Date.now();
    await step(w, t0);
    expect(await rows(w)).toMatchObject([
      { state: "pending", tries: 1, error: "the engine is down" },
    ]);
    // Armed for the retry, not now.
    expect(await queued(w)).toEqual([t0 + 15_000]);
    await step(w, t0 + 1_000); // not due yet: nothing asked
    expect(w.admits).toHaveLength(1);
    await step(w, t0 + 15_000);
    expect(w.admits).toHaveLength(2);
    expect((await rows(w))[0]?.tries).toBe(2);
    await step(w, t0 + CiDispatchOps.DISPATCH_HORIZON_MS + 60 * 60_000);
    expect(w.admits).toHaveLength(2);
    expect(await rows(w)).toMatchObject([{ state: "failed" }]);
    expect((await rows(w))[0]?.error).toBe(
      "It couldn't be started in 6 hours (last: the engine is down)",
    );
    expect(await queued(w)).toEqual([]);
  });

  it("plans at most a batch a step, and arms the next step at once for the rest", async () => {
    const w = await world();
    for (let i = 0; i < CiDispatchOps.DISPATCH_BATCH + 2; i++)
      await pushed(w, "refs/heads/b" + String(i), ZERO, A);
    const now = Date.now();
    await step(w, now);
    expect(w.planned).toHaveLength(CiDispatchOps.DISPATCH_BATCH);
    expect(await queued(w)).toHaveLength(1);
    expect((await queued(w))[0]).toBeLessThanOrEqual(now);
    await step(w, now);
    expect(w.planned).toHaveLength(CiDispatchOps.DISPATCH_BATCH + 2);
    expect(await queued(w)).toEqual([]);
  });

  /** One push that can't be planned for now, so it waits, its step queued for later. */
  const waiting = async (w: World): Promise<number> => {
    w.files = null;
    await pushed(w, "refs/heads/waits", ZERO, A);
    const now = Math.max(Date.now(), (await queued(w))[0] ?? 0);
    await step(w, now);
    expect(await queued(w)).toEqual([now + 15_000]);
    return now;
  };

  it("goes on with one step queued, however many pushes armed it for sooner while one waited", async () => {
    const w = await world();
    let now = await waiting(w);
    for (let i = 0; i < 20; i++) {
      await pushed(w, "refs/heads/s" + String(i), ZERO, A);
      // In place of the one waiting, not beside it.
      expect(await queued(w)).toHaveLength(1);
      now = Math.max(now, Date.now());
      await runDue(w, now);
      expect(await queued(w)).toHaveLength(1);
    }
  });

  it("can't be flooded with steps: a thousand asks are the one waiting, and it still plans what waits", async () => {
    const w = await world();
    let now = await waiting(w);
    await withAccess(w, (a) => {
      const { payload, scheduled } = a.context.sql
        .exec<{ payload: string; scheduled: number }>(
          "SELECT payload, scheduled FROM actor_queue WHERE type = 'ci/dispatch'",
        )
        .one();
      for (let i = 0; i < 1_000; i++)
        QueueSql.enqueue(
          a.context.sql,
          JSON.parse(payload) as { type: "ci/dispatch" },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled,
          },
        );
    });
    expect(await queued(w)).toHaveLength(1);
    // The first step clears the rest as it arms the next.
    now += 15_000;
    await step(w, now, 1);
    expect(await queued(w)).toEqual([now + 30_000]);
    w.files = [workflow({})];
    await runDue(w, now + 30_000);
    expect(w.planned).toHaveLength(1);
  });

  it("leaves a step that threw to wait out its backoff, and it adds nothing when it runs", async () => {
    const w = await world();
    let now = await waiting(w);
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "UPDATE actor_queue SET scheduled = ?, heldUntil = ?, attempts = 1 WHERE type = 'ci/dispatch'",
        now,
        now + 60_000,
      );
      a.context.sql.exec("DELETE FROM ci_dispatch_armed");
    });
    await pushed(w, "refs/heads/next", ZERO, A);
    // The push's ask joins the held step (one row per message): it waits out the backoff, and runs
    // once more for the ask should it be dropped.
    expect(await queued(w)).toHaveLength(1);
    now = Math.max(now, Date.now()) + 60_000;
    await runDue(w, now);
    expect(await queued(w)).toHaveLength(1);
  });

  it("makes a pull_request dispatch of each of a pull's GitHub actions, a fork's marked", async () => {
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
            topic: null,
            act: actOf(OWNER),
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
            | "pulls.edited"
            | "pulls.labeled"
            | "pulls.closed"
            | "pulls.ready_for_review",
          n: number,
          payload: Record<string, string | Record<string, string>> = {},
        ) =>
          state.storage.transactionSync(() =>
            RecordEvent.event(
              context,
              {
                type,
                actor: person,
                subject: { kind: "pull", id: String(n) },
                payload,
              },
              Date.now(),
              byOf(context.sql, "writer"),
            ),
          );
        event("pulls.opened", mine);
        event("pulls.synchronized", mine);
        event("pulls.reopened", mine);
        event("pulls.edited", mine);
        event("pulls.labeled", mine, { label: { name: "ready" } });
        event("pulls.ready_for_review", mine);
        event("pulls.closed", mine);
        event("pulls.opened", fork); // a fork's head: marked, for no secrets and an approval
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
    expect(sent).toEqual([
      pr("opened"),
      pr("synchronize"),
      pr("reopened"),
      // Every type GitHub has: whether a workflow's `types` name it is the planner's to judge.
      pr("edited"),
      pr("labeled"),
      pr("ready_for_review"),
      pr("closed"),
      {
        event: "pull_request",
        sha: B,
        ref: "refs/pull/2/head",
        pr: { ...pr("opened").pr, number: 2, fork: true },
      },
    ]);
  });

  it("starts a release's workflows at its tag's commit, once for each of GitHub's actions, with GitHub's release body", async () => {
    const w = await world();
    const OUT = ".github/workflows/out.yml";
    const PRE = ".github/workflows/pre.yml";
    w.files = [
      workflow({ on: { release: null } }),
      workflow({ on: { release: { types: ["released"] } } }, OUT),
      workflow({ on: { release: { types: ["prereleased"] } } }, PRE),
      workflow({ on: ["push"] }, LINT),
    ];
    await runInDurableObject(
      w.stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        const sql = state.storage.sql;
        // An annotated tag: the run is on the commit it names.
        sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/tags/v1.0.0', ?, ?)",
          "c".repeat(40),
          B,
        );
        const release = (tag: string, draft: boolean) =>
          ReleasesSql.insert(sql, {
            repoId: context.entity.repoId,
            tag,
            target: "main",
            name: "First",
            body: null,
            draft,
            prerelease: false,
            author: person,
            createdAt: 1,
            publishedAt: draft ? null : 1,
            latestAt: null,
          });
        const event = (
          type: "releases.created" | "releases.published",
          r: { readonly releaseId: number; readonly tag: string },
          draft: boolean,
        ) =>
          state.storage.transactionSync(() =>
            RecordEvent.event(
              context,
              {
                type,
                actor: person,
                subject: { kind: "release", id: String(r.releaseId) },
                payload: {
                  releaseId: r.releaseId,
                  tag: r.tag,
                  was: { draft, prerelease: false },
                },
              },
              Date.now(),
              byOf(context.sql, "writer"),
            ),
          );
        // A draft's `created` starts nothing, nor does a release whose tag isn't there.
        event("releases.created", release("v2.0.0", true), true);
        const made = release("v1.0.0", false);
        event("releases.created", made, false);
        event("releases.published", made, false);
      },
    );
    const sent = await withAccess(w, (a) =>
      a.context.sql
        .exec<{ body: string; eventId: string }>(
          "SELECT body, event_id AS eventId FROM ci_dispatches ORDER BY created_at, rowid",
        )
        .toArray()
        .map((r): unknown => [
          r.eventId.replace(/^e\d+/, "e"),
          JSON.parse(r.body),
        ]),
    );
    const at = (action: string) => ({
      event: "release",
      sha: B,
      ref: "refs/tags/v1.0.0",
      action,
    });
    expect(sent).toEqual([
      ["e.created", at("created")],
      ["e.published", at("published")],
      ["e.released", at("released")],
    ]);
    await drive(w);
    // The workflow with no types runs for each; `released` for its own; nothing for push's.
    expect(await allRuns(w)).toEqual([
      [CI, "queued", null],
      [CI, "queued", null],
      [CI, "queued", null],
      [OUT, "queued", null],
    ]);
    const run = await runNow(w);
    expect(run).toMatchObject({
      event: "release",
      headOid: B,
      headBranch: "v1.0.0",
    });
    const plan = await withAccess(w, (a) =>
      a.context.sql
        .exec<{ github: string; branch: string | null }>(
          "SELECT github, branch FROM ci_plans WHERE run_id = ?",
          run.runId,
        )
        .one(),
    );
    // The run names the tag, as GitHub's head_branch does, but its jobs' checkout is detached: a
    // `git push` from it makes no branch of the tag's name.
    expect(plan.branch).toBeNull();
    expect(JSON.parse(plan.github)).toMatchObject({
      event: {
        action: "released",
        release: { tag_name: "v1.0.0", name: "First", draft: false },
      },
    });
  });

  it("reads a fork pull's commit with the fork's packs borrowed, for its own run alone", async () => {
    const w = await world();
    const FORK_PACK = "r5555/f1.pack";
    const OWN_PACK = `r${String(w.repoId)}/p1.pack`;
    // The pull's author writes here, so whether it does is the Tenant's answer, one call.
    const WRITER = OWNER + 1;
    w.roles.set(WRITER, "write");
    const loans: unknown[] = [];
    const read: { action: string; keys: readonly string[] }[] = [];
    const roleReads: number[] = [];
    let lent = true;
    const number = await runInDurableObject(
      w.stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        ForksSql.setNetwork(sql, w.repoId);
        listPack(
          sql,
          {
            key: OWN_PACK,
            objects: 10,
            bytes: 100,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          1,
        );
        sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
          A,
        );
        const real = instance.portsOf();
        instance.ports = {
          ...real,
          tenant: {
            ...real.tenant,
            role: (t, q) => {
              roleReads.push(q.accountId);
              return real.tenant.role(t, q);
            },
          },
          forks: {
            ...unusedForks,
            lend: (head, base, networkId, track, reader, caller) => {
              loans.push({ head, base, networkId, track, reader, caller });
              return Promise.resolve(
                lent ? { keys: [FORK_PACK] } : ("unreadable" as const),
              );
            },
          },
          engine: {
            ...real.engine,
            code: (granted, action, params) => {
              read.push({ action, keys: granted.scope.keys });
              return real.engine.code(granted, action, params);
            },
          },
        };
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("not constructed");
        return state.storage.transactionSync(() => {
          const n = IssuesSql.allocateNumber(sql, "pull", null, 1);
          IssuesSql.insert(sql, {
            repoId: w.repoId,
            number: n,
            title: "From a fork",
            body: "",
            author: { accountId: WRITER, ownerId: null },
            isPull: true,
            authorRelation: "collaborator",
            milestone: null,
            createdAt: 1,
          });
          PullsSql.insert(sql, {
            number: n,
            head: { ref: "refs/heads/fix", oid: B, repoId: 5555 },
            base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
            draft: false,
            maintainerCanModify: true,
            waitingOn: { kind: "reviewers", accounts: [] },
            topic: null,
            act: actOf(WRITER),
          });
          RecordEvent.event(
            context,
            {
              type: "pulls.opened",
              actor: person,
              subject: { kind: "pull", id: String(n) },
              payload: {},
            },
            Date.now(),
            byOf(context.sql),
          );
          return n;
        });
      },
    );
    expect(number).toBe(1);

    // Which workflows it starts: read with the fork's packs, lent to the pull's author.
    await step(w);
    const both = [OWN_PACK, FORK_PACK];
    expect(read).toEqual([{ action: "workflows", keys: both }]);
    expect(loans).toEqual([
      {
        head: 5555,
        base: { repoId: w.repoId, visibility: "private" },
        networkId: w.repoId,
        track: null,
        reader: { ...actOf(WRITER), id: 1 },
        caller: null,
      },
    ]);
    expect(roleReads).toEqual([WRITER]);
    expect(w.admits).toHaveLength(1);
    expect(w.planned).toHaveLength(1);
    // One logins read and the fork pull dispatch's own calls, its GitHub body's names too, and whom it
    // tells where its author can't write here, so it's held: the most a dispatch makes.
    const approvers = 1;
    expect(
      1 +
        CiDispatchOps.DISPATCH_BATCH *
          (approvers +
            w.admits.length +
            roleReads.length +
            loans.length +
            read.length +
            w.names.length +
            w.planned.length),
    ).toBe(CiDispatchOps.DISPATCH_COST);

    // The checkout, whole history and all: the engine's, over both, never the stored packs.
    const fetched = async (
      on: string,
      wants: readonly string[],
    ): Promise<unknown> => {
      const res = await w.stub.fetch("https://repo/git/fetch", {
        method: "POST",
        headers: {
          authorization:
            "Bearer " +
            (await testSeal({
              iss: "git",
              key: TEST_KEYS.gitPrivate,
              sub: { kind: "service", purpose: "fetch", on },
            })),
        },
        body: JSON.stringify({
          repo: { owner: "acme", name: "ci" },
          protocol: 2,
          wants,
          haves: [],
          shallow: [],
          deepen: null,
          deepenSince: null,
          deepenNot: [],
          filter: null,
          done: true,
          caps: [],
        }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      return res.json();
    };
    const borrowed = { engine: { scope: { keys: both } } };
    /** The packs a fetch reads, whether stored packs are joined or the engine checks what it's asked. */
    const packsOf = (answer: unknown): unknown => {
      const read = answer as {
        engine?: { scope: { keys: unknown } };
        concat?: { scope: { keys: unknown } };
      };
      return (read.engine ?? read.concat)?.scope.keys;
    };

    // Its job's token (the real actions/checkout), the run and job the dispatch made.
    const run = await runNow(w);
    const job = Object.values(await jobsNow(w, run.runId))[0]?.id;
    if (job === undefined) throw new Error("no job registered");
    const jobSeal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "job",
        repoId: w.repoId,
        run: run.runId,
        job,
        attempt: 1,
        perms: { contents: "read" },
      },
    });
    expect(await fetched(jobSeal, [B])).toMatchObject(borrowed);
    // Beside its base, for a paths filter.
    expect(await fetched(jobSeal, [B, A])).toMatchObject(borrowed);
    // Never another commit of the fork's by its name, beside its own or alone: the engine judges an
    // id nobody pushed here (reads by id) against this repository's own packs, never the fork's.
    const other = "e".repeat(40);
    expect(packsOf(await fetched(jobSeal, [B, other]))).toEqual([OWN_PACK]);
    expect(packsOf(await fetched(jobSeal, [other]))).toEqual([OWN_PACK]);

    // Anyone else who reads this repository fetches the pull's head as refs/pull/<n>/head: lent to the
    // fetch, as to any read of the pull (git-fetch.ts); its other refs read its own packs.
    expect(await fetched(await personSeal(), [B])).toMatchObject(borrowed);
    expect(packsOf(await fetched(await personSeal(), [A]))).toEqual([OWN_PACK]);

    // Once its author can't read the fork, git says so.
    lent = false;
    expect(await fetched(jobSeal, [B])).toEqual({
      error: "head: the pull's author can't read the head repository",
    });
  });

  it("lends a pull_request_target job none of a fork's commits: only its workflow read borrows them, to count what the pull changes", async () => {
    const w = await world();
    const TARGET = ".github/workflows/target.yml";
    w.files = [workflow({ on: { pull_request_target: {} } }, TARGET)];
    const FORK_PACK = "r5555/f1.pack";
    const OWN_PACK = `r${String(w.repoId)}/p1.pack`;
    const read: { action: string; keys: readonly string[]; params: unknown }[] =
      [];
    await runInDurableObject(
      w.stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        ForksSql.setNetwork(sql, w.repoId);
        listPack(
          sql,
          {
            key: OWN_PACK,
            objects: 10,
            bytes: 100,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          1,
        );
        sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
          A,
        );
        // The default branch as read: its one workflow asks for pull_request_target.
        CiRunsSql.registerWorkflow(
          sql,
          w.repoId,
          { path: TARGET, name: "Target" },
          1,
        );
        sql.exec(
          "INSERT INTO ci_listeners (event, path, types) VALUES ('pull_request_target', ?, NULL)",
          TARGET,
        );
        const real = instance.portsOf();
        instance.ports = {
          ...real,
          forks: {
            ...unusedForks,
            lend: () => Promise.resolve({ keys: [FORK_PACK] }),
          },
          engine: {
            ...real.engine,
            code: (granted, action, params) => {
              read.push({ action, keys: granted.scope.keys, params });
              return real.engine.code(granted, action, params);
            },
          },
        };
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("not constructed");
        state.storage.transactionSync(() => {
          const n = IssuesSql.allocateNumber(sql, "pull", null, 1);
          IssuesSql.insert(sql, {
            repoId: w.repoId,
            number: n,
            title: "From a fork",
            body: "",
            author: { accountId: OWNER + 9, ownerId: null },
            isPull: true,
            authorRelation: "none",
            milestone: null,
            createdAt: 1,
          });
          PullsSql.insert(sql, {
            number: n,
            head: { ref: "refs/heads/fix", oid: B, repoId: 5555 },
            base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
            draft: false,
            maintainerCanModify: true,
            waitingOn: { kind: "reviewers", accounts: [] },
            topic: null,
            act: actOf(OWNER + 9),
          });
          RecordEvent.event(
            context,
            {
              type: "pulls.opened",
              actor: person,
              subject: { kind: "pull", id: String(n) },
              payload: {},
            },
            Date.now(),
            byOf(context.sql),
          );
        });
      },
    );
    await step(w);
    // The target's read: the default branch's tip, the pull's head counted, the fork's packs lent.
    expect(
      read.filter(
        (r) =>
          typeof r.params === "object" &&
          r.params !== null &&
          "changed_of" in r.params,
      ),
    ).toMatchObject([
      {
        action: "workflows",
        keys: [OWN_PACK, FORK_PACK],
        params: { commit: A, changed_of: B },
      },
    ]);
    // Its one run (the workflow asks for nothing else).
    const run = await runNow(w);
    expect(run).toMatchObject({
      event: "pull_request_target",
      headOid: A,
      headBranch: "main",
    });
    const job = Object.values(await jobsNow(w, run.runId))[0]?.id;
    if (job === undefined) throw new Error("no job registered");
    const jobSeal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "job",
        repoId: w.repoId,
        run: run.runId,
        job,
        attempt: 1,
        perms: { contents: "read" },
      },
    });
    const res = await w.stub.fetch("https://repo/git/fetch", {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "git",
            key: TEST_KEYS.gitPrivate,
            sub: { kind: "service", purpose: "fetch", on: jobSeal },
          })),
      },
      body: JSON.stringify({
        repo: { owner: "acme", name: "ci" },
        protocol: 2,
        wants: [B],
        haves: [],
        shallow: [],
        deepen: null,
        deepenSince: null,
        deepenNot: [],
        filter: null,
        done: true,
        caps: [],
      }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    // Its fetch of the fork's head reads this repository's own packs only: the head isn't there.
    expect(await res.json()).toMatchObject({
      concat: { scope: { keys: [OWN_PACK] } },
    });
  });

  it("declares what a full step calls, within the Repo's alarm budget", async () => {
    const w = await world();
    for (let i = 0; i < CiDispatchOps.DISPATCH_BATCH; i++)
      await pushed(w, "refs/heads/b" + String(i), ZERO, A);
    await step(w);
    // One logins read and the calls of each dispatch: a push's, so none of a fork pull's read of
    // whether its author writes here, its loan, whom its held run tells, or a pull's body, one more
    // each (above, "reads a fork pull's commit").
    expect(
      1 +
        w.admits.length +
        w.engineCalls.length +
        w.names.length +
        w.planned.length,
    ).toBe(CiDispatchOps.DISPATCH_COST - 4 * CiDispatchOps.DISPATCH_BATCH);
    expect(CiDispatchOps.DISPATCH_COST).toBeLessThanOrEqual(
      ALARM_BUDGETS.RepoDomain,
    );
  });

  it("keeps whose act it is, from the push to the dispatch, the run and a re-run", async () => {
    const w = await world();
    // The pusher, an agent nobody gave a role here, has its lead's; Q runs it again, as itself.
    const agent: Repo.Actor = {
      accountId: 2 ** 40 + 78,
      ownerId: person.accountId,
    };
    const lead = { accountId: 2 ** 40 + 77, login: "acme/lead" };
    const Q = { accountId: 31, ownerId: null };
    const people = await runInDurableObject(
      w.stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        const { sql } = context;
        return state.storage.transactionSync(() => {
          const push = ActsSql.put(sql, actBy(agent, { roleFrom: lead }));
          CiDispatchOps.record(
            context,
            context.entity,
            {
              type: "refs.pushed",
              actor: agent,
              subject: { kind: "ref", id: "refs/heads/main" },
              payload: { ref: "refs/heads/main", old: ZERO, new: A },
              seq: 51,
            },
            { act: push },
            1,
          );
          const [d] = sql
            .exec<{ id: string }>(
              "SELECT dispatch_id AS id FROM ci_dispatches WHERE event_id = 'e51'",
            )
            .toArray();
          const made =
            d === undefined
              ? undefined
              : CiDispatchSql.select(sql, { dispatchId: d.id });
          if (made === undefined) throw new Error("no dispatch");
          const run = CiDispatchOps.insertQueued(
            context,
            made,
            { path: ".github/workflows/ci.yml", name: "CI" },
            2,
          );
          if (run === undefined) throw new Error("no run");
          const first = CiRunsSql.selectPeople(sql, run.runId);
          const again = ActsSql.put(sql, actBy(Q, { cause: push }));
          CiRunsSql.startAttempt(
            sql,
            run.runId,
            2,
            { by: Q, act: again, noSecrets: null },
            3,
          );
          return {
            kept: made.act === push,
            first: first.toSorted((a, b) => a - b),
            rerun: CiRunsSql.selectPeople(sql, run.runId).toSorted(
              (a, b) => a - b,
            ),
          };
        });
      },
    );
    expect(people).toEqual({
      kept: true,
      first: [lead.accountId, agent.accountId],
      rerun: [Q.accountId, lead.accountId, agent.accountId],
    });
  });

  it("counts a job's run as set going when it was pushed, however long it waited", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    const after = Date.now();
    await step(w, after + 60 * 60_000);
    const run = await runNow(w);
    const job = Object.values(await jobsNow(w, run.runId))[0]?.id;
    if (job === undefined) throw new Error("no job planned");
    const live = await withAccess(w, (access) =>
      CiRunsSql.jobLive(access.context.sql, run.runId, job, 1),
    );
    expect(live).toBeDefined();
    expect(live?.setGoingAt).toBeLessThanOrEqual(after);
  });

  it("only moves a pending dispatch", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    await withAccess(w, ({ context: { sql } }) => {
      const { dispatchId } = sql
        .exec<{ dispatchId: string }>(
          "SELECT dispatch_id AS dispatchId FROM ci_dispatches",
        )
        .one();
      CiDispatchSql.markRetry(sql, { dispatchId }, 0, "late");
      CiDispatchSql.markEnded(sql, { dispatchId }, "failed", "late");
    });
    expect(await rows(w)).toMatchObject([
      { state: "sent", tries: 0, error: null },
    ]);
  });
});

describe("the runs a dispatch starts", () => {
  it("is one for each workflow the event starts, and none of the others", async () => {
    const w = await world();
    w.files = [
      workflow({ on: ["push"] }),
      workflow({ on: ["push"], name: "Lint" }, LINT),
      workflow({ on: ["pull_request"] }, ".github/workflows/pull.yml"),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect(await allRuns(w)).toEqual([
      [CI, "queued", null],
      [LINT, "queued", null],
    ]);
  });

  it("lists every workflow a push to the default branch holds, one that only runs by hand too; another branch's adds none", async () => {
    const w = await world();
    const DEPLOY = ".github/workflows/deploy.yml";
    w.files = [
      workflow({ on: ["push"] }),
      workflow({ on: ["workflow_dispatch"], name: "Deploy" }, DEPLOY),
    ];
    const listed = () =>
      withAccess(w, (a) =>
        a.context.sql
          .exec<{ path: string; name: string }>(
            "SELECT path, name FROM ci_workflows ORDER BY path",
          )
          .toArray(),
      );
    await pushed(w, "refs/heads/topic", ZERO, A);
    await drive(w);
    expect((await listed()).map((x) => x.path)).toEqual([CI]);
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect(await listed()).toEqual([
      { path: CI, name: "CI" },
      { path: DEPLOY, name: "Deploy" },
    ]);
    // Listed, not run.
    expect(await allRuns(w)).toHaveLength(2);
  });

  it("is none, and nothing shows, for a push that starts no workflow", async () => {
    for (const files of [[], [workflow({ on: ["pull_request"] })]]) {
      const w = await world();
      w.files = files;
      await pushed(w, "refs/heads/main", ZERO, A);
      await drive(w);
      expect(await allRuns(w)).toEqual([]);
      expect(await rows(w)).toMatchObject([{ state: "cancelled" }]);
      expect(await queued(w)).toEqual([]);
    }
  });

  it("is one that says why when the workflow files are past what's read, or can't be planned", async () => {
    const big = await world();
    big.truncated = true;
    await pushed(big, "refs/heads/main", ZERO, A);
    await drive(big);
    expect(await allRuns(big)).toEqual([
      [".github/workflows", "completed", "failure"],
    ]);
    expect((await why(big))[0]).toContain("at most 100 files");
    expect(big.planned).toEqual([]);

    const broken = await world();
    broken.files = [{ path: CI, content: "not what the planner reads" }];
    await pushed(broken, "refs/heads/main", ZERO, A);
    await drive(broken);
    expect((await allRuns(broken)).map((r) => r[2])).toEqual(["failure"]);
    expect(await why(broken)).toHaveLength(1);
    expect(broken.started).toEqual([]);
  });

  it("fails, saying why, for a workflow with more jobs than a run holds", async () => {
    const w = await world();
    w.files = [
      workflow({
        jobs: {
          t: { matrix: Array.from({ length: 257 }, (_, i) => String(i)) },
        },
      }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect(await allRuns(w)).toEqual([[CI, "completed", "failure"]]);
    expect(await why(w)).toHaveLength(1);
    expect(w.started).toEqual([]);
  });
});

describe("a merge queue group's CI", () => {
  const ref = "refs/heads/gh-readonly-queue/main/pr-1-" + A;
  /** The queue's transaction, over the group's ref at B (or gone). */
  const queue = (w: World, at: string | null) =>
    withAccess(w, (access) => {
      const { sql, storage } = access.context;
      storage.transactionSync(() => {
        if (at === null) {
          sql.exec("DELETE FROM refs WHERE name = ?", ref);
          CiDispatchOps.groupGone(access, ref, Date.now());
          return;
        }
        sql.exec("INSERT INTO refs (name, oid) VALUES (?, ?)", ref, at);
        CiDispatchOps.groupBuilt(
          sql,
          { ref, head: at, baseRef: "refs/heads/main", baseSha: A },
          ActsSql.select(sql, ActsSql.put(sql, actBy(person))),
          Date.now(),
        );
      });
    });

  it("starts push and merge_group workflows, and once the group is gone nothing of it starts or goes on", async () => {
    const w = await world();
    const GROUP = ".github/workflows/group.yml";
    w.places = 1;
    w.files = [
      workflow({ on: ["push"] }),
      workflow({ on: ["merge_group"] }, GROUP),
    ];
    await queue(w, B);
    expect(await queued(w)).toHaveLength(1);
    await drive(w);
    expect(
      w.planned.flatMap((p) => ("event" in p ? [p.event] : [])),
    ).toMatchObject([
      { event: "push", ref, sha: B },
      {
        event: "merge_group",
        ref,
        sha: B,
        mergeGroup: { baseRef: "refs/heads/main", baseSha: A },
      },
    ]);
    // One place: the push's job runs, and the group's waits for it.
    expect(w.started).toHaveLength(1);
    const job = w.started[0]?.jobId ?? 0;
    expect(
      await (await says(w, job, { status: "in_progress" })).json(),
    ).toEqual({ cancel: false });

    await queue(w, null);
    const order = (await allRuns(w)).map((r) => [...r]);
    expect(order).toContainEqual([GROUP, "completed", "cancelled"]);
    expect(order).toContainEqual([CI, "in_progress", null]);
    expect(
      await (await says(w, job, { status: "in_progress" })).json(),
    ).toEqual({ cancel: true });
    await says(w, job, { status: "completed", conclusion: "cancelled" });
    await drive(w);
    expect(w.started).toHaveLength(1);
    expect((await allRuns(w)).map((r) => r[2])).toEqual([
      "cancelled",
      "cancelled",
    ]);
  });

  it("plans nothing for a group that went before it was planned", async () => {
    const w = await world();
    await queue(w, B);
    await queue(w, null);
    await drive(w);
    expect(w.planned).toEqual([]);
    expect((await rows(w)).map((r) => r.state)).toEqual([
      "cancelled",
      "cancelled",
    ]);
  });
});
