// CI dispatch: a recorded push becomes one pending dispatch, and ci/dispatch admits it at the payer's
// Tenant and hands it to the Runner, a few a step, backing off while no runner takes it.
import type { CodeAction, Granted } from "@githost/engine/contract";
import type { Answer as EngineAnswer } from "../src/repo/engine-port.ts";
import { runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { JOB_ID } from "@githost/directory/read";
import { importIssuerKeys, openClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import type * as Ci from "../src/ci/ci.ts";
import type * as Dispatch from "../src/ci/ci-dispatch.ts";
import type { LogGet, LogPut } from "../src/ci/ci-service.ts";
import * as CiArtifactsOps from "../src/ci/ci-artifacts-ops.ts";
import * as CiCachesOps from "../src/ci/ci-caches-ops.ts";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import * as CiDefaultOps from "../src/ci/ci-default-ops.ts";
import * as CiDispatchOps from "../src/ci/ci-dispatch-ops.ts";
import * as CiDispatchSql from "../src/ci/ci-dispatch-sql.ts";
import * as CiChargeOps from "../src/ci/ci-charge-ops.ts";
import * as CiJobsOps from "../src/ci/ci-jobs-ops.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as CiLogsOps from "../src/ci/ci-logs-ops.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RecordSql from "../src/record/record-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { allows, type Answer as CanAnswer } from "../src/repo/can.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import { handleRepoService } from "../src/service.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { ALARM_BUDGETS } from "../src/routes.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Tenant from "../src/repo/tenant-port.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type * as Usage from "../src/tenant/usage/usage.ts";
import * as DecisionsSql from "../src/decisions/decisions-sql.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { listPack } from "./fixtures/packs.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const ZERO = "0".repeat(40);
const OWNER = 11;
const person: Repo.Actor = { accountId: OWNER, ownerId: null };

interface World {
  readonly stub: DurableObjectStub<RepoDomain>;
  readonly sent: Dispatch.Wire[];
  readonly admits: number[];
  /** Each names read a body made (webhooks' port): a pull dispatch's GitHub body. */
  readonly names: number[];
  /** The CI charges the payer's Tenant took. */
  readonly charges: Usage.CiChargeBody[];
  readonly engineCalls: [string, unknown][];
  /** The engine's stored CI logs, by key, which its logRange reads as EngineService would. */
  readonly logs: Map<string, Uint8Array>;
  /** The roles the payer's Tenant answers, by account; anyone else's read is a mistake here. */
  readonly roles: Map<number, Reach.RoleAnswer["role"]>;
  /** Accounts whose writes are limited to docs/. */
  readonly limited: Set<number>;
  /** An agent's grant version at its home, by account; none: unversioned. */
  readonly versions: Map<number, number>;
  readonly repoId: number;
  /** What the Runner answers next: taken unless set. */
  runner: Dispatch.Sent;
  admit: Tenant.Admitted;
  /** The plan's reservations asked (cache entries), and what the Tenant answers next. */
  readonly reserves: Usage.ReserveBody[];
  reserve: Tenant.Reserved;
  /** The workflow files the engine answers at any commit; null: the engine fails. */
  files: Dispatch.Workflows["files"] | null;
  /** What it answers at these commits instead. */
  readonly filesAt: Map<string, Dispatch.Workflows["files"]>;
  /** Runs once in the Repo while the engine reads, before it answers. */
  onCode: ((context: Repo.Context) => void) | null;
  /** Accounts the directory doesn't know. */
  readonly gone: Set<number>;
  /** What the runner does before it answers a dispatch (the real one starts on it at once). */
  onDispatch: OnDispatch | null;
}

/** What the runner does with a dispatch before it answers. */
type OnDispatch = (d: Dispatch.Ref) => Promise<void>;

/** A directory whose only use here is logins: anything else is a mistake in the test. */
const unused = (): Promise<never> =>
  Promise.reject(new Error("no directory call but logins here"));
const unusedDirectory: Repo.Ports["directory"] = {
  markDeleted: unused,
  restore: unused,
  release: unused,
  move: unused,
  rename: unused,
  codeOwners: unused,
  logins: unused,
  ended: unused,
  siteAdmins: unused,
  takenNames: unused,
  ids: unused,
};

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
    names: [],
    charges: [],
    engineCalls: [],
    logs: new Map(),
    roles: new Map(),
    limited: new Set(),
    versions: new Map(),
    repoId,
    runner: { kind: "taken" },
    admit: { ok: true },
    reserves: [],
    reserve: { ok: true, reservationId: "res-1" },
    onDispatch: null,
    files: [
      {
        path: ".github/workflows/ci.yml",
        content: "on: [push, pull_request, merge_group]",
      },
    ],
    filesAt: new Map(),
    onCode: null,
    gone: new Set(),
  };
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = {
      beacon: NO_BEACON,
      crossRefs: NO_CROSS_REFS,
      webhooks: {
        ...NO_WEBHOOKS,
        names: (ids) => {
          w.names.push(ids.length);
          return Promise.resolve({
            people: new Map(
              ids.map((id) => [
                id,
                { id, login: "u" + String(id), type: "User" as const },
              ]),
            ),
            forks: new Map(),
          });
        },
      },
      forks: unusedForks,
      tenant: {
        roles: () => Promise.reject(new Error("no roles batch here")),
        // The lowest role over the principal and every link of its chain, as the Tenant answers.
        role: (_t, q) =>
          w.roles.has(q.accountId)
            ? Promise.resolve({
                role: q.chain.some((id) => w.roles.get(id) === null)
                  ? null
                  : (w.roles.get(q.accountId) ?? null),
                inside:
                  w.roles.get(q.accountId) != null &&
                  q.chain.every((id) => w.roles.get(id) !== null),
                epoch: 1,
                refs: [],
                paths: w.limited.has(q.accountId)
                  ? [
                      {
                        accountId: q.accountId,
                        login: "limited",
                        patterns: ["docs/"],
                      },
                    ]
                  : [],
                countsAs: null,
                grantVersion: w.versions.get(q.accountId) ?? null,
                grant: null,
                teams: [],
              })
            : Promise.reject(new Error("no role reads here")),
        grant: () => Promise.reject(new Error("no grant reads here")),
        reserve: (_t, body) => {
          w.reserves.push(body);
          return Promise.resolve(w.reserve);
        },
        chargeCi: (_t, body) => {
          w.charges.push(body);
          return Promise.resolve();
        },
        admitCi: (_t, body) => {
          w.admits.push(body.repoId);
          return Promise.resolve(w.admit);
        },
        settle: () => Promise.resolve(),
        deliver: (_t, b) =>
          Promise.resolve({ acked: b.events.at(-1)?.seq ?? 0, refused: [] }),
        removeStatus: () => Promise.resolve(),
        markAnswered: () => Promise.resolve(),
        audit: () => Promise.resolve(),
        unlist: () => Promise.resolve(),
        usage: () =>
          Promise.resolve({
            limits: { unlimited: true as const, plan: "none" },
            usage: {
              storageBytes: 0,
              reservedBytes: 0,
              repoCount: 0,
              ciSeconds: 0,
              period: "",
              engineSeconds: 0,
            },
            warnings: [],
          }),
        teamIds: () => Promise.resolve([]),
        expandTeams: () => Promise.resolve({ members: [], next: null }),
        owns: async () => false,
      },
      directory: {
        ...unusedDirectory,
        logins: (ids: readonly number[]) =>
          Promise.resolve(
            new Map(
              ids
                .filter((id) => !w.gone.has(id))
                .map((id): [number, string] => [
                  id,
                  id === OWNER ? "acme" : "u" + String(id),
                ]),
            ),
          ),
      },
      inbox: {} as Repo.Ports["inbox"],
      engine: {
        ...noEngine,
        logRange: (granted, key, from, length) => {
          w.engineCalls.push(["logRange", { granted, key, from, length }]);
          const log = w.logs.get(key);
          if (log === undefined)
            return Promise.reject(new HttpError({ status: 404, message: key }));
          return Promise.resolve({
            bytes: log.slice(from, from + length),
            size: log.byteLength,
          });
        },
        logParts: (granted, keys) => {
          w.engineCalls.push(["logParts", { granted, keys }]);
          return Promise.resolve(
            keys.map((k) => {
              const log = w.logs.get(k);
              return log === undefined ? "" : new TextDecoder().decode(log);
            }),
          );
        },
        deleteLogs: (granted, keys) => {
          w.engineCalls.push(["deleteLogs", { granted, keys }]);
          for (const k of keys) w.logs.delete(k);
          return Promise.resolve(keys.length);
        },
        code: async <T>(_g: unknown, action: string, params: unknown) => {
          w.engineCalls.push([action, params]);
          if (w.files === null) throw new Error("the engine is down");
          const { commit } = params as { readonly commit?: string };
          const files = w.filesAt.get(commit ?? "") ?? w.files;
          const during = w.onCode;
          w.onCode = null;
          if (during !== null && instance.context !== undefined)
            during(instance.context);
          return {
            ok: true as const,
            value: { files, truncated: false } as T,
          };
        },
      },
      runner: {
        dispatch: async (d) => {
          w.sent.push(d);
          const on = w.onDispatch;
          if (on !== null) await on(d);
          return w.runner;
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
      state.storage.transactionSync(() => {
        return RecordEvent.event(
          context,
          {
            type: "refs.pushed",
            actor,
            subject: { kind: "ref", id: ref },
            payload: { ref, old, new: now, forced: false, session: null },
          },
          Date.now(),
        );
      });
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

/** The Repo's context, as its routes and steps see it. */
const contextOf = (w: World) =>
  runInDurableObject(w.stub, (instance: RepoDomain) => {
    if (instance.context === undefined) throw new Error("not constructed");
    return instance.context;
  });

/** One ci/dispatch step at `now`, every one due taken with it, or only `taken` of them. */
const step = (w: World, now = Date.now(), taken = -1) =>
  runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    // As the alarm would: the ci/dispatch due by now is claimed and runs.
    context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId IN (SELECT messageId FROM actor_queue WHERE type = 'ci/dispatch' AND scheduled <= ? LIMIT ?)",
      now,
      taken,
    );
    await CiDispatchOps.sendDue(context, now);
  });

/** Every ci/dispatch due by `now`, each claimed and run on its own, as the alarm does. → how many. */
const runDue = (w: World, now: number) =>
  runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    const due = context.sql
      .exec(
        "DELETE FROM actor_queue WHERE type = 'ci/dispatch' AND scheduled <= ? RETURNING messageId",
        now,
      )
      .toArray();
    for (const _ of due) await CiDispatchOps.sendDue(context, now);
    return due.length;
  });

/** Send the queued ci/charge messages, as the alarm would, and answer what they carried. */
const sendCharges = (w: World) =>
  runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    const rows = context.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'ci/charge' RETURNING payload",
      )
      .toArray();
    const messages = rows.map(
      (r) => JSON.parse(r.payload) as CiChargeOps.ChargeMessage,
    );
    for (const m of messages) await CiChargeOps.sendCharge(context, m);
    return messages;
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
      // Saved work: a stopped agent could have changed a workflow in it.
      { ref: "refs/heads/ended/helper/20261215T2315Z", old: ZERO, new: B },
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
    // Nothing left to send: the one step queued is the sweep, for when their runner is silent too long.
    const [sweep, ...more] = await queued(w);
    expect(more).toEqual([]);
    expect(sweep).toBeGreaterThan(
      Date.now() + CiDispatchSql.DISPATCH_GRACE_MS - 60_000,
    );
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
            context.entity.repoId,
            event,
            "writer",
            1,
          );
          CiDispatchOps.record(
            context,
            context.entity.repoId,
            event,
            "writer",
            2,
          );
        });
      },
    );
    expect(await rows(w)).toMatchObject([{ eventId: "e41", state: "pending" }]);
  });

  it("keeps whom its actor counts as, from the push to the dispatch, the run and a re-run", async () => {
    const w = await world();
    // The pusher, an agent nobody gave a role here, counts as its lead; Q runs it again, as itself.
    const agent = person.accountId;
    const lead = { accountId: 2 ** 40 + 77, login: "acme/lead" };
    const Q = { accountId: 31, ownerId: null };
    const people = await runInDurableObject(
      w.stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        const { sql } = context;
        return state.storage.transactionSync(() => {
          CiDispatchOps.record(
            context,
            context.entity.repoId,
            {
              type: "refs.pushed",
              actor: person,
              countsAs: lead,
              subject: { kind: "ref", id: "refs/heads/main" },
              payload: { ref: "refs/heads/main", old: ZERO, new: A },
              seq: 51,
            },
            "writer",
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
          CiRunsSql.startAttempt(sql, run.runId, 2, Q, 3, null);
          return {
            first,
            rerun: CiRunsSql.selectPeople(sql, run.runId),
          };
        });
      },
    );
    expect(people).toEqual({
      countsAs: lead,
      first: [agent, lead.accountId],
      rerun: [agent, lead.accountId, Q.accountId],
    });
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
    // Never silent: the run it would have started is there, failed, with the plan's words.
    const ended = await runInDurableObject(
      w.stub,
      (_instance: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec("SELECT status, conclusion FROM ci_runs WHERE attempt = 1")
          .toArray(),
    );
    expect(ended).toEqual([{ status: "completed", conclusion: "failure" }]);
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

  it("ends a dispatch the runner finally refuses, with its reason, and never sends it again", async () => {
    const w = await world();
    w.runner = { kind: "refused", error: "the runner answered 422: bad event" };
    await pushed(w, "refs/heads/main", ZERO, A);
    const t0 = Date.now();
    await step(w, t0);
    expect(await rows(w)).toMatchObject([{ state: "refused" }]);
    expect((await rows(w))[0]?.error).toBe(
      "The runner refused this push run, so it will not start: the runner answered 422: bad event. Nothing retries it; re-run it once the runner is fixed.",
    );
    await step(w, t0 + 60 * 60_000);
    expect(w.sent).toHaveLength(1);
  });

  it("hands a dispatch over before the runner answers: its first read is served, and one not taken is pending again", async () => {
    for (const answer of ["taken", "retry", "refused"] as const) {
      const w = await world();
      w.runner =
        answer === "taken"
          ? { kind: "taken" }
          : { kind: answer, error: "the runner answered 503" };
      const reads: number[] = [];
      // As the real runner: it answers 202 and reads the dispatch's workflows at once, the read
      // reaching the Repo before its answer does. (Through the ops the route calls: a test's port
      // runs inside the Repo, which can't fetch itself.)
      const context = await contextOf(w);
      w.onDispatch = async (d) => {
        reads.push(
          await CiDispatchOps.workflows(context, {
            dispatchId: d.dispatchId,
          }).then(
            () => 200,
            (e: unknown) => (e instanceof HttpError ? e.status : 500),
          ),
        );
      };
      await pushed(w, "refs/heads/main", ZERO, A);
      await step(w);
      expect(reads, answer).toEqual([200]);
      expect(await rows(w), answer).toMatchObject([
        answer === "taken"
          ? { state: "sent" }
          : answer === "retry"
            ? { state: "pending", tries: 1 }
            : { state: "refused" },
      ]);
    }
  });

  it("keeps a dispatch its runner registered runs for while its answer was on the way, whatever it answered", async () => {
    const w = await world();
    w.runner = { kind: "retry", error: "the runner's answer timed out" };
    const context = await contextOf(w);
    w.onDispatch = (d) => {
      const { made } = CiDispatchOps.registerRun(
        { context, claims: undefined, iss: undefined },
        { dispatchId: d.dispatchId },
        {
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          jobs: [{ key: "build", name: "build", needs: [], perms: null }],
        },
        false,
        Date.now(),
      );
      expect(made).toBe(true);
      return Promise.resolve();
    };
    await pushed(w, "refs/heads/main", ZERO, A);
    const t0 = Date.now();
    await step(w, t0);
    expect(await rows(w), JSON.stringify(await rows(w))).toMatchObject([
      { state: "sent", tries: 0 },
    ]);
    // Never sent again.
    await step(w, t0 + 60 * 60_000);
    expect(w.sent).toHaveLength(1);
  });

  it("counts a job's run as set going when it was pushed, however long it waited", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    const after = Date.now();
    await step(w);
    const dispatchId = w.sent[0]?.dispatchId;
    if (dispatchId === undefined) throw new Error("nothing sent");
    const live = await withAccess(w, (access) => {
      const { registered } = CiDispatchOps.registerRun(
        access,
        { dispatchId },
        {
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          jobs: [{ key: "build", name: "build", needs: [], perms: null }],
        },
        false,
        after + 60 * 60_000,
      );
      const job = registered.jobs[0]?.jobId;
      if (job === undefined) throw new Error("no job");
      const { sql } = access.context;
      return CiRunsSql.jobLive(sql, registered.runId, job, 1);
    });
    expect(live).toBeDefined();
    expect(live?.setGoingAt).toBeLessThanOrEqual(after);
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
    // Only the sweep's step is left, a grace away.
    expect(
      (await queued(w)).filter(
        (t) => t <= now + CiDispatchSql.DISPATCH_GRACE_MS / 2,
      ),
    ).toEqual([]);
  });

  it("holds pending dispatches while the repository has MAX_IN_FLIGHT in flight, and looks again later", async () => {
    const w = await world();
    for (let i = 0; i < 3; i++)
      await pushed(w, "refs/heads/c" + String(i), ZERO, A);
    // Runs not yet completed, as the kept counts hold them: one short of the cap.
    await withAccess(w, (a) =>
      a.context.sql.exec(
        "INSERT INTO ci_run_counts (dim, value, n) VALUES ('status', 'in_progress', ?) " +
          "ON CONFLICT (dim, value) DO UPDATE SET n = excluded.n",
        CiDispatchOps.MAX_IN_FLIGHT - 1,
      ),
    );
    const now = Date.now();
    await step(w, now);
    // Room for one: it's sent, and, sent and not yet registered, it's in flight too.
    expect(w.sent).toHaveLength(1);
    expect(await queued(w)).toEqual([now + 30_000]);
    await step(w, now + 30_000);
    expect(w.sent).toHaveLength(1);
    // Once its runs complete there's room again.
    await withAccess(w, (a) =>
      a.context.sql.exec(
        "UPDATE ci_run_counts SET n = 0 WHERE dim = 'status' AND value = 'in_progress'",
      ),
    );
    await step(w, now + 60_000);
    expect(w.sent).toHaveLength(3);
  });

  /** The repository's CI at its cap, so what's pending waits and each step queues the next. */
  const atCap = (w: World) =>
    withAccess(w, (a) =>
      a.context.sql.exec(
        "INSERT INTO ci_run_counts (dim, value, n) VALUES ('status', 'in_progress', ?) " +
          "ON CONFLICT (dim, value) DO UPDATE SET n = excluded.n",
        CiDispatchOps.MAX_IN_FLIGHT,
      ),
    );

  it("goes on with one step queued, however many pushes armed it for sooner while one waited", async () => {
    const w = await world();
    await atCap(w);
    let now = Date.now();
    for (let i = 0; i < 20; i++) {
      await pushed(w, "refs/heads/s" + String(i), ZERO, A);
      // In place of the one waiting 30 s, not beside it.
      expect(await queued(w)).toHaveLength(1);
      now = Math.max(now, Date.now());
      await runDue(w, now);
    }
    for (let i = 0; i < 4; i++) {
      now += 31_000;
      await runDue(w, now);
      expect(await queued(w)).toEqual([now + 30_000]);
    }
    expect(w.sent).toEqual([]);
  });

  it("drains a queue already flooded with steps, and still sends what waits", async () => {
    const w = await world();
    await atCap(w);
    await pushed(w, "refs/heads/main", ZERO, A);
    let now = Date.now();
    await withAccess(w, (a) => {
      for (let i = 0; i < 1_000; i++)
        a.context.sql.exec(
          "INSERT INTO actor_queue (type, payload, priority, scheduled, attempts, createdAt) " +
            "SELECT type, payload, priority, scheduled, attempts, createdAt FROM actor_queue WHERE type = 'ci/dispatch' LIMIT 1",
        );
    });
    expect(await queued(w)).toHaveLength(1_001);
    // The first step clears the rest as it arms the next.
    now = Math.max(now, Date.now());
    await step(w, now, 1);
    expect(await queued(w)).toEqual([now + 30_000]);
    await withAccess(w, (a) => {
      a.context.sql.exec("UPDATE ci_run_counts SET n = 0");
    });
    now += 30_000;
    await runDue(w, now);
    expect(w.sent).toHaveLength(1);
  });

  it("leaves a step that threw to wait out its backoff, and it adds nothing when it runs", async () => {
    const w = await world();
    await atCap(w);
    await pushed(w, "refs/heads/main", ZERO, A);
    let now = Math.max(Date.now(), (await queued(w))[0] ?? 0);
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "UPDATE actor_queue SET heldUntil = ?, attempts = 1 WHERE type = 'ci/dispatch'",
        now + 60_000,
      );
      a.context.sql.exec("DELETE FROM ci_dispatch_armed");
    });
    await pushed(w, "refs/heads/next", ZERO, A);
    expect(await queued(w)).toHaveLength(2);
    now += 60_000;
    await runDue(w, now);
    expect(await queued(w)).toEqual([now + 30_000]);
  });

  it("queues one step, for the sooner, at the cap with a silent runner nearly due", async () => {
    const w = await world();
    await pushed(w, "refs/heads/silent", ZERO, A);
    await step(w);
    await pushed(w, "refs/heads/waits", ZERO, A);
    const now = Date.now();
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "INSERT INTO ci_run_counts (dim, value, n) VALUES ('status', 'in_progress', ?) " +
          "ON CONFLICT (dim, value) DO UPDATE SET n = excluded.n",
        CiDispatchOps.MAX_IN_FLIGHT,
      );
      a.context.sql.exec(
        "UPDATE ci_dispatch_watch SET seen_at = ?",
        now - CiDispatchSql.DISPATCH_GRACE_MS + 10_000,
      );
      a.context.sql.exec("DELETE FROM actor_queue WHERE type = 'ci/dispatch'");
    });
    await step(w, now);
    expect(await queued(w)).toEqual([now + 10_000]);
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
            authorChain: [],
            topic: null,
            countsAs: null,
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
              "writer",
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
          .exec<{ body: string; standing: string }>(
            "SELECT body, standing FROM ci_dispatches ORDER BY created_at, rowid",
          )
          .toArray()
          .map((r): unknown => [JSON.parse(r.body), r.standing]);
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
      [pr("opened"), "writer"],
      [pr("synchronize"), "writer"],
      [pr("reopened"), "writer"],
      // Every type GitHub has: whether a workflow's `types` name it is the runner's to judge.
      [pr("edited"), "writer"],
      [pr("labeled"), "writer"],
      [pr("ready_for_review"), "writer"],
      [pr("closed"), "writer"],
      // A fork's code is a stranger's to hooks, though a writer opened it.
      [
        {
          event: "pull_request",
          sha: B,
          ref: "refs/pull/2/head",
          pr: { ...pr("opened").pr, number: 2, fork: true },
        },
        "stranger",
      ],
    ]);
  });

  it("reads a fork pull's commit with the fork's packs borrowed, for its own run alone", async () => {
    const w = await world();
    const FORK_PACK = "r5555/f1.pack";
    const OWN_PACK = `r${String(w.repoId)}/p1.pack`;
    const loans: unknown[] = [];
    const read: { action: string; keys: readonly string[] }[] = [];
    let lent = true;
    /** Commits this repository's own packs hold, as the engine's `commits` answers over them. */
    const held = new Set([A]);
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
            code<T>(
              granted: Granted,
              action: CodeAction,
              params: Readonly<Record<string, unknown>>,
            ): Promise<EngineAnswer<T>> {
              read.push({ action, keys: granted.scope.keys });
              const own =
                granted.scope.keys.length === 1 &&
                granted.scope.keys[0] === OWN_PACK;
              const oids = params.oids;
              const answer =
                action === "commits" && own && Array.isArray(oids)
                  ? {
                      ok: true,
                      value: oids.map((o: unknown) =>
                        typeof o === "string" && held.has(o)
                          ? { oid: o }
                          : null,
                      ),
                    }
                  : action === "workflows" && own && !held.has(B)
                    ? { ok: false, status: 404, message: "no such commit" }
                    : undefined;
              // As the real port reads it: the engine's JSON, as the caller's T.
              if (answer !== undefined)
                return new Response(JSON.stringify(answer)).json<
                  EngineAnswer<T>
                >();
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
            author: person,
            isPull: true,
            authorRelation: "owner",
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
            authorChain: [],
            topic: null,
            countsAs: null,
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
          );
          return n;
        });
      },
    );
    expect(number).toBe(1);

    // Which workflows it starts: read with the fork's packs, lent to the pull's author.
    await step(w);
    const id = w.sent[0]?.dispatchId;
    if (id === undefined) throw new Error("no dispatch sent");
    const both = [OWN_PACK, FORK_PACK];
    expect(read).toEqual([{ action: "workflows", keys: both }]);
    expect(loans).toEqual([
      {
        head: 5555,
        base: { repoId: w.repoId, visibility: "private" },
        networkId: w.repoId,
        track: null,
        reader: { accountId: OWNER, ownerId: null, grantVersion: null },
        caller: null,
      },
    ]);
    // The first try's calls: a loan and the pull's body more than a push's.
    expect(
      1 +
        CiDispatchOps.DISPATCH_BATCH *
          (w.admits.length +
            loans.length +
            read.length +
            w.names.length +
            w.sent.length),
    ).toBe(CiDispatchOps.DISPATCH_COST);

    // The runner's own read of them.
    const dispatch = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: id },
    });
    const files = await w.stub.fetch(
      "https://repo/ci/dispatches/" + id + "/workflows",
      { headers: { authorization: "Bearer " + dispatch } },
    );
    expect(files.status).toBe(200);
    expect(read.at(-1)).toEqual({ action: "workflows", keys: both });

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
    const own = { concat: { scope: { keys: [OWN_PACK] } } };
    expect(await fetched(dispatch, [B])).toMatchObject(borrowed);
    // Beside its base, for a paths filter.
    expect(await fetched(dispatch, [B, A])).toMatchObject(borrowed);
    // Never another commit of the fork's by its name, beside its own or alone.
    const other = "e".repeat(40);
    expect(await fetched(dispatch, [B, other])).toMatchObject(own);
    expect(await fetched(dispatch, [other])).toMatchObject(own);
    // A branch's tip that moved since the run listed the refs: this repository still holds it.
    const moved = "d".repeat(40);
    held.add(moved);
    expect(await fetched(dispatch, [B, A, moved])).toMatchObject(borrowed);
    expect(await fetched(dispatch, [B, moved, other])).toMatchObject(own);

    // Its job's token too (the real actions/checkout), while the job runs.
    const run = await registerAs(w, id, JOBS);
    const jobSeal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "job",
        repoId: w.repoId,
        run: run.runId,
        job: run.jobs[0]?.jobId ?? 0,
        attempt: 1,
        perms: { contents: "read" },
      },
    });
    expect(await fetched(jobSeal, [B])).toMatchObject(borrowed);

    // Anyone else reads this repository's own packs, the owner too.
    const owner = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "user",
        id: OWNER,
        login: "acme",
        owner: null,
        chain: [],
        token: null,
        credential: { kind: "signed-in" },
        session: null,
        grantVersion: null,
      },
    });
    expect(await fetched(owner, [B])).toMatchObject(own);

    // Once its author can't read the fork, git says so, and the runner's read does.
    lent = false;
    const reason = "head: the pull's author can't read the head repository";
    expect(await fetched(dispatch, [B])).toEqual({ error: reason });
    const workflows = () =>
      w.stub.fetch("https://repo/ci/dispatches/" + id + "/workflows", {
        headers: { authorization: "Bearer " + dispatch },
      });
    const refused = await workflows();
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain(reason);

    // Merged, this repository holds the commit itself, and a re-run reads it here.
    held.add(B);
    expect(await fetched(dispatch, [B])).toMatchObject(own);
    expect((await workflows()).status).toBe(200);
    expect(read.at(-1)).toEqual({ action: "workflows", keys: [OWN_PACK] });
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
      files: w.files,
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

  it("declares what a full step calls, within the Repo's alarm budget", async () => {
    const w = await world();
    for (let i = 0; i < CiDispatchOps.DISPATCH_BATCH; i++)
      await pushed(w, "refs/heads/b" + String(i), ZERO, A);
    await step(w);
    // One logins read, and the calls of each dispatch on its first try: a push's, so neither a fork
    // pull's loan nor a pull's body, one more each (below, "reads a fork pull's commit").
    expect(
      1 +
        w.admits.length +
        w.engineCalls.length +
        w.names.length +
        w.sent.length,
    ).toBe(CiDispatchOps.DISPATCH_COST - 2 * CiDispatchOps.DISPATCH_BATCH);
    expect(CiDispatchOps.DISPATCH_COST).toBeLessThanOrEqual(
      ALARM_BUDGETS.RepoDomain,
    );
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

/** A sent dispatch with one registered run: build, then test after it. */
async function registered(w: World): Promise<{
  readonly id: string;
  readonly seal: string;
  readonly runId: number;
  readonly build: number;
  readonly test: number;
}> {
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
  const made = await w.stub.fetch(
    "https://repo/ci/dispatches/" + id + "/runs",
    {
      method: "POST",
      headers: { authorization: "Bearer " + seal },
      body: JSON.stringify({
        workflowPath: ".github/workflows/ci.yml",
        workflowName: "CI",
        jobs: [
          {
            key: "build",
            name: "build",
            permissions: {
              contents: "write",
              packages: "write",
              issues: "maybe",
            },
          },
          { key: "test", name: "test", needs: ["build"] },
        ],
      }),
    },
  );
  expect(made.status, await made.clone().text()).toBe(201);
  const run = await made.json<Dispatch.Registered>();
  const [build, test] = run.jobs;
  if (build === undefined || test === undefined) throw new Error("two jobs");
  return { id, seal, runId: run.runId, build: build.jobId, test: test.jobId };
}

const report = (
  w: World,
  id: string,
  jobId: number,
  body: unknown,
  seal: string | null,
) =>
  w.stub.fetch("https://repo/ci/dispatches/" + id + "/jobs/" + String(jobId), {
    method: "POST",
    headers: seal === null ? {} : { authorization: "Bearer " + seal },
    body: JSON.stringify(body),
  });

const runState = (w: World, runId: number) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    CiRunsSql.selectRun(state.storage.sql, w.repoId, runId),
  );

const eventTypes = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{ type: string }>(
        "SELECT type FROM repo_events WHERE type LIKE 'runs.%' OR type LIKE 'jobs.%' OR type LIKE 'suites.%' OR type LIKE 'checks.%' ORDER BY seq",
      )
      .toArray()
      .map((r) => r.type),
  );

describe("a job's reports", () => {
  it("rolls a run up from its jobs: worst first, skipped when all were, else in progress once any left the queue", () => {
    const done = (conclusion: string | null) => ({
      status: "completed" as const,
      conclusion: conclusion as "success",
    });
    expect(CiJobsOps.rollup([])).toEqual({
      status: "queued",
      conclusion: null,
    });
    expect(
      CiJobsOps.rollup([
        { status: "in_progress", conclusion: null },
        { status: "queued", conclusion: null },
      ]),
    ).toEqual({ status: "in_progress", conclusion: null });
    expect(CiJobsOps.rollup([done("success"), done("skipped")])).toEqual(
      done("success"),
    );
    expect(CiJobsOps.rollup([done("skipped"), done("skipped")])).toEqual(
      done("skipped"),
    );
    expect(CiJobsOps.rollup([done("cancelled"), done("failure")])).toEqual(
      done("failure"),
    );
    expect(CiJobsOps.rollup([done("timed_out"), done("cancelled")])).toEqual(
      done("timed_out"),
    );
    expect(
      CiJobsOps.rollup([done("failure"), done("action_required")]),
    ).toEqual(done("action_required"));
  });

  it("starts a job with its own claims, completes it, and settles the run, with its events", async () => {
    const w = await world();
    const r = await registered(w);
    const started = await report(
      w,
      r.id,
      r.build,
      {
        status: "in_progress",
        steps: [{ number: 1, name: "Set up job", status: "in_progress" }],
      },
      r.seal,
    );
    expect(started.status, await started.clone().text()).toBe(200);
    const answer = await started.json<{ cancel: boolean; token?: string }>();
    expect(answer.cancel).toBe(false);
    if (answer.token === undefined)
      throw new Error("a running job gets its claims");
    const keys = await importIssuerKeys(
      TEST_KEYS.principalPublic,
      TEST_KEYS.servicePublic,
    );
    const opened = await openClaims(answer.token, {
      keys,
      self: "api",
      now: Date.now(),
    });
    // Its permissions as asked, capped: no `packages`, no `issues: maybe`.
    expect(opened.claims).toEqual({
      kind: "job",
      repoId: w.repoId,
      run: r.runId,
      job: r.build,
      attempt: 1,
      perms: { contents: "write" },
    });
    expect(await runState(w, r.runId)).toMatchObject({
      status: "in_progress",
      conclusion: null,
    });
    // Its token writes here while the job runs, and nothing once it completes (rev-authority C1).
    const jobClaims = opened.claims;
    const tokenWrites = (): Promise<true | number> =>
      runInDurableObject(w.stub, async (instance: RepoDomain) => {
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("no repository");
        try {
          await allows(
            { context, claims: jobClaims, iss: "repo" },
            "contents:write",
          );
          return true;
        } catch (e) {
          if (e instanceof HttpError) return e.status;
          throw e;
        }
      });
    expect(await tokenWrites()).toBe(true);
    // A job asking nothing gets the default: contents and metadata read.
    const second = await (
      await report(w, r.id, r.test, { status: "in_progress" }, r.seal)
    ).json<{ token?: string }>();
    expect(
      (
        await openClaims(second.token ?? "", {
          keys,
          self: "repo",
          now: Date.now(),
        })
      ).claims,
    ).toMatchObject({ job: r.test, perms: CiJobsOps.DEFAULT_JOB_PERMS });
    // Completed: no token; the steps are as reported.
    const done = await report(
      w,
      r.id,
      r.build,
      {
        status: "completed",
        conclusion: "success",
        steps: [
          {
            number: 1,
            name: "Set up job",
            status: "completed",
            conclusion: "success",
          },
        ],
      },
      r.seal,
    );
    expect(await done.json()).toEqual({ cancel: false });
    expect(await tokenWrites()).toBe(404);
    const job = await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        CiRunsSql.selectJob(state.storage.sql, w.repoId, r.build),
    );
    expect(job).toMatchObject({
      status: "completed",
      conclusion: "success",
      steps: [
        {
          number: 1,
          name: "Set up job",
          status: "completed",
          conclusion: "success",
        },
      ],
    });
    expect(job?.completedAt).not.toBeNull();
    expect(await runState(w, r.runId)).toMatchObject({ status: "in_progress" });
    // Nothing is charged while the attempt runs.
    expect(await sendCharges(w)).toEqual([]);
    // The last job completes without a conclusion: it failed, and so did the run.
    await report(w, r.id, r.test, { status: "completed" }, r.seal);
    expect(await runState(w, r.runId)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    // The finished attempt charges its payer once: each job that ran, a minute at least.
    const charged = await sendCharges(w);
    expect(charged).toHaveLength(1);
    expect(w.charges).toEqual([
      {
        chargeKey: CiChargeOps.chargeKey(w.repoId, r.runId, 1),
        period: CiChargeOps.periodOf(Date.now()),
        seconds: 120,
      },
    ]);
    // A finished job stays finished: a late report changes nothing.
    const late = await report(
      w,
      r.id,
      r.test,
      { status: "in_progress" },
      r.seal,
    );
    expect(await late.json()).toEqual({ cancel: false });
    expect(await runState(w, r.runId)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    expect(await eventTypes(w)).toEqual([
      "runs.requested",
      "jobs.queued",
      "checks.created",
      "jobs.queued",
      "checks.created",
      "jobs.in_progress",
      "runs.in_progress",
      "jobs.in_progress",
      "jobs.completed",
      "checks.completed",
      "jobs.completed",
      "checks.completed",
      "runs.completed",
      "suites.completed",
    ]);
  });

  it("keeps a report's annotations on the job's check run, and refuses a report with a bad one whole", async () => {
    const w = await world();
    const r = await registered(w);
    const error = {
      path: "src/lib.rs",
      startLine: 3,
      endLine: 3,
      startColumn: 5,
      endColumn: 9,
      level: "failure",
      title: "E,1",
      message: "bad thing",
    };
    const ok = await report(
      w,
      r.id,
      r.build,
      {
        status: "in_progress",
        annotations: [
          {
            path: ".github",
            startLine: 1,
            endLine: 1,
            level: "warning",
            message: "no file",
          },
          error,
        ],
      },
      r.seal,
    );
    expect(ok.status, await ok.clone().text()).toBe(200);
    const bad = await report(
      w,
      r.id,
      r.build,
      {
        status: "completed",
        conclusion: "success",
        annotations: [{ ...error, startLine: 0 }],
      },
      r.seal,
    );
    expect(bad.status).toBe(422);
    const stored = await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => ({
        list: CiSql.selectAnnotations(
          state.storage.sql,
          w.repoId,
          r.build,
          0,
          10,
        ),
        job: CiSql.selectCheck(state.storage.sql, w.repoId, r.build),
      }),
    );
    expect(
      stored.list.map((a) => [a.path, a.level, a.startColumn, a.title]),
    ).toEqual([
      [".github", "warning", null, null],
      ["src/lib.rs", "failure", 5, "E,1"],
    ]);
    // The refused report changed nothing: the job still runs.
    expect(stored.job?.status).toBe("in_progress");
  });

  it("takes reports of its own dispatch's jobs only, and tells a cancelled run's runner to stop", async () => {
    const w = await world();
    const r = await registered(w);
    const other = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: "another" },
    });
    expect(
      (await report(w, r.id, r.build, { status: "in_progress" }, other)).status,
    ).toBe(403);
    expect(
      (await report(w, r.id, r.build, { status: "in_progress" }, null)).status,
    ).toBe(401);
    // Another dispatch's claims on its own path reach no job of this run.
    expect(
      (await report(w, "another", r.build, { status: "in_progress" }, other))
        .status,
    ).toBe(403);
    expect(
      (await report(w, r.id, 999_999, { status: "in_progress" }, r.seal))
        .status,
    ).toBe(404);
    // Bodies this deploy can't read.
    for (const bad of [
      { status: "running" },
      { status: "completed", conclusion: "great" },
      {
        status: "in_progress",
        steps: [{ number: 0, name: "x", status: "queued" }],
      },
      { status: "in_progress", startedAt: "yesterday" },
    ])
      expect((await report(w, r.id, r.build, bad, r.seal)).status).toBe(400);
    // Cancel asked: the runner is told to stop, and no claims are handed out.
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql.exec(
          "UPDATE ci_runs SET cancel_requested = 1 WHERE run_id = ?",
          r.runId,
        ),
    );
    expect(
      await (
        await report(w, r.id, r.build, { status: "in_progress" }, r.seal)
      ).json(),
    ).toEqual({
      cancel: true,
    });
    // A superseded attempt: stop, and nothing it says lands.
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql.exec(
          "UPDATE ci_runs SET attempt = 2 WHERE run_id = ?",
          r.runId,
        ),
    );
    expect(
      await (
        await report(
          w,
          r.id,
          r.test,
          { status: "completed", conclusion: "success" },
          r.seal,
        )
      ).json(),
    ).toEqual({ cancel: true });
    const test = await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        CiRunsSql.selectJob(state.storage.sql, w.repoId, r.test),
    );
    expect(test?.status).toBe("queued");
  });
});

/** can()'s answer for the owner writing: what run control is asked with. */
const ownerAnswer: CanAnswer = {
  role: "admin",
  inside: true,
  subject: {
    accountId: OWNER,
    ownerId: null,
    login: null,
    kind: "user",
    chain: [],
    app: null,
  },
  pushes: true,
  withheld: [],
  bypass: null,
  skipped: [],
  countsAs: null,
  on: () => null,
  refs: [],
  paths: pathGate([]),
};

/** Run `fn` over the constructed object's ContextAccess. */
const withAccess = <T>(w: World, fn: (access: Repo.ContextAccess) => T) =>
  runInDurableObject(w.stub, (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    return fn({ context, claims: undefined, iss: undefined });
  });

/** The status an op's HttpError carries, or "ok". */
const statusOf = (fn: () => unknown): number | "ok" => {
  try {
    fn();
    return "ok";
  } catch (e) {
    if (e instanceof HttpError) return e.status;
    throw e;
  }
};

/** Register `jobs` for dispatch `id` as its runner would, with that dispatch's claims. */
async function registerAs(
  w: World,
  id: string,
  jobs: readonly { key: string; name: string; needs?: string[] }[],
  extra: { readonly concurrency?: unknown } = {},
): Promise<Dispatch.Registered> {
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "dispatch", repoId: w.repoId, dispatch: id },
  });
  const made = await w.stub.fetch(
    "https://repo/ci/dispatches/" + id + "/runs",
    {
      method: "POST",
      headers: { authorization: "Bearer " + seal },
      body: JSON.stringify({
        workflowPath: ".github/workflows/ci.yml",
        workflowName: "CI",
        jobs,
        ...extra,
      }),
    },
  );
  expect(made.status, await made.clone().text()).toBe(201);
  return made.json<Dispatch.Registered>();
}

const JOBS = [
  { key: "build", name: "build" },
  { key: "test", name: "test", needs: ["build"] },
  { key: "lint", name: "lint" },
];

describe("a merge queue group's CI", () => {
  const ref = "refs/heads/gh-readonly-queue/main/pr-1-" + A;
  /** The queue's transaction, over the group's ref at B (or gone). */
  const queue = (w: World, at: string | null) =>
    runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) => {
      const { sql } = state.storage;
      state.storage.transactionSync(() => {
        if (at === null) {
          sql.exec("DELETE FROM refs WHERE name = ?", ref);
          CiDispatchOps.groupGone(sql, ref, Date.now());
          return;
        }
        sql.exec("INSERT INTO refs (name, oid) VALUES (?, ?)", ref, at);
        CiDispatchOps.groupBuilt(
          sql,
          { ref, head: at, baseRef: "refs/heads/main", baseSha: A },
          person,
          Date.now(),
        );
      });
    });
  const register = async (w: World, id: string, workflowPath: string) => {
    const seal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: id },
    });
    const made = await w.stub.fetch(
      "https://repo/ci/dispatches/" + id + "/runs",
      {
        method: "POST",
        headers: { authorization: "Bearer " + seal },
        body: JSON.stringify({
          workflowPath,
          workflowName: "CI",
          jobs: [{ key: "build", name: "build" }],
        }),
      },
    );
    return { status: made.status, seal, made };
  };

  it("starts push and merge_group workflows, and once the group is gone nothing of it starts or goes on", async () => {
    const w = await world();
    w.files = [
      { path: ".github/workflows/ci.yml", content: "on: push" },
      { path: ".github/workflows/other.yml", content: "on: push" },
      { path: ".github/workflows/group.yml", content: "on: merge_group" },
      {
        path: ".github/workflows/main.yml",
        content: "on: {push: {branches: [main]}}",
      },
    ];
    await queue(w, B);
    expect(await queued(w)).toHaveLength(1);
    await step(w);
    expect(w.sent.map((d) => [d.event, d.ref, d.sha, d.mergeGroup])).toEqual([
      ["push", ref, B, undefined],
      ["merge_group", ref, B, { baseRef: "refs/heads/main", baseSha: A }],
    ]);
    const runs = () =>
      runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{
            path: string;
            status: string;
            conclusion: string | null;
            cancel: number;
          }>(
            "SELECT f.path, r.status, r.conclusion, r.cancel_requested AS cancel FROM ci_runs r " +
              "JOIN ci_workflows f ON f.workflow_id = r.workflow_id ORDER BY f.path",
          )
          .toArray(),
      );
    expect((await runs()).map((r) => [r.path, r.status])).toEqual([
      [".github/workflows/ci.yml", "queued"],
      [".github/workflows/group.yml", "queued"],
      [".github/workflows/other.yml", "queued"],
    ]);
    const [push, group] = w.sent;
    if (push === undefined || group === undefined) throw new Error("not sent");
    // One of the push's two workflows is registered, and starts, when the group goes.
    const ci = await register(w, push.dispatchId, ".github/workflows/ci.yml");
    expect(ci.status).toBe(201);
    const run = await ci.made.json<Dispatch.Registered>();
    const job = run.jobs[0]?.jobId ?? 0;
    const going = { status: "in_progress" };
    expect(
      await (await report(w, push.dispatchId, job, going, ci.seal)).json(),
    ).toMatchObject({ cancel: false });

    await queue(w, null);
    expect((await rows(w)).map((r) => r.state)).toEqual(["sent", "cancelled"]);
    expect(await runs()).toEqual([
      {
        path: ".github/workflows/ci.yml",
        status: "in_progress",
        conclusion: null,
        cancel: 1,
      },
      ...["group", "other"].map((name) => ({
        path: ".github/workflows/" + name + ".yml",
        status: "completed",
        conclusion: "cancelled",
        cancel: 0,
      })),
    ]);
    expect(
      await (await report(w, push.dispatchId, job, going, ci.seal)).json(),
    ).toEqual({ cancel: true });
    for (const [id, path] of [
      [push.dispatchId, ".github/workflows/other.yml"],
      [group.dispatchId, ".github/workflows/group.yml"],
    ] as const)
      expect((await register(w, id, path)).status, path).toBe(404);
    // The runner reports what it couldn't register: the cancelled workflow gets no failed run.
    const failed = await w.stub.fetch(
      "https://repo/ci/dispatches/" + push.dispatchId + "/failed",
      {
        method: "POST",
        headers: { authorization: "Bearer " + ci.seal },
        body: JSON.stringify({
          workflow: ".github/workflows/other.yml",
          reason: "its group is gone",
        }),
      },
    );
    expect(await failed.json()).toEqual({ failed: 0 });
    expect((await runs()).map((r) => r.conclusion)).toEqual([
      null,
      "cancelled",
      "cancelled",
    ]);
  });

  it("sends no runner for a group that went before it was sent", async () => {
    const w = await world();
    await queue(w, B);
    await queue(w, null);
    await step(w);
    expect(w.sent).toEqual([]);
    expect((await rows(w)).map((r) => r.state)).toEqual([
      "cancelled",
      "cancelled",
    ]);
  });
});

/** A job's state in the run's latest attempt, by key. */
const jobsOf = (w: World, runId: number) =>
  withAccess(w, (access) => {
    const run = CiRunsSql.selectRun(access.context.sql, w.repoId, runId);
    const out: Record<string, readonly [string, string | null]> = {};
    for (const j of CiRunsSql.selectJobs(
      access.context.sql,
      w.repoId,
      runId,
      run?.attempt ?? 1,
      0,
      100,
    ))
      out[j.key ?? ""] = [j.status, j.conclusion];
    return out;
  });

describe("run control", () => {
  it("lets a sent dispatch's claims read its own private repository, and nothing more", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    const id = await withAccess(
      w,
      (a) =>
        a.context.sql
          .exec<{ id: string }>("SELECT dispatch_id AS id FROM ci_dispatches")
          .one().id,
    );
    const as =
      (repoId: number, dispatch: string) =>
      (action: "contents:read" | "contents:write") =>
        runInDurableObject(w.stub, async (instance: RepoDomain) => {
          const context = instance.context;
          if (context === undefined) throw new Error("not constructed");
          try {
            await allows(
              {
                context,
                claims: { kind: "dispatch", repoId, dispatch },
                iss: "repo",
              },
              action,
            );
            return "ok";
          } catch (e) {
            if (e instanceof HttpError) return e.status;
            throw e;
          }
        });
    const own = as(w.repoId, id);
    expect(await own("contents:read")).toBe("ok");
    expect(await own("contents:write")).not.toBe("ok");
    expect(await as(w.repoId + 1, id)("contents:read")).not.toBe("ok");
    expect(await as(w.repoId, "d-unknown")("contents:read")).not.toBe("ok");
    // Its runs finished, within the grace and past it.
    const reg = await registerAs(w, id, JOBS);
    const finish = (at: number) =>
      withAccess(w, (a) =>
        a.context.sql.exec(
          "UPDATE ci_runs SET status = 'completed', conclusion = 'success', updated_at = ? WHERE run_id = ?",
          at,
          reg.runId,
        ),
      );
    await finish(Date.now());
    expect(await own("contents:read")).toBe("ok");
    await finish(Date.now() - CiDispatchSql.DISPATCH_GRACE_MS - 1000);
    expect(await own("contents:read")).not.toBe("ok");
  });

  it("holds a concurrency group: one running, one pending, a newer pending replacing it, cancel-in-progress", async () => {
    const w = await world();
    for (const [ref, at] of [
      ["refs/heads/a", A],
      ["refs/heads/b", B],
      ["refs/heads/c", "c".repeat(40)],
      ["refs/heads/d", "d".repeat(40)],
    ] as const)
      await pushed(w, ref, ZERO, at);
    // One more than a step sends.
    await step(w);
    await step(w);
    const ids = await withAccess(w, (a) =>
      a.context.sql
        .exec<{ id: string }>(
          "SELECT dispatch_id AS id FROM ci_dispatches ORDER BY created_at, rowid",
        )
        .toArray()
        .map((r) => r.id),
    );
    expect(ids).toHaveLength(4);
    const [ia, ib, ic, id] = ids as [string, string, string, string];
    const group = (g: string, cancelInProgress = false) => ({
      concurrency: { group: g, cancelInProgress },
    });
    const ra = await registerAs(w, ia, JOBS, group("deploy"));
    expect(ra.concurrency).toBe("running");
    // The same group, written otherwise: it waits.
    const rb = await registerAs(w, ib, JOBS, group(" Deploy "));
    expect(rb.concurrency).toBe("pending");
    // A newer one waits instead; the older pending ends cancelled, nothing of it run.
    const rc = await registerAs(w, ic, JOBS, group("deploy"));
    expect(rc.concurrency).toBe("pending");
    expect(await runState(w, rb.runId)).toMatchObject({
      status: "completed",
      conclusion: "cancelled",
    });
    const sealOf = (dispatch: string) =>
      testSeal({
        iss: "repo",
        key: TEST_KEYS.repoPrivate,
        sub: { kind: "dispatch", repoId: w.repoId, dispatch },
      });
    const askRun = async (dispatch: string, runId: number) => {
      const r = await w.stub.fetch(
        "https://repo/ci/dispatches/" +
          dispatch +
          "/runs/" +
          String(runId) +
          "/concurrency",
        {
          method: "POST",
          headers: { authorization: "Bearer " + (await sealOf(dispatch)) },
          body: "{}",
        },
      );
      return r.status === 200
        ? (await r.json<{ state: string }>()).state
        : r.status;
    };
    expect(await askRun(ib, rb.runId)).toBe("cancelled");
    expect(await askRun(ic, rc.runId)).toBe("pending");
    // Another dispatch's run: 404.
    expect(await askRun(ia, rc.runId)).toBe(404);
    // A job in the group its own run holds would wait forever: cancelled at once.
    const build = ra.jobs.find((j) => j.key === "build")?.jobId ?? -1;
    const self = await w.stub.fetch(
      "https://repo/ci/dispatches/" +
        ia +
        "/jobs/" +
        String(build) +
        "/concurrency",
      {
        method: "POST",
        headers: { authorization: "Bearer " + (await sealOf(ia)) },
        body: JSON.stringify({ group: "DEPLOY" }),
      },
    );
    expect(await self.json()).toEqual({ state: "cancelled" });
    // The holder finishes: the waiting one runs at its next ask.
    const seal = await sealOf(ia);
    for (const j of ra.jobs)
      await report(
        w,
        ia,
        j.jobId,
        { status: "completed", conclusion: "success" },
        seal,
      );
    expect(await askRun(ic, rc.runId)).toBe("running");
    // Cancel-in-progress: the holder is asked to cancel, the newcomer waits for it.
    const rd = await registerAs(w, id, JOBS, group("deploy", true));
    expect(rd.concurrency).toBe("pending");
    expect((await runState(w, rc.runId))?.cancelRequested).toBe(true);
    // A malformed group is a 400.
    const bad = await w.stub.fetch(
      "https://repo/ci/dispatches/" +
        id +
        "/jobs/" +
        String(rd.jobs[0]?.jobId ?? -1) +
        "/concurrency",
      {
        method: "POST",
        headers: { authorization: "Bearer " + (await sealOf(id)) },
        body: JSON.stringify({ group: "x".repeat(401) }),
      },
    );
    expect(bad.status).toBe(400);
  });

  it("takes a workflow_dispatch at a branch or a tag, never a sha, and sends it like any", async () => {
    const w = await world();
    const T = "c".repeat(40);
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL), ('refs/tags/v1', ?, ?)",
        A,
        "d".repeat(40),
        T,
      );
    });
    const ask = (
      workflow: string,
      ref: string,
      inputs: { readonly [key: string]: string | number | boolean } = {},
    ) =>
      withAccess(w, (a) =>
        statusOf(() =>
          CiControlOps.workflowDispatch(
            a,
            ownerAnswer,
            { workflow, ref, inputs },
            Date.now(),
          ),
        ),
      );
    // A sha, a ref that names nothing, a ref outside branches and tags: 422. No such workflow: 404.
    expect(await ask("ci.yml", A)).toBe(422);
    expect(await ask("ci.yml", "nope")).toBe(422);
    expect(await ask("ci.yml", "refs/pull/1/head")).toBe(422);
    expect(await ask("ci.txt", "main")).toBe(404);
    expect(await ask("12345", "main")).toBe(404);
    const many = Object.fromEntries(
      Array.from({ length: 26 }, (_, i) => ["i" + String(i), "x"]),
    );
    expect(await ask("ci.yml", "main", many)).toBe(422);
    expect(await ask("ci.yml", "main", { big: "x".repeat(65_536) })).toBe(422);
    const taken = await withAccess(w, (a) =>
      CiControlOps.workflowDispatch(
        a,
        ownerAnswer,
        { workflow: "ci.yml", ref: "main", inputs: { who: "ann", loud: true } },
        Date.now(),
      ),
    );
    expect(taken).toMatchObject({
      workflow: ".github/workflows/ci.yml",
      ref: "refs/heads/main",
      sha: A,
    });
    // A tag by its short name: its peeled commit.
    const tag = await withAccess(w, (a) =>
      CiControlOps.workflowDispatch(
        a,
        ownerAnswer,
        { workflow: ".github/workflows/release.yaml", ref: "v1", inputs: {} },
        Date.now(),
      ),
    );
    expect(tag).toMatchObject({ ref: "refs/tags/v1", sha: T });
    await step(w);
    const sent = w.sent.find((d) => d.dispatchId === taken.dispatchId);
    expect(sent).toMatchObject({
      event: "workflow_dispatch",
      sha: A,
      ref: "refs/heads/main",
      workflow: ".github/workflows/ci.yml",
      inputs: { who: "ann", loud: true },
    });
  });

  it("re-runs a finished run's failed jobs as its next attempt, through a dispatch, the rest carried over", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    const first = (await rows(w))[0];
    const id0 = await withAccess(
      w,
      (a) =>
        a.context.sql
          .exec<{ id: string }>("SELECT dispatch_id AS id FROM ci_dispatches")
          .one().id,
    );
    expect(first?.state).toBe("sent");
    const reg = await registerAs(w, id0, JOBS);
    expect(reg.attempt).toBe(1);
    const seal0 = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: id0 },
    });
    const jobId = (key: string, r: Dispatch.Registered) =>
      r.jobs.find((j) => j.key === key)?.jobId ?? -1;
    // Still going: no re-run.
    expect(
      await withAccess(w, (a) =>
        statusOf(() =>
          CiControlOps.rerun(
            a,
            ownerAnswer,
            reg.runId,
            { kind: "all" },
            Date.now(),
          ),
        ),
      ),
    ).toBe(409);
    for (const [key, conclusion] of [
      ["build", "failure"],
      ["test", "skipped"],
      ["lint", "success"],
    ] as const)
      expect(
        (
          await report(
            w,
            id0,
            jobId(key, reg),
            { status: "completed", conclusion },
            seal0,
          )
        ).status,
      ).toBe(200);
    expect((await runState(w, reg.runId))?.conclusion).toBe("failure");
    // Re-run the failed: build, and test, which needs it. Lint keeps its success.
    const asked = await withAccess(w, (a) =>
      CiControlOps.rerun(
        a,
        ownerAnswer,
        reg.runId,
        { kind: "failed" },
        Date.now(),
      ),
    );
    expect(asked.attempt).toBe(2);
    expect((await runState(w, reg.runId))?.dispatch?.state).toBe("pending");
    // One waits at a time.
    expect(
      await withAccess(w, (a) =>
        statusOf(() =>
          CiControlOps.rerun(
            a,
            ownerAnswer,
            reg.runId,
            { kind: "all" },
            Date.now(),
          ),
        ),
      ),
    ).toBe(409);
    await step(w);
    const sent = w.sent.at(-1);
    expect(sent?.dispatchId).toBe(asked.dispatchId);
    expect(sent?.rerun).toEqual({ runId: reg.runId, jobs: ["build"] });
    expect(sent?.workflow).toBe(".github/workflows/ci.yml");
    expect(sent?.sha).toBe(A);
    expect(sent?.actor).toBe("acme");
    const before = (await eventTypes(w)).length;
    const reg2 = await registerAs(w, asked.dispatchId, JOBS);
    expect(reg2).toMatchObject({ runId: reg.runId, attempt: 2 });
    // The attempt is asked for, and its two jobs queued: lint, carried over, isn't.
    expect((await eventTypes(w)).slice(before)).toEqual([
      "runs.requested",
      "jobs.queued",
      "checks.created",
      "jobs.queued",
      "checks.created",
    ]);
    const run2 = await runState(w, reg.runId);
    expect(run2).toMatchObject({
      attempt: 2,
      status: "queued",
      conclusion: null,
      dispatch: null,
    });
    expect(await jobsOf(w, reg.runId)).toEqual({
      build: ["queued", null],
      test: ["queued", null],
      lint: ["completed", "success"],
    });
    // The first attempt's runner is told to stop; the new one's reports land.
    expect(
      await (
        await report(
          w,
          id0,
          jobId("build", reg),
          { status: "in_progress" },
          seal0,
        )
      ).json(),
    ).toEqual({ cancel: true });
    // It reaches none of the next attempt's jobs: no report, no token, no log (main's rule).
    const stale = await report(
      w,
      id0,
      jobId("build", reg2),
      { status: "completed", conclusion: "success" },
      seal0,
    );
    expect(stale.status).toBe(403);
    expect(await jobsOf(w, reg.runId)).toMatchObject({
      build: ["queued", null],
    });
    // Nor its own superseded job's log: 409, so a late runner overwrites nothing.
    const late = await w.stub.fetch(
      "https://repo/ci/dispatches/" +
        id0 +
        "/jobs/" +
        String(jobId("lint", reg)) +
        "/log",
      { method: "POST", headers: { authorization: "Bearer " + seal0 } },
    );
    expect(late.status, await late.clone().text()).toBe(409);
  });

  it("ends a dispatch's claims 15 minutes after its last run completed", async () => {
    const w = await world();
    const r = await registered(w);
    const upload = (seal: string) =>
      w.stub.fetch(
        "https://repo/ci/dispatches/" +
          r.id +
          "/jobs/" +
          String(r.build) +
          "/log",
        { method: "POST", headers: { authorization: "Bearer " + seal } },
      );
    const settle = (ago: number) =>
      withAccess(w, (a) => {
        a.context.sql.exec(
          "UPDATE ci_runs SET status = 'completed', updated_at = ? WHERE run_id = ?",
          Date.now() - ago,
          r.runId,
        );
      });
    // Completed just now: the runner's last uploads still land.
    await settle(60_000);
    expect((await upload(r.seal)).status).toBe(200);
    // Past the grace: every route of the dispatch is refused.
    await settle(16 * 60_000);
    const refused = await upload(r.seal);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("has ended");
  });

  it("re-runs one job and what needs it; cancels a running run and a re-run still waiting", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    const id0 = await withAccess(
      w,
      (a) =>
        a.context.sql
          .exec<{ id: string }>("SELECT dispatch_id AS id FROM ci_dispatches")
          .one().id,
    );
    const reg = await registerAs(w, id0, JOBS);
    const seal0 = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: id0 },
    });
    const jobId = (key: string) =>
      reg.jobs.find((j) => j.key === key)?.jobId ?? -1;
    // Cancel while it runs: marked, and the runner hears it.
    const cancelled = await withAccess(w, (a) =>
      CiControlOps.cancel(a, reg.runId, Date.now()),
    );
    expect(cancelled.cancelRequested).toBe(true);
    expect(
      await (
        await report(w, id0, jobId("build"), { status: "in_progress" }, seal0)
      ).json(),
    ).toEqual({ cancel: true });
    // Its runner stops each job; then the run is done, and a cancel is a 409.
    await withAccess(w, (a) =>
      a.context.sql.exec(
        "UPDATE ci_runs SET status = 'completed', conclusion = 'cancelled' WHERE run_id = ?",
        reg.runId,
      ),
    );
    await withAccess(w, (a) =>
      a.context.sql.exec(
        "UPDATE ci_checks SET status = 'completed', conclusion = 'success' WHERE run_id = ?",
        reg.runId,
      ),
    );
    expect(
      await withAccess(w, (a) =>
        statusOf(() => CiControlOps.cancel(a, reg.runId, Date.now())),
      ),
    ).toBe(409);
    // One job: build, and test, which needs it.
    const asked = await withAccess(w, (a) =>
      CiControlOps.rerun(
        a,
        ownerAnswer,
        reg.runId,
        { kind: "job", jobId: jobId("build") },
        Date.now(),
      ),
    );
    // Cancelled before a runner took it: the dispatch is dropped, the run as it was.
    const dropped = await withAccess(w, (a) =>
      CiControlOps.cancel(a, reg.runId, Date.now()),
    );
    expect(dropped).toMatchObject({ attempt: 1, dispatch: null });
    expect((await rows(w)).map((r) => r.state)).toEqual(["sent", "cancelled"]);
    expect(asked.attempt).toBe(2);
    // A job of no run here, and a run with nothing failed.
    expect(
      await withAccess(w, (a) =>
        statusOf(() =>
          CiControlOps.rerun(
            a,
            ownerAnswer,
            reg.runId,
            { kind: "job", jobId: 999_999 },
            Date.now(),
          ),
        ),
      ),
    ).toBe(404);
    expect(
      await withAccess(w, (a) =>
        statusOf(() =>
          CiControlOps.rerun(
            a,
            ownerAnswer,
            reg.runId,
            { kind: "failed" },
            Date.now(),
          ),
        ),
      ),
    ).toBe(422);
    // As on GitHub, no re-run 30 days after the run was made (403), or while its workflow is off (422).
    const later = Date.now() + 31 * 24 * 60 * 60 * 1000;
    expect(
      await withAccess(w, (a) =>
        statusOf(() =>
          CiControlOps.rerun(a, ownerAnswer, reg.runId, { kind: "all" }, later),
        ),
      ),
    ).toBe(403);
    await withAccess(w, (a) =>
      a.context.sql.exec(
        "UPDATE ci_workflows SET state = 'disabled_manually' WHERE workflow_id = (SELECT workflow_id FROM ci_runs WHERE run_id = ?)",
        reg.runId,
      ),
    );
    expect(
      await withAccess(w, (a) =>
        statusOf(() =>
          CiControlOps.rerun(
            a,
            ownerAnswer,
            reg.runId,
            { kind: "job", jobId: jobId("test") },
            Date.now(),
          ),
        ),
      ),
    ).toBe(422);
    await withAccess(w, (a) =>
      a.context.sql.exec(
        "UPDATE ci_workflows SET state = 'active' WHERE workflow_id = (SELECT workflow_id FROM ci_runs WHERE run_id = ?)",
        reg.runId,
      ),
    );
    // Asked again and registered: only test's dependents and itself run.
    const again = await withAccess(w, (a) =>
      CiControlOps.rerun(
        a,
        ownerAnswer,
        reg.runId,
        { kind: "job", jobId: jobId("test") },
        Date.now(),
      ),
    );
    await step(w);
    expect(w.sent.at(-1)?.rerun).toEqual({ runId: reg.runId, jobs: ["test"] });
    await registerAs(w, again.dispatchId, JOBS);
    expect(await jobsOf(w, reg.runId)).toEqual({
      build: ["completed", "success"],
      test: ["queued", null],
      lint: ["completed", "success"],
    });
  });
});

describe("job logs", () => {
  /** A Repo answer's status, or its HttpError's, for ops called inside the Domain. */
  const failed = async (p: Promise<unknown>): Promise<number | "ok"> => {
    try {
      await p;
      return "ok";
    } catch (e) {
      if (e instanceof HttpError) return e.status;
      throw e;
    }
  };

  it("RepoService takes a job's log whole: grant, the engine's put, and the engine's size recorded", async () => {
    const w = await world();
    const r = await registered(w);
    const puts: { key: string; bytes: number; body: string }[] = [];
    const logPut: LogPut = async (_access, req, log) => {
      const body = await new Response(log).text();
      puts.push({ key: req.key, bytes: req.bytes, body });
      return { key: req.key, bytes: new TextEncoder().encode(body).byteLength };
    };
    const url =
      "https://repo/ci/" +
      String(w.repoId) +
      "/dispatches/" +
      r.id +
      "/jobs/" +
      String(r.build) +
      "/log";
    const upload = (init: RequestInit) =>
      handleRepoService(new Request(url, { method: "POST", ...init }), env, {
        logPut,
      });
    const text = "build ✓\n";
    const sent = new TextEncoder().encode(text);
    // A request built here carries no Content-Length of its own; one through a binding does.
    const res = await upload({
      headers: {
        authorization: "Bearer " + r.seal,
        "content-length": String(sent.byteLength),
      },
      body: sent,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const job = await res.json<{ log: string; logExpiresAt: number | null }>();
    expect(job.log).toBe("stored");
    const key = "ci/r" + String(w.repoId) + "/logs/" + String(r.build);
    expect(puts).toEqual([{ key, bytes: sent.byteLength, body: text }]);

    // Refused before any call: no Content-Length (411), past the cap (413), no claims (401).
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        c.close();
      },
    });
    expect(
      (
        await upload({
          headers: { authorization: "Bearer " + r.seal },
          body: stream,
        })
      ).status,
    ).toBe(411);
    expect(
      (
        await upload({
          headers: {
            authorization: "Bearer " + r.seal,
            "content-length": String(CiLogsOps.LOG_MAX_BYTES + 1),
          },
        })
      ).status,
    ).toBe(413);
    expect((await upload({ body: "x" })).status).toBe(401);
    // A malformed escape in the dispatch's id names no route: 404, not a thrown URIError.
    expect(
      (
        await handleRepoService(
          new Request(
            url.replace("/dispatches/" + r.id, "/dispatches/%E0%A4%A"),
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + r.seal,
                "content-length": "1",
              },
              body: "x",
            },
          ),
          env,
          { logPut },
        )
      ).status,
    ).toBe(404);
    expect(puts).toHaveLength(1);
    // Another dispatch's claims: the Repo refuses the grant, and nothing reaches the engine.
    const other = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: "d-other" },
    });
    expect(
      (
        await upload({
          headers: { authorization: "Bearer " + other, "content-length": "1" },
          body: "x",
        })
      ).status,
    ).toBe(403);
    expect(puts).toHaveLength(1);
  });

  it("RepoService downloads a stored log whole, streamed with its length, to readers only", async () => {
    const w = await world();
    const r = await registered(w);
    const stored = new Map<string, Uint8Array>();
    const logPut: LogPut = async (_access, req, log) => {
      const bytes = new Uint8Array(await new Response(log).arrayBuffer());
      stored.set(req.key, bytes);
      return { key: req.key, bytes: bytes.byteLength };
    };
    const gets: string[] = [];
    const logGet: LogGet = async (_access, req) => {
      gets.push(req.key);
      const bytes = stored.get(req.key);
      if (bytes === undefined)
        throw new HttpError({ status: 404, message: req.key });
      return {
        body: new Response(bytes).body as ReadableStream<Uint8Array>,
        size: bytes.byteLength,
      };
    };
    const ports = { logPut, logGet };
    const download = (authorization: string | null) =>
      handleRepoService(
        new Request(
          "https://repo/ci/" +
            String(w.repoId) +
            "/jobs/" +
            String(r.build) +
            "/log",
          {
            headers: authorization === null ? {} : { authorization },
          },
        ),
        env,
        ports,
      );
    const ownerSeal =
      "Bearer " +
      (await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "user",
          id: OWNER,
          login: "acme",
          owner: null,
          chain: [],
          token: null,
          grantVersion: null,
          credential: { kind: "signed-in" },
          session: null,
        },
      }));
    // No log yet: 404, and the engine isn't asked.
    expect((await download(ownerSeal)).status).toBe(404);
    expect(gets).toEqual([]);
    const text = "step 1\nstep 2 \u2713\n";
    const sent = new TextEncoder().encode(text);
    const up = await handleRepoService(
      new Request(
        "https://repo/ci/" +
          String(w.repoId) +
          "/dispatches/" +
          r.id +
          "/jobs/" +
          String(r.build) +
          "/log",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + r.seal,
            "content-length": String(sent.byteLength),
          },
          body: sent,
        },
      ),
      env,
      ports,
    );
    expect(up.status, await up.clone().text()).toBe(200);
    // The owner gets it whole, with its length; the engine is asked once, for the job's own key.
    const res = await download(ownerSeal);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(sent.byteLength));
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe(text);
    expect(gets).toEqual([
      "ci/r" + String(w.repoId) + "/logs/" + String(r.build),
    ]);
    // A private repository's log isn't anyone's: an anonymous caller is refused before the engine.
    expect((await download(null)).status).not.toBe(200);
    expect(gets).toHaveLength(1);
  });

  it("takes a running job's log in live parts, pages them to readers, and drops them after the whole log", async () => {
    const w = await world();
    const r = await registered(w);
    const post = (path: string, body: unknown) =>
      w.stub.fetch("https://repo/ci/dispatches/" + r.id + "/jobs/" + path, {
        method: "POST",
        headers: { authorization: "Bearer " + r.seal },
        body: JSON.stringify(body),
      });
    const base = "ci/r" + String(w.repoId) + "/logs/" + String(r.build);
    const part = (seq: number): string => base + "/parts/" + String(seq);
    // Each part's grant writes only its own key; the part is counted at once.
    for (const seq of [0, 2, 7]) {
      const res = await post(String(r.build) + "/log/parts/" + String(seq), {});
      expect(res.status, await res.clone().text()).toBe(200);
      const upload = await res.json<{
        key: string;
        scope: { keys: string[] };
        maxBytes: number;
      }>();
      expect(upload).toMatchObject({
        key: part(seq),
        scope: { keys: [part(seq)] },
        maxBytes: CiLogsOps.LOG_PART_MAX_BYTES,
      });
    }
    expect(
      (
        await post(
          String(r.build) + "/log/parts/" + String(CiLogsOps.MAX_LOG_PARTS),
          {},
        )
      ).status,
    ).toBe(422);
    const job = await withAccess(w, (a) =>
      CiRunsSql.selectJob(a.context.sql, w.repoId, r.build),
    );
    expect(job).toMatchObject({ log: "live", logParts: 8 });
    // Parts 0 and 2 landed, 1 didn't: it reads as "", and the page goes on, LIVE_PAGE at most.
    w.logs.set(part(0), new TextEncoder().encode("one\n"));
    w.logs.set(part(2), new TextEncoder().encode("three\n"));
    const calls = w.engineCalls.length;
    const first = await withAccess(w, (a) => CiLogsOps.liveLog(a, r.build, 0));
    expect(first).toEqual({
      jobId: r.build,
      status: job?.status,
      complete: false,
      parts: 8,
      next: CiLogsOps.LIVE_PAGE,
      text: "one\nthree\n",
    });
    const asked = w.engineCalls.slice(calls);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.[0]).toBe("logParts");
    expect(asked[0]?.[1]).toMatchObject({ keys: [0, 1, 2, 3, 4, 5].map(part) });
    const rest = await withAccess(w, (a) =>
      CiLogsOps.liveLog(a, r.build, first.next),
    );
    expect(rest).toMatchObject({ next: 8, complete: false, text: "" });
    // Read to the end: no engine call.
    const before = w.engineCalls.length;
    expect(
      await withAccess(w, (a) => CiLogsOps.liveLog(a, r.build, 8)),
    ).toMatchObject({ next: 8, text: "" });
    expect(w.engineCalls.length).toBe(before);

    // The whole log stored: complete once every part was read, no more parts, and the parts'
    // drop queued for later, so a reader tailing them finishes first.
    const t0 = Date.now();
    w.logs.set(base, new TextEncoder().encode("one\nthree\n"));
    expect(
      (await post(String(r.build) + "/log/stored", { bytes: 10 })).status,
    ).toBe(200);
    expect(
      await withAccess(w, (a) => CiLogsOps.liveLog(a, r.build, 8)),
    ).toMatchObject({ complete: true });
    expect((await post(String(r.build) + "/log/parts/8", {})).status).toBe(409);
    const queued = await withAccess(w, (a) =>
      a.context.sql
        .exec<{ payload: string; scheduled: number }>(
          "SELECT payload, scheduled FROM actor_queue WHERE type = 'ci/drop-parts'",
        )
        .toArray(),
    );
    expect(queued).toHaveLength(1);
    expect(queued[0]?.scheduled).toBeGreaterThanOrEqual(t0 + 10 * 60_000);
    const message = JSON.parse(
      queued[0]?.payload ?? "{}",
    ) as CiLogsOps.DropPartsMessage;
    expect(message).toEqual({
      type: "ci/drop-parts",
      jobId: r.build,
      parts: 8,
    });
    await withAccess(w, (a) => CiLogsOps.dropParts(a.context, message));
    const dropped = w.engineCalls.at(-1);
    expect(dropped?.[0]).toBe("deleteLogs");
    expect(dropped?.[1]).toMatchObject({
      keys: [0, 1, 2, 3, 4, 5, 6, 7].map(part),
    });
    expect(w.logs.has(part(0))).toBe(false);
    expect(w.logs.has(base)).toBe(true);
  });

  it("RepoService takes a live part: the Repo's grant, then the engine's put, at most a MiB", async () => {
    const w = await world();
    const r = await registered(w);
    const puts: { key: string; body: string }[] = [];
    const logPut: LogPut = async (_access, req, log) => {
      const body = await new Response(log).text();
      puts.push({ key: req.key, body });
      return { key: req.key, bytes: body.length };
    };
    const url =
      "https://repo/ci/" +
      String(w.repoId) +
      "/dispatches/" +
      r.id +
      "/jobs/" +
      String(r.build) +
      "/log/parts/";
    const upload = (seq: string, length: number, body?: string) =>
      handleRepoService(
        new Request(url + seq, {
          method: "POST",
          headers: {
            authorization: "Bearer " + r.seal,
            "content-length": String(length),
          },
          ...(body === undefined ? {} : { body }),
        }),
        env,
        { logPut },
      );
    const res = await upload("0", 6, "build\n");
    expect(res.status, await res.clone().text()).toBe(204);
    expect(puts).toEqual([
      {
        key:
          "ci/r" + String(w.repoId) + "/logs/" + String(r.build) + "/parts/0",
        body: "build\n",
      },
    ]);
    expect((await upload("1", CiLogsOps.LOG_PART_MAX_BYTES + 1)).status).toBe(
      413,
    );
    expect((await upload("01", 1, "x")).status).toBe(404);
    expect(puts).toHaveLength(1);
  });

  it("grants the runner its job's one log key, records it stored, and reads it a bounded range at a time", async () => {
    const w = await world();
    const r = await registered(w);
    const post = (path: string, body: unknown, seal: string) =>
      w.stub.fetch("https://repo/ci/dispatches/" + r.id + "/jobs/" + path, {
        method: "POST",
        headers: { authorization: "Bearer " + seal },
        body: JSON.stringify(body),
      });

    // The upload grant: a `log` grant that writes this repository, its scope the job's one key.
    const res = await post(String(r.build) + "/log", {}, r.seal);
    expect(res.status, await res.clone().text()).toBe(200);
    const upload = await res.json<{
      grant: string;
      scope: { read: string[]; keys: string[]; forget: string[] };
      key: string;
      maxBytes: number;
    }>();
    const key = "ci/r" + String(w.repoId) + "/logs/" + String(r.build);
    expect(upload.key).toBe(key);
    expect(upload.scope).toEqual({
      read: ["r" + String(w.repoId)],
      keys: [key],
      forget: [],
    });
    expect(upload.maxBytes).toBe(CiLogsOps.LOG_MAX_BYTES);
    const keys = await importIssuerKeys(
      TEST_KEYS.principalPublic,
      TEST_KEYS.servicePublic,
    );
    const opened = await openClaims(upload.grant, {
      keys,
      self: "engine",
      now: Date.now(),
    });
    expect(opened.claims).toMatchObject({
      kind: "packs",
      purpose: "log",
      repo: "r" + String(w.repoId),
      write: "r" + String(w.repoId),
    });
    // Another dispatch's claims, and a job that isn't, are refused.
    const other = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: "d-other" },
    });
    expect((await post(String(r.build) + "/log", {}, other)).status).toBe(403);
    expect((await post("999999/log", {}, r.seal)).status).toBe(404);

    // No log yet: the job says none, and a read is 404 without asking the engine.
    expect(
      await failed(
        withAccess(w, (a) => CiLogsOps.readLog(a, r.build, 0, Date.now())),
      ),
    ).toBe(404);

    // A log just over one range, a three-byte character across the range's edge.
    const range = CiLogsOps.LOG_RANGE_BYTES;
    const text = "a".repeat(range - 1) + "\u2713end\n";
    const bytes = new TextEncoder().encode(text);
    w.logs.set(key, bytes);
    expect(
      (await post(String(r.build) + "/log/stored", { bytes: -1 }, r.seal))
        .status,
    ).toBe(422);
    const storedRes = await post(
      String(r.build) + "/log/stored",
      { bytes: bytes.byteLength },
      r.seal,
    );
    expect(storedRes.status, await storedRes.clone().text()).toBe(200);
    const job = await storedRes.json<{
      log: string;
      logExpiresAt: number | null;
      updatedAt: number;
    }>();
    expect(job.log).toBe("stored");
    expect(job.logExpiresAt).toBe(job.updatedAt + CiSql.LOG_RETENTION_MS);
    // Stored: no second upload overwrites it (main's {cancel: true}).
    expect((await post(String(r.build) + "/log", {}, r.seal)).status).toBe(409);

    const calls = w.engineCalls.length;
    const first = await withAccess(w, (a) =>
      CiLogsOps.readLog(a, r.build, 0, Date.now()),
    );
    // Cut before the character the range ends inside; the next range starts at it.
    expect(first).toEqual({
      text: "a".repeat(range - 1),
      from: 0,
      next: range - 1,
      size: bytes.byteLength,
    });
    const second = await withAccess(w, (a) =>
      CiLogsOps.readLog(a, r.build, first.next ?? -1, Date.now()),
    );
    expect(second).toMatchObject({ text: "\u2713end\n", next: null });
    expect(first.text + second.text).toBe(text);
    // One engine call a range, each at most LOG_RANGE_BYTES, under a grant that writes nothing.
    const asked = w.engineCalls.slice(calls);
    expect(asked.map(([what]) => what)).toEqual(["logRange", "logRange"]);
    for (const [, call] of asked) {
      const c = call as { granted: { grant: string }; length: number };
      expect(c.length).toBeLessThanOrEqual(range);
      const g = await openClaims(c.granted.grant, {
        keys,
        self: "engine",
        now: Date.now(),
      });
      expect(g.claims).toMatchObject({ purpose: "log", write: null });
    }
    // At the end: nothing more, and no engine call; past it, 416.
    expect(
      await withAccess(w, (a) =>
        CiLogsOps.readLog(a, r.build, bytes.byteLength, Date.now()),
      ),
    ).toEqual({
      text: "",
      from: bytes.byteLength,
      next: null,
      size: bytes.byteLength,
    });
    expect(
      await failed(
        withAccess(w, (a) =>
          CiLogsOps.readLog(a, r.build, bytes.byteLength + 1, Date.now()),
        ),
      ),
    ).toBe(416);
    expect(w.engineCalls.length).toBe(calls + 2);
    // Expired: 410, and the job says so.
    const later = (job.logExpiresAt ?? 0) + 1;
    expect(
      await failed(
        withAccess(w, (a) => CiLogsOps.readLog(a, r.build, 0, later)),
      ),
    ).toBe(410);
    expect(
      CiSql.logOf(job.updatedAt, null, CiSql.LOG_RETENTION_MS, later).log,
    ).toBe("expired");
  });

  it("cuts a range only before a character it ends inside", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const cut = (b: Uint8Array) => CiLogsOps.wholeCharacters(b);
    expect(cut(enc("abc"))).toBe(3);
    expect(cut(enc("ab\u2713"))).toBe(5);
    expect(cut(enc("ab\u2713").slice(0, 4))).toBe(2);
    expect(cut(enc("a\u{1F600}").slice(0, 4))).toBe(1);
    expect(cut(enc("a\u{1F600}"))).toBe(5);
    expect(cut(enc("\u00e9").slice(0, 1))).toBe(1);
  });
});

const registerIn = async (w: World, id: string, jobs: unknown) => {
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "dispatch", repoId: w.repoId, dispatch: id },
  });
  return w.stub.fetch("https://repo/ci/dispatches/" + id + "/runs", {
    method: "POST",
    headers: { authorization: "Bearer " + seal },
    body: JSON.stringify({
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      jobs,
    }),
  });
};

describe("a fork's runs", () => {
  const STRANGER: Repo.Actor = { accountId: 77, ownerId: null };
  const WRITER: Repo.Actor = { accountId: 78, ownerId: null };

  /**
   * A pull from another repository's `fix`, by `author` (an agent with its `chain`, at its grant
   * version `version`), opened: its dispatch sent. Its dispatch id.
   */
  async function forkPull(
    w: World,
    author: Repo.Actor,
    chain: readonly number[] = [],
    version: number | null = null,
  ): Promise<string> {
    await runInDurableObject(
      w.stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        const sql = state.storage.sql;
        state.storage.transactionSync(() => {
          const number = IssuesSql.allocateNumber(sql, "pull", null, 1);
          IssuesSql.insert(sql, {
            repoId: w.repoId,
            number,
            title: "Fix from a fork",
            body: "",
            author,
            isPull: true,
            authorRelation: "none",
            milestone: null,
            createdAt: 1,
          });
          PullsSql.insert(sql, {
            number,
            head: { ref: "refs/heads/fix", oid: B, repoId: w.repoId + 1000 },
            base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
            draft: false,
            maintainerCanModify: false,
            waitingOn: { kind: "reviewers", accounts: [] },
            authorChain: chain,
            topic: null,
            countsAs: null,
          });
          RecordEvent.event(
            context,
            {
              type: "pulls.opened",
              actor: author,
              subject: { kind: "pull", id: String(number) },
              payload: {},
            },
            Date.now(),
          );
        });
      },
    );
    await step(w);
    return withAccess(
      w,
      (a) =>
        a.context.sql
          .exec<{ id: string }>(
            "SELECT dispatch_id AS id FROM ci_dispatches ORDER BY created_at DESC, rowid DESC LIMIT 1",
          )
          .one().id,
    );
  }

  const acting = (actor: Repo.Actor): Issues.Acting => ({
    actor,
    role: "write",
    relation: "collaborator",
    countsAs: null,
    refs: [],
  });

  it("holds a non-writer's run for approval, which the author can't give and a writer's starts read-only", async () => {
    const w = await world();
    w.roles.set(STRANGER.accountId, null);
    const id = await forkPull(w, STRANGER);
    const jobs = [
      { key: "build", name: "build", permissions: { contents: "write" } },
    ];
    // Registered, and held: nothing to start, and the runner hears so.
    const held = await registerIn(w, id, jobs);
    expect(held.status, await held.clone().text()).toBe(201);
    const reg = await held.json<Dispatch.Registered>();
    expect(reg).toMatchObject({ attempt: 1, jobs: [], cancelled: true });
    expect(await runState(w, reg.runId)).toMatchObject({
      status: "completed",
      conclusion: "action_required",
    });
    const stand = await withAccess(w, (a) =>
      CiRunsSql.selectJobs(a.context.sql, w.repoId, reg.runId, 1, 0, 10),
    );
    expect(stand.map((j) => [j.key, j.name, j.conclusion])).toEqual([
      [CiDispatchOps.APPROVAL_JOB, "Approval required", "action_required"],
    ]);
    // The owner is asked.
    const asked = await withAccess(w, (a) =>
      DecisionsSql.selectOpen(a.context.sql, reg.runId, {
        kinds: ["run_approval"],
      }),
    );
    expect(asked.map((d) => d.holder)).toEqual([OWNER]);
    // The same registration again: still held.
    const again = await registerIn(w, id, jobs);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ jobs: [], cancelled: true });
    // A re-run isn't the way in, and the author can't approve their own run.
    await expect(
      withAccess(w, (a) =>
        CiControlOps.rerun(
          a,
          ownerAnswer,
          reg.runId,
          { kind: "all" },
          Date.now(),
        ),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      withAccess(w, (a) =>
        CiControlOps.approve(a, acting(STRANGER), reg.runId, Date.now()),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // The owner approves: recorded, the decision settled, and the next attempt dispatched.
    const approved = await withAccess(w, (a) =>
      CiControlOps.approve(a, acting(person), reg.runId, Date.now()),
    );
    expect(approved).toMatchObject({ runId: reg.runId, attempt: 2 });
    expect(await eventTypes(w)).toEqual(["runs.requested", "runs.approved"]);
    expect(await runState(w, reg.runId)).toMatchObject({
      approved: { by: person },
    });
    expect(
      await withAccess(w, (a) =>
        DecisionsSql.selectOpen(a.context.sql, reg.runId, {
          kinds: ["run_approval"],
        }),
      ),
    ).toEqual([]);
    await expect(
      withAccess(w, (a) =>
        CiControlOps.approve(a, acting(person), reg.runId, Date.now()),
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Sent and registered: attempt 2 runs its jobs, with read-only tokens.
    await step(w);
    const started = await registerIn(w, approved.dispatchId, jobs);
    expect(started.status, await started.clone().text()).toBe(201);
    const run2 = await started.json<Dispatch.Registered>();
    expect(run2.attempt).toBe(2);
    expect(run2.cancelled).toBeUndefined();
    const job = run2.jobs[0];
    if (job === undefined) throw new Error("one job");
    expect(
      await withAccess(w, (a) =>
        CiRunsSql.selectJobPerms(a.context.sql, job.jobId),
      ),
    ).toEqual({ contents: "read" });
  });

  /** Approve run `runId` as `actor`, send its next attempt and register it: the answer, and its job's permissions. */
  const approveAndStart = async (
    w: World,
    runId: number,
    actor: Repo.Actor,
    jobs: unknown,
  ) => {
    const { dispatchId } = await withAccess(w, (a) =>
      CiControlOps.approve(a, acting(actor), runId, Date.now()),
    );
    await step(w);
    return startedWith(w, dispatchId, jobs);
  };

  const startedWith = async (w: World, dispatchId: string, jobs: unknown) => {
    const res = await registerIn(w, dispatchId, jobs);
    const text = await res.text();
    expect(res.status, text).toBe(201);
    const reg = JSON.parse(text) as Dispatch.Registered & {
      readonly secrets?: unknown;
    };
    const job = reg.jobs[0];
    if (job === undefined) throw new Error("one job: " + text);
    const perms = await withAccess(w, (a) =>
      CiRunsSql.selectJobPerms(a.context.sql, job.jobId),
    );
    return { reg, perms, secrets: reg.secrets };
  };

  const withSecret = (w: World) =>
    runInDurableObject(w.stub, async (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      await CiSecretsOps.putSecret(context, "token", { value: "s3cr3t" }, 1);
    });

  const lastDispatch = (w: World) =>
    withAccess(
      w,
      (a) =>
        a.context.sql
          .exec<{ id: string }>(
            "SELECT dispatch_id AS id FROM ci_dispatches ORDER BY created_at DESC, rowid DESC LIMIT 1",
          )
          .one().id,
    );

  it("runs a writer's fork at once, still read-only, and asks no one", async () => {
    const w = await world();
    await withSecret(w);
    w.roles.set(WRITER.accountId, "write");
    const id = await forkPull(w, WRITER);
    const res = await registerIn(w, id, [
      { key: "build", name: "build", permissions: { contents: "write" } },
    ]);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.clone().text()).not.toContain("s3cr3t");
    const reg = await res.json<Dispatch.Registered>();
    expect(reg.cancelled).toBeUndefined();
    const job = reg.jobs[0];
    if (job === undefined) throw new Error("one job");
    expect(
      await withAccess(w, (a) =>
        CiRunsSql.selectJobPerms(a.context.sql, job.jobId),
      ),
    ).toEqual({ contents: "read" });
    expect(
      await withAccess(w, (a) =>
        DecisionsSql.selectOpen(a.context.sql, reg.runId, {
          kinds: ["run_approval"],
        }),
      ),
    ).toEqual([]);
  });

  it("holds a writing agent's fork run when a link of its chain can't write here", async () => {
    const w = await world();
    const agent: Repo.Actor = { accountId: 79, ownerId: WRITER.accountId };
    w.roles.set(agent.accountId, "write");
    w.roles.set(STRANGER.accountId, null);
    const id = await forkPull(w, agent, [agent.accountId, STRANGER.accountId]);
    const res = await registerIn(w, id, [{ key: "build", name: "build" }]);
    expect(res.status, await res.clone().text()).toBe(201);
    // Held, as a stranger's would be: the agent writes here, its chain doesn't.
    expect(await res.json<Dispatch.Registered>()).toMatchObject({
      jobs: [],
      cancelled: true,
    });
  });

  it("runs a writing agent's fork at the grant version it opened the pull with, and holds it once that's stale or unknown", async () => {
    const w = await world();
    const agent: Repo.Actor = { accountId: 80, ownerId: WRITER.accountId };
    w.roles.set(agent.accountId, "write");
    w.versions.set(agent.accountId, 5);
    const held = async (version: number | null): Promise<boolean> => {
      const id = await forkPull(w, agent, [agent.accountId], version);
      const res = await registerIn(w, id, [{ key: "build", name: "build" }]);
      expect(res.status, await res.clone().text()).toBe(201);
      return (await res.json<Dispatch.Registered>()).cancelled === true;
    };
    expect(await held(5)).toBe(false);
    expect(await held(4)).toBe(true);
    expect(await held(null)).toBe(true);
  });

  it("sends the variables as they stand with each dispatch, and a run's secrets only in its registration answer", async () => {
    const w = await world();
    await runInDurableObject(w.stub, async (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      CiSecretsOps.putVariable(
        context,
        undefined,
        { name: "region", value: "eu" },
        1,
      );
      await CiSecretsOps.putSecret(context, "token", { value: "s3cr3t" }, 1);
    });
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    expect(w.sent[0]?.vars).toEqual({ REGION: "eu" });
    expect(JSON.stringify(w.sent[0])).not.toContain("s3cr3t");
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
    const made = await w.stub.fetch(
      "https://repo/ci/dispatches/" + id + "/runs",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + seal,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          jobs: [{ key: "build", name: "build" }],
        }),
      },
    );
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ secrets: { TOKEN: "s3cr3t" } });
  });
});

describe("the dependency cache", () => {
  const V = "c".repeat(64);
  const ownerSeal = async (): Promise<string> =>
    "Bearer " +
    (await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "user",
        id: OWNER,
        login: "acme",
        owner: null,
        chain: [],
        token: null,
        grantVersion: null,
        credential: { kind: "signed-in" },
        session: null,
      },
    }));

  it("reserves against the plan, uploads through RepoService, restores by key or prefix, and deletes", async () => {
    const w = await world();
    const r = await registered(w);
    const base =
      "https://repo/ci/" +
      String(w.repoId) +
      "/dispatches/" +
      r.id +
      "/jobs/" +
      String(r.build) +
      "/caches";
    const door = (
      path: string,
      method: string,
      body?: string,
      headers: Record<string, string> = {},
    ) =>
      handleRepoService(
        new Request(base + path, {
          method,
          headers: { authorization: "Bearer " + r.seal, ...headers },
          ...(body === undefined ? {} : { body }),
        }),
        env,
        {},
      );
    const made = await door(
      "",
      "POST",
      JSON.stringify({ key: "npm-linux-1", version: V, size: 5 }),
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const up = await made.json<{ cacheId: number; uploadId: string }>();
    expect(w.reserves).toEqual([
      { repoId: w.repoId, bytes: 5, use: "cache-entry" },
    ]);
    // A part outside the reservation is refused; the one part is taken.
    const put = (n: number, body: string) =>
      door("/" + String(up.cacheId) + "/parts/" + String(n), "PUT", body, {
        "x-githost-upload-id": up.uploadId,
        "content-length": String(body.length),
      });
    expect((await put(2, "hello")).status).toBe(413);
    const part = await put(1, "hello");
    expect(part.status, await part.clone().text()).toBe(200);
    const { etag } = await part.json<{ etag: string }>();
    const done = await door(
      "/" + String(up.cacheId) + "/complete",
      "POST",
      JSON.stringify({
        uploadId: up.uploadId,
        parts: [{ partNumber: 1, etag }],
      }),
    );
    expect(done.status, await done.clone().text()).toBe(200);
    // Restored by a restore key's prefix, then read whole.
    const found = await door(
      "/lookup",
      "POST",
      JSON.stringify({ keys: ["npm-other", "npm-linux-"], version: V }),
    );
    expect(await found.json()).toMatchObject({
      hit: { id: up.cacheId, key: "npm-linux-1", exact: false, size: 5 },
    });
    const got = await door("/" + String(up.cacheId), "GET");
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("hello");
    // GitHub's side: listed, measured, deleted by key.
    const seal = await ownerSeal();
    const call = (path: string, method = "GET", body?: unknown) =>
      w.stub.fetch("https://repo" + path, {
        method,
        headers: { authorization: seal },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    expect(await (await call("/ci/caches")).json()).toMatchObject({
      totalCount: 1,
      caches: [{ id: up.cacheId, ref: "refs/heads/main", sizeInBytes: 5 }],
    });
    expect(await (await call("/ci/caches/usage")).json()).toEqual({
      activeCachesSizeInBytes: 5,
      activeCachesCount: 1,
    });
    const policy = await call("/ci/caches/policy", "PUT", { bytes: 8 });
    expect(await policy.json()).toEqual({ maxBytes: 8 });
    const del = await call("/ci/caches?key=npm-linux-1", "DELETE");
    expect(await del.json()).toMatchObject({ remaining: 0 });
    expect(await (await call("/ci/caches")).json()).toMatchObject({
      totalCount: 0,
    });
    expect(
      (
        await door(
          "/lookup",
          "POST",
          JSON.stringify({ keys: ["npm-linux-1"], version: V }),
        )
      ).status,
    ).toBe(200);
  });

  it("evicts the oldest entries past the cap, refuses one larger than the cap or the plan, and releases an aborted one", async () => {
    const w = await world();
    const r = await registered(w);
    const seal = await ownerSeal();
    await w.stub.fetch("https://repo/ci/caches/policy", {
      method: "PUT",
      headers: { authorization: seal },
      body: JSON.stringify({ bytes: 10 }),
    });
    const repo = (path: string, body: unknown) =>
      w.stub.fetch(
        "https://repo/ci/dispatches/" +
          r.id +
          "/jobs/" +
          String(r.build) +
          "/caches" +
          path,
        {
          method: "POST",
          headers: { authorization: "Bearer " + r.seal },
          body: JSON.stringify(body),
        },
      );
    const land = async (key: string, size: number): Promise<number> => {
      const res = await repo("", { key, version: V, size });
      expect(res.status, await res.clone().text()).toBe(201);
      const { cacheId } = await res.json<{ cacheId: number }>();
      const path = "/" + String(cacheId);
      expect(
        (await repo(path + "/upload", { uploadId: "u" + key })).status,
      ).toBe(200);
      const done = await repo(path + "/complete", {
        uploadId: "u" + key,
        size,
      });
      expect(done.status, await done.clone().text()).toBe(200);
      return cacheId;
    };
    const first = await land("a", 6);
    await land("b", 3);
    // c needs 4 of 10 with 9 held: a, the least recently used, goes.
    await land("c", 4);
    const listed = await (
      await w.stub.fetch(
        "https://repo/ci/caches?sort=created_at&direction=asc",
        {
          headers: { authorization: seal },
        },
      )
    ).json<Ci.Caches>();
    expect(listed.caches.map((c) => c.key)).toEqual(["b", "c"]);
    expect(listed.caches.some((c) => c.id === first)).toBe(false);
    // Larger than the cap: 413, and the plan's hold released.
    expect((await repo("", { key: "d", version: V, size: 11 })).status).toBe(
      413,
    );
    // The plan refuses: 403 with its message.
    w.reserve = {
      ok: false,
      reason: "over-limit",
      message: "over the plan's storage",
    };
    const refused = await repo("", { key: "e", version: V, size: 1 });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("over the plan's storage");
    w.reserve = { ok: true, reservationId: "res-2" };
    // An aborted upload holds nothing.
    const held = await repo("", { key: "f", version: V, size: 2 });
    const { cacheId } = await held.json<{ cacheId: number }>();
    expect((await repo("/" + String(cacheId) + "/abort", {})).status).toBe(200);
    const usage = await (
      await w.stub.fetch("https://repo/ci/caches/usage", {
        headers: { authorization: seal },
      })
    ).json<Ci.CacheUsage>();
    expect(usage).toEqual({ activeCachesSizeInBytes: 7, activeCachesCount: 2 });
  });
});

describe("artifacts", () => {
  /** The owner's own claims, as a reader of the private repository. */
  const ownerToken = (): Promise<string> =>
    testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "user",
        id: OWNER,
        login: "acme",
        owner: null,
        chain: [],
        token: null,
        grantVersion: null,
        credential: { kind: "signed-in" },
        session: null,
      },
    });

  /** RepoService, on `token`'s claims. */
  const service = (
    w: World,
    method: string,
    path: string,
    token: string | null,
    init: { body?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> =>
    handleRepoService(
      new Request("https://repo/ci/" + String(w.repoId) + path, {
        method,
        headers: {
          ...(token === null ? {} : { authorization: "Bearer " + token }),
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: init.body }),
      }),
      env,
    );

  it("uploads through RepoService as one multipart upload, lists, serves its ZIP, and deletes", async () => {
    const w = await world();
    const r = await registered(w);
    const jobPath =
      "/dispatches/" + r.id + "/jobs/" + String(r.build) + "/artifacts";
    const bytes = "PK\u0003\u0004 an artifact";
    const started = await service(w, "POST", jobPath, r.seal, {
      body: JSON.stringify({
        name: "dist",
        size: bytes.length,
        digest: "",
        overwrite: false,
      }),
    });
    expect(started.status, await started.clone().text()).toBe(201);
    const s = await started.json<{
      artifactId: number;
      uploadId: string;
      partSize: number;
    }>();
    expect(s.partSize).toBe(CiArtifactsOps.ARTIFACT_PART);
    expect(w.reserves).toEqual([
      { repoId: w.repoId, bytes: bytes.length, use: "artifact" },
    ]);
    const at = jobPath + "/" + String(s.artifactId);
    // Another upload id than the artifact's own is refused.
    const wrong = await service(w, "PUT", at + "/parts/1", r.seal, {
      body: bytes,
      headers: {
        "x-githost-upload-id": "not-it",
        "content-length": String(bytes.length),
      },
    });
    expect(wrong.status).toBe(403);
    const part = await service(w, "PUT", at + "/parts/1", r.seal, {
      body: bytes,
      headers: {
        "x-githost-upload-id": s.uploadId,
        "content-length": String(bytes.length),
      },
    });
    expect(part.status, await part.clone().text()).toBe(200);
    const uploaded = await part.json<{ partNumber: number; etag: string }>();
    // Not listed until complete.
    const owner = await ownerToken();
    const list = async () =>
      (
        await w.stub.fetch("https://repo/ci/artifacts?run=" + String(r.runId), {
          headers: { authorization: "Bearer " + owner },
        })
      ).json<{
        total: number;
        artifacts: { artifactId: number; name: string; bytes: number }[];
      }>();
    expect((await list()).total).toBe(0);
    const done = await service(w, "POST", at + "/complete", r.seal, {
      body: JSON.stringify({ uploadId: s.uploadId, parts: [uploaded] }),
    });
    expect(done.status, await done.clone().text()).toBe(200);
    expect(await list()).toMatchObject({
      total: 1,
      artifacts: [
        { artifactId: s.artifactId, name: "dist", bytes: bytes.length },
      ],
    });
    const zip = await service(
      w,
      "GET",
      "/artifacts/" + String(s.artifactId) + "/zip",
      owner,
    );
    expect(zip.status, await zip.clone().text()).toBe(200);
    expect(zip.headers.get("content-length")).toBe(String(bytes.length));
    expect(await zip.text()).toBe(bytes);
    // download-artifact, on the dispatch's claims: its run's list, and the ZIP.
    const runs = await service(
      w,
      "GET",
      "/dispatches/" + r.id + "/runs/" + String(r.runId) + "/artifacts",
      r.seal,
    );
    expect(runs.status, await runs.clone().text()).toBe(200);
    expect(await runs.json()).toEqual({
      artifacts: [
        { id: s.artifactId, name: "dist", size: bytes.length, digest: "" },
      ],
    });
    const runnerZip = await service(
      w,
      "GET",
      "/dispatches/" + r.id + "/artifacts/" + String(s.artifactId) + "/zip",
      r.seal,
    );
    expect(runnerZip.status, await runnerZip.clone().text()).toBe(200);
    expect(await runnerZip.text()).toBe(bytes);
    // Not another run's.
    expect(
      (
        await service(
          w,
          "GET",
          "/dispatches/" +
            r.id +
            "/runs/" +
            String(r.runId + 1000) +
            "/artifacts",
          r.seal,
        )
      ).status,
    ).toBe(403);
    // A stranger can't read a private repository's artifacts.
    expect(
      (
        await service(
          w,
          "GET",
          "/artifacts/" + String(s.artifactId) + "/zip",
          null,
        )
      ).status,
    ).not.toBe(200);
    // Its expiry was queued as it was reserved; past it, it lists as expired and its ZIP is 410.
    const queued = await withAccess(
      w,
      (a) =>
        a.context.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'ci/expire-artifacts'",
          )
          .one().n,
    );
    expect(queued).toBe(1);
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "UPDATE ci_artifacts SET expires_at = 1 WHERE artifact_id = ?",
        s.artifactId,
      );
      // Another, uploaded since, whose expiry the one message covers too: the step queues it.
      const later = Date.now() + 86_400_000;
      a.context.sql.exec(
        "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, state, created_at, " +
          "updated_at, expires_at) SELECT repo_id, run_id, attempt, job_id, 'later', 1, 'uploading', 1, 1, ? " +
          "FROM ci_artifacts WHERE artifact_id = ?",
        later,
        s.artifactId,
      );
      a.context.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'ci/expire-artifacts'",
      );
      expect(CiArtifactsOps.expireArtifacts(a.context, Date.now())).toBe(false);
      expect(
        a.context.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'ci/expire-artifacts'",
          )
          .toArray(),
      ).toEqual([{ scheduled: later }]);
    });
    const expired = await w.stub.fetch(
      "https://repo/ci/artifacts/" + String(s.artifactId),
      {
        headers: { authorization: "Bearer " + owner },
      },
    );
    expect(await expired.json()).toMatchObject({ state: "expired" });
    expect(
      (
        await service(
          w,
          "GET",
          "/artifacts/" + String(s.artifactId) + "/zip",
          owner,
        )
      ).status,
    ).toBe(410);
    const gone = await w.stub.fetch(
      "https://repo/ci/artifacts/" + String(s.artifactId),
      {
        method: "DELETE",
        headers: { authorization: "Bearer " + owner },
      },
    );
    expect(gone.status, await gone.clone().text()).toBe(204);
    expect((await list()).total).toBe(0);
  });

  it("checks the name, the size, the plan, a run's 500 and a name's clash at the start, and a part's size", async () => {
    const w = await world();
    const r = await registered(w);
    const jobPath =
      "/dispatches/" + r.id + "/jobs/" + String(r.build) + "/artifacts";
    const start = (body: unknown) =>
      service(w, "POST", jobPath, r.seal, { body: JSON.stringify(body) });
    expect((await start({ name: "a/b", size: 1 })).status).toBe(400);
    expect((await start({ name: "", size: 1 })).status).toBe(400);
    expect((await start({ name: "ok", size: 0 })).status).toBe(400);
    expect(
      (await start({ name: "ok", size: CiArtifactsOps.MAX_ARTIFACT + 1 }))
        .status,
    ).toBe(400);
    expect(
      (await start({ name: "ok", size: 1, retentionDays: -1 })).status,
    ).toBe(400);
    expect(w.reserves).toHaveLength(0);
    // The owner's plan has no room: 403, and nothing reserved here.
    w.reserve = { ok: false, reason: "over-limit", message: "no room" };
    const full = await start({ name: "ok", size: 1 });
    expect(full.status).toBe(403);
    w.reserve = { ok: true, reservationId: "res-1" };
    const count = () =>
      runInDurableObject(
        w.stub,
        (_i: RepoDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_artifacts")
            .one().n,
      );
    expect(await count()).toBe(0);
    // A ready one by the name: 409 unless overwrite.
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, state, created_at, updated_at, expires_at) VALUES (?, ?, 1, ?, 'dist', 1, 'ready', 0, 0, ?)",
          w.repoId,
          r.runId,
          r.build,
          Date.now() + 86_400_000,
        );
      },
    );
    expect((await start({ name: "dist", size: 1 })).status).toBe(409);
    expect(
      (await start({ name: "dist", size: 1, overwrite: true })).status,
    ).toBe(201);
    // A run holds at most 500.
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        for (let i = 0; i < CiArtifactsOps.MAX_RUN_ARTIFACTS - 2; i++)
          state.storage.sql.exec(
            "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, state, created_at, updated_at, expires_at) VALUES (?, ?, 1, ?, ?, 1, 'uploading', 0, 0, ?)",
            w.repoId,
            r.runId,
            r.build,
            "n" + String(i),
            Date.now() + 86_400_000,
          );
      },
    );
    const over = await start({ name: "one-more", size: 1 });
    expect(over.status, await over.clone().text()).toBe(409);
    expect(await over.text()).toContain("500");
    // A part past ARTIFACT_PART: 413 before any call.
    const big = await service(w, "PUT", jobPath + "/1/parts/1", r.seal, {
      headers: {
        "x-githost-upload-id": "u",
        "content-length": String(CiArtifactsOps.ARTIFACT_PART + 1),
      },
      body: "x",
    });
    expect(big.status).toBe(413);
    const zeroPart = await service(w, "PUT", jobPath + "/1/parts/0", r.seal, {
      headers: { "x-githost-upload-id": "u" },
      body: "x",
    });
    expect(zeroPart.status).toBe(400);
    // A step summary: at most 1 MiB (413 before any call), else noted and stored.
    const summaryPath =
      "/dispatches/" + r.id + "/jobs/" + String(r.build) + "/summary";
    const huge = await service(w, "PUT", summaryPath, r.seal, {
      headers: { "content-length": String(CiArtifactsOps.MAX_SUMMARY + 1) },
      body: "x",
    });
    expect(huge.status).toBe(413);
    const summary = await service(w, "PUT", summaryPath, r.seal, {
      headers: { "content-length": "7" },
      body: "# done\n",
    });
    expect(summary.status, await summary.clone().text()).toBe(201);
    const stored = await env.packs.get(
      "ci/r" + String(w.repoId) + "/summaries/" + String(r.build),
    );
    expect(await stored?.text()).toBe("# done\n");
    // Read back by whoever reads the repository's Actions: the job says it has one, and how long.
    const job = await w.stub.fetch("https://repo/ci/jobs/" + String(r.build), {
      headers: { authorization: "Bearer " + (await ownerToken()) },
    });
    expect(await job.json()).toMatchObject({ summaryBytes: 7 });
    const read = await service(
      w,
      "GET",
      "/jobs/" + String(r.build) + "/summary",
      await ownerToken(),
    );
    expect(read.status, await read.clone().text()).toBe(200);
    expect(read.headers.get("content-type")).toContain("text/markdown");
    expect(await read.text()).toBe("# done\n");
    const none = await service(
      w,
      "GET",
      "/jobs/999999/summary",
      await ownerToken(),
    );
    expect(none.status).toBe(404);
  });
});

/** The dispatch's placeholder runs still waiting for the runner, by workflow path. */
const placeholders = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{ path: string; runId: number }>(
        "SELECT workflow_path AS path, run_id AS runId FROM ci_placeholders ORDER BY workflow_path",
      )
      .toArray(),
  );

/** Every run, as the REST reads it, and whether the kept count of all runs agrees. */
const allRuns = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) => {
    const sql = state.storage.sql;
    const ids = sql
      .exec<{ runId: number }>(
        "SELECT run_id AS runId FROM ci_runs ORDER BY run_id",
      )
      .toArray();
    const counted =
      sql
        .exec<{ n: number }>(
          "SELECT n FROM ci_run_counts WHERE dim = '' AND value = ''",
        )
        .toArray()[0]?.n ?? 0;
    expect(counted).toBe(ids.length);
    return ids.map((r) => CiRunsSql.selectRun(sql, w.repoId, r.runId));
  });

/** What a run's annotations say. */
const why = (w: World, runId: number) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{ message: string }>(
        "SELECT a.message FROM ci_annotations a JOIN ci_checks c ON c.check_id = a.check_id WHERE c.run_id = ?",
        runId,
      )
      .toArray()
      .map((r) => r.message),
  );

const dispatchId = (w: World) =>
  runInDurableObject(
    w.stub,
    (_i: RepoDomain, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ id: string }>("SELECT dispatch_id AS id FROM ci_dispatches")
        .one().id,
  );

describe("a dispatch's runs, queued before any runner takes it", () => {
  const FILES: Dispatch.Workflows["files"] = [
    { path: ".github/workflows/ci.yml", content: "on: push" },
    {
      path: ".github/workflows/docs.yml",
      content: "on:\n  push:\n    paths: ['docs/**']\n",
    },
    {
      path: ".github/workflows/lint.yml",
      content: "name: Lint\non:\n  push:\n    branches: [main]\n",
    },
    { path: ".github/workflows/pr.yml", content: "on: pull_request" },
    {
      path: ".github/workflows/release.yml",
      content: "on:\n  push:\n    tags: ['v*']\n",
    },
  ];

  it("queues a run for each workflow the push starts, the moment it's admitted, waiting while no runner takes it", async () => {
    const w = await world();
    w.files = FILES;
    w.runner = { kind: "retry", error: "the runner answered 503" };
    await pushed(w, "refs/heads/main", ZERO, A);
    const t0 = Date.now();
    await step(w, t0);
    // ci and lint by their `on:`; docs too, its paths filter the runner's to judge.
    expect((await placeholders(w)).map((p) => p.path)).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/docs.yml",
      ".github/workflows/lint.yml",
    ]);
    // Not announced yet: the runner may not start one of them (docs), which then goes unseen.
    expect(await eventTypes(w)).toEqual([]);
    const runs = await allRuns(w);
    expect(runs).toHaveLength(3);
    for (const r of runs)
      expect(r).toMatchObject({
        status: "queued",
        event: "push",
        headOid: A,
        headBranch: "main",
        dispatch: {
          state: "pending",
          tries: 1,
          error: "the runner answered 503",
        },
      });
    expect(runs.map((r) => r?.runNumber)).toEqual([1, 1, 1]);
    // Read once: the next try sends again and reads nothing.
    await step(w, t0 + 15_000);
    expect(w.sent).toHaveLength(2);
    expect(w.engineCalls).toEqual([["workflows", { commit: A }]]);
    expect(await allRuns(w)).toHaveLength(3);
  });

  it("lists every workflow a push to the default branch holds, one that only runs by hand too; another branch's adds none", async () => {
    const w = await world();
    w.files = [
      { path: ".github/workflows/ci.yml", content: "on: push" },
      {
        path: ".github/workflows/deploy.yml",
        content: "name: Deploy\non: workflow_dispatch",
      },
    ];
    const listed = () =>
      runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ path: string; name: string }>(
            "SELECT path, name FROM ci_workflows ORDER BY path",
          )
          .toArray(),
      );
    await pushed(w, "refs/heads/topic", ZERO, A);
    await step(w);
    expect((await listed()).map((x) => x.path)).toEqual([
      ".github/workflows/ci.yml",
    ]);
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    expect(await listed()).toEqual([
      { path: ".github/workflows/ci.yml", name: ".github/workflows/ci.yml" },
      { path: ".github/workflows/deploy.yml", name: "Deploy" },
    ]);
    // Listed, not run.
    expect(await allRuns(w)).toHaveLength(2);
  });

  it("becomes the run the runner registers, keeps its number, and the runner's settled list drops the rest", async () => {
    const w = await world();
    w.files = FILES;
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    const id = await dispatchId(w);
    const held = await placeholders(w);
    const ci = held.find((p) => p.path === ".github/workflows/ci.yml");
    const seal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: id },
    });
    const made = await w.stub.fetch(
      "https://repo/ci/dispatches/" + id + "/runs",
      {
        method: "POST",
        headers: { authorization: "Bearer " + seal },
        body: JSON.stringify({
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          jobs: [{ key: "build", name: "build" }],
        }),
      },
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const run = await made.json<Dispatch.Registered>();
    expect(run.runId).toBe(ci?.runId);
    expect(run.runNumber).toBe(1);
    // The runner starts ci and lint; docs' paths filter missed.
    const settled = (body: unknown, token: string | null = seal) =>
      w.stub.fetch("https://repo/ci/dispatches/" + id + "/settled", {
        method: "POST",
        headers: token === null ? {} : { authorization: "Bearer " + token },
        body: JSON.stringify(body),
      });
    expect((await settled({ workflows: [] }, null)).status).toBe(401);
    expect((await settled({ workflows: "ci.yml" })).status).toBe(400);
    const answer = await settled({
      workflows: [".github/workflows/ci.yml", ".github/workflows/lint.yml"],
    });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ dropped: 1 });
    expect((await placeholders(w)).map((p) => p.path)).toEqual([
      ".github/workflows/lint.yml",
    ]);
    const runs = await allRuns(w);
    expect(runs.map((r) => r?.runId)).toEqual([
      ci?.runId,
      held.find((p) => p.path.endsWith("lint.yml"))?.runId,
    ]);
    // The adopted run has its jobs, and no longer waits.
    expect(runs[0]?.dispatch).toBeNull();
    expect(await jobsOf(w, run.runId)).toEqual({ build: ["queued", null] });
  });

  it("queues a workflow_dispatch's one workflow without reading any files", async () => {
    const w = await world();
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
    });
    w.runner = { kind: "retry", error: "down" };
    await withAccess(w, (a) =>
      CiControlOps.workflowDispatch(
        a,
        ownerAnswer,
        { workflow: "deploy.yml", ref: "main", inputs: {} },
        Date.now(),
      ),
    );
    await step(w);
    expect(w.engineCalls).toEqual([]);
    expect((await placeholders(w)).map((p) => p.path)).toEqual([
      ".github/workflows/deploy.yml",
    ]);
    expect(await allRuns(w)).toMatchObject([
      { event: "workflow_dispatch", status: "queued", dispatch: { tries: 1 } },
    ]);
  });

  it("fails its queued runs when the runner refuses it or none takes it in time", async () => {
    for (const how of ["refused", "horizon"] as const) {
      const w = await world();
      w.runner =
        how === "refused"
          ? { kind: "refused", error: "bad event" }
          : { kind: "retry", error: "down" };
      await pushed(w, "refs/heads/main", ZERO, A);
      const t0 = Date.now();
      await step(w, t0);
      if (how === "horizon")
        await step(w, t0 + CiDispatchOps.DISPATCH_HORIZON_MS + 60 * 60_000);
      expect(await placeholders(w)).toEqual([]);
      expect(await allRuns(w), how).toMatchObject([
        { status: "completed", conclusion: "failure" },
      ]);
      // No runner registered it, yet its webhooks tell the whole story.
      expect(await eventTypes(w), how).toEqual([
        "runs.requested",
        "jobs.queued",
        "checks.created",
        "jobs.completed",
        "checks.completed",
        "runs.completed",
        "suites.completed",
      ]);
    }
  });

  it("starts no runner for a push none of whose workflows start, and frees its place at once", async () => {
    for (const files of [
      [],
      [
        { path: ".github/workflows/pr.yml", content: "on: pull_request" },
        {
          path: ".github/workflows/rel.yml",
          content: "on:\n  push:\n    tags: ['v*']\n",
        },
      ],
    ]) {
      const w = await world();
      w.files = files;
      await pushed(w, "refs/heads/main", ZERO, A);
      const t0 = Date.now();
      await step(w, t0);
      await step(w, t0 + 60_000);
      expect(w.sent).toEqual([]);
      expect(w.engineCalls).toHaveLength(1);
      expect(await allRuns(w)).toEqual([]);
      expect(await eventTypes(w)).toEqual([]);
      const d = await runInDurableObject(
        w.stub,
        (_i: RepoDomain, state: DurableObjectState) => ({
          row: state.storage.sql
            .exec("SELECT state, next_at, error FROM ci_dispatches")
            .one(),
          inFlight: CiDispatchSql.countInFlight(state.storage.sql, 0, 20),
        }),
      );
      expect(d).toEqual({
        row: {
          state: "cancelled",
          next_at: null,
          error: "None of the commit's workflows start on this event",
        },
        inFlight: 0,
      });
    }
  });

  it("still sends a push whose workflow file can't be read, for the runner to say why", async () => {
    const w = await world();
    w.files = [{ path: ".github/workflows/ci.yml", content: "on: [push" }];
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    expect(w.sent).toHaveLength(1);
  });

  it("makes none when the engine can't read the files, and reads again on the next try", async () => {
    const w = await world();
    w.runner = { kind: "retry", error: "down" };
    w.files = null;
    await pushed(w, "refs/heads/main", ZERO, A);
    const t0 = Date.now();
    await step(w, t0);
    expect(await allRuns(w)).toEqual([]);
    // The dispatch itself was still sent.
    expect(w.sent).toHaveLength(1);
    w.files = [{ path: ".github/workflows/ci.yml", content: "on: push" }];
    await step(w, t0 + 15_000);
    expect((await placeholders(w)).map((p) => p.path)).toEqual([
      ".github/workflows/ci.yml",
    ]);
  });
});

describe("a runner that stops answering", () => {
  /** When the dispatch's runner was last heard from, as if `ago` ms before `at`. */
  const silence = (w: World, at: number, ago: number) =>
    runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE ci_dispatch_watch SET seen_at = ?",
        at - ago,
      );
      // The sweep armed when it was heard from moves with it.
      state.storage.sql.exec(
        "UPDATE ci_dispatch_armed SET due = ?",
        at - ago + CiDispatchSql.DISPATCH_GRACE_MS,
      );
    });
  const watched = (w: World) =>
    runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_dispatch_watch")
          .one().n,
    );
  const GRACE = CiDispatchSql.DISPATCH_GRACE_MS;

  it("ends its runs' unfinished jobs failed, saying why, once silent the grace, and not before", async () => {
    const w = await world();
    const { id, seal, runId, build, test } = await registered(w);
    expect(
      (await report(w, id, build, { status: "in_progress" }, seal)).status,
    ).toBe(200);
    const now = Date.now();
    // Heard from within the grace: kept.
    await silence(w, now, GRACE - 60_000);
    await step(w, now);
    expect((await runState(w, runId))?.status).toBe("in_progress");
    // Silent past it: its jobs end failed, the run with them, and the dispatch is failed.
    await silence(w, now, GRACE + 1);
    await step(w, now);
    expect(await runState(w, runId)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    expect(await jobsOf(w, runId)).toEqual({
      build: ["completed", "failure"],
      test: ["completed", "failure"],
    });
    expect(await rows(w)).toMatchObject([{ state: "failed" }]);
    expect((await rows(w))[0]?.error).toMatch(/^The runner stopped answering/);
    const annotations = await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ title: string | null }>(
            "SELECT title FROM ci_annotations WHERE check_id = ?",
            test,
          )
          .toArray(),
    );
    expect(annotations).toEqual([{ title: "The runner stopped answering" }]);
    expect(await watched(w)).toBe(0);
  });

  it("fails the queued runs of a dispatch whose runner took it and never registered them", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    const t0 = Date.now();
    await step(w, t0);
    expect(await rows(w)).toMatchObject([{ state: "sent" }]);
    // The sweep is armed for when its runner will have been silent the grace.
    const [due] = await queued(w);
    expect(due).toBeGreaterThanOrEqual(t0 + GRACE);
    await step(w, (due ?? 0) + 1);
    expect(await allRuns(w)).toMatchObject([
      { status: "completed", conclusion: "failure" },
    ]);
    expect(await placeholders(w)).toEqual([]);
    expect(await rows(w)).toMatchObject([{ state: "failed" }]);
  });

  it("stops watching a dispatch whose runs all finished, leaving it as it was", async () => {
    const w = await world();
    const { id, seal, runId, build, test } = await registered(w);
    for (const job of [build, test])
      expect(
        (
          await report(
            w,
            id,
            job,
            { status: "completed", conclusion: "success" },
            seal,
          )
        ).status,
      ).toBe(200);
    const now = Date.now();
    await silence(w, now, GRACE + 1);
    await step(w, now);
    expect(await runState(w, runId)).toMatchObject({ conclusion: "success" });
    expect(await rows(w)).toMatchObject([{ state: "sent" }]);
    expect(await watched(w)).toBe(0);
  });
});

describe("CI uploads: none left open", () => {
  /** Whether R2 still has the upload open: a part it takes. */
  async function isOpen(key: string, uploadId: string): Promise<boolean> {
    try {
      await env.packs
        .resumeMultipartUpload(key, uploadId)
        .uploadPart(9, "probe");
      return true;
    } catch {
      return false;
    }
  }

  /** The Repo's context, for a receiver the alarm would run. */
  const inRepo = (w: World, f: (c: Repo.Context) => Promise<void>) =>
    runInDurableObject(w.stub, async (instance: RepoDomain) => {
      instance.context = undefined;
      const context = instance.initContext();
      if (context === undefined) throw new Error("no repository");
      await f(context);
    });

  /** When the queued message of `type` naming `field` = `id` is due. */
  const due = (w: World, type: string, field: string, id: number) =>
    runInDurableObject(w.stub, (_: RepoDomain, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = ? AND json_extract(payload, '$.' || ?) = ?",
          type,
          field,
          id,
        )
        .toArray()
        .map((r) => r.scheduled),
    );

  /** RepoService at `path` under the job, on the dispatch's claims. */
  const door = (
    w: World,
    r: { id: string; build: number; seal: string },
    path: string,
    method: string,
    body?: string,
    headers: Record<string, string> = {},
  ) =>
    handleRepoService(
      new Request(
        "https://repo/ci/" +
          String(w.repoId) +
          "/dispatches/" +
          r.id +
          "/jobs/" +
          String(r.build) +
          path,
        {
          method,
          headers: { authorization: "Bearer " + r.seal, ...headers },
          ...(body === undefined ? {} : { body }),
        },
      ),
      env,
    );

  it("caches: served, failed and abandoned, only the served entry is left, and no upload open", async () => {
    const w = await world();
    const r = await registered(w);
    const V = "d".repeat(64);
    const start = async (key: string) => {
      const before = Date.now();
      const res = await door(
        w,
        r,
        "/caches",
        "POST",
        JSON.stringify({ key, version: V, size: 5 }),
      );
      expect(res.status, await res.clone().text()).toBe(201);
      const up = await res.json<{ cacheId: number; uploadId: string }>();
      const [at] = await due(w, "ci/abandon-cache", "cacheId", up.cacheId);
      expect(at).toBeGreaterThanOrEqual(before + CiCachesOps.STALE_UPLOAD_MS);
      return {
        ...up,
        key: "ci/r" + String(w.repoId) + "/caches/" + String(up.cacheId),
      };
    };
    const part = async (c: { cacheId: number; uploadId: string }) => {
      const p = await door(
        w,
        r,
        "/caches/" + String(c.cacheId) + "/parts/1",
        "PUT",
        "hello",
        {
          "x-githost-upload-id": c.uploadId,
          "content-length": "5",
        },
      );
      expect(p.status, await p.clone().text()).toBe(200);
      return (await p.json<{ etag: string }>()).etag;
    };
    const complete = (c: { cacheId: number; uploadId: string }, etag: string) =>
      door(
        w,
        r,
        "/caches/" + String(c.cacheId) + "/complete",
        "POST",
        JSON.stringify({
          uploadId: c.uploadId,
          parts: [{ partNumber: 1, etag }],
        }),
      );

    const served = await start("served");
    expect((await complete(served, await part(served))).status).toBe(200);
    const failed = await start("failed");
    await part(failed);
    expect(
      (await complete(failed, "not-its-etag")).status,
    ).toBeGreaterThanOrEqual(400);
    const abandoned = await start("abandoned");
    expect([
      await isOpen(failed.key, failed.uploadId),
      await isOpen(abandoned.key, abandoned.uploadId),
    ]).toEqual([true, true]);

    // Their ci/abandon-cache messages, as the alarm runs them once they're due.
    await inRepo(w, async (context) => {
      for (const c of [served, failed, abandoned])
        await CiCachesOps.receiveAbandon(
          context,
          { type: "ci/abandon-cache", cacheId: c.cacheId },
          Date.now() + CiCachesOps.STALE_UPLOAD_MS,
        );
    });
    expect([
      await isOpen(failed.key, failed.uploadId),
      await isOpen(abandoned.key, abandoned.uploadId),
    ]).toEqual([false, false]);
    expect(await env.packs.head(served.key)).not.toBeNull();
    expect([
      await env.packs.head(failed.key),
      await env.packs.head(abandoned.key),
    ]).toEqual([null, null]);
    // The served entry is still restorable; the others never were.
    const found = await door(
      w,
      r,
      "/caches/lookup",
      "POST",
      JSON.stringify({ keys: ["served", "failed", "abandoned"], version: V }),
    );
    expect(await found.json()).toMatchObject({ hit: { id: served.cacheId } });
  });

  it("artifacts: served, failed and abandoned, only the served one is left, and no upload open", async () => {
    const w = await world();
    const r = await registered(w);
    const jobPath = "/artifacts";
    const bytes = "PK\u0003\u0004 an artifact";
    const start = async (name: string) => {
      const before = Date.now();
      const res = await door(
        w,
        r,
        jobPath,
        "POST",
        JSON.stringify({
          name,
          size: bytes.length,
          digest: "",
          overwrite: false,
        }),
      );
      expect(res.status, await res.clone().text()).toBe(201);
      const a = await res.json<{ artifactId: number; uploadId: string }>();
      const [at] = await due(
        w,
        "ci/abandon-artifact",
        "artifactId",
        a.artifactId,
      );
      expect(at).toBeGreaterThanOrEqual(before + CiArtifactsOps.ABANDON_MS);
      return { ...a, key: CiArtifactsOps.artifactKey(w.repoId, a.artifactId) };
    };
    const part = async (a: { artifactId: number; uploadId: string }) => {
      const p = await door(
        w,
        r,
        jobPath + "/" + String(a.artifactId) + "/parts/1",
        "PUT",
        bytes,
        {
          "x-githost-upload-id": a.uploadId,
          "content-length": String(bytes.length),
        },
      );
      expect(p.status, await p.clone().text()).toBe(200);
      return p.json<{ partNumber: number; etag: string }>();
    };
    const complete = (
      a: { artifactId: number; uploadId: string },
      parts: unknown,
    ) =>
      door(
        w,
        r,
        jobPath + "/" + String(a.artifactId) + "/complete",
        "POST",
        JSON.stringify({ uploadId: a.uploadId, parts }),
      );

    const served = await start("served");
    expect((await complete(served, [await part(served)])).status).toBe(200);
    const failed = await start("failed");
    await part(failed);
    expect(
      (await complete(failed, [{ partNumber: 1, etag: "not-its-etag" }]))
        .status,
    ).toBeGreaterThanOrEqual(400);
    const abandoned = await start("abandoned");
    expect([
      await isOpen(failed.key, failed.uploadId),
      await isOpen(abandoned.key, abandoned.uploadId),
    ]).toEqual([true, true]);

    await inRepo(w, async (context) => {
      for (const a of [served, failed, abandoned])
        await CiArtifactsOps.receiveAbandon(
          context,
          { type: "ci/abandon-artifact", artifactId: a.artifactId },
          Date.now() + CiArtifactsOps.ABANDON_MS,
        );
    });
    expect([
      await isOpen(failed.key, failed.uploadId),
      await isOpen(abandoned.key, abandoned.uploadId),
    ]).toEqual([false, false]);
    expect(await env.packs.head(served.key)).not.toBeNull();
    expect([
      await env.packs.head(failed.key),
      await env.packs.head(abandoned.key),
    ]).toEqual([null, null]);
  });
});

describe("a workflow that can't run", () => {
  const CI = ".github/workflows/ci.yml";
  const LINT = ".github/workflows/lint.yml";

  /** A push's dispatch, sent, and its runner's POSTs. */
  async function sent(w: World) {
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    return runnerOf(w, await dispatchId(w));
  }
  async function runnerOf(w: World, id: string) {
    const seal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "dispatch", repoId: w.repoId, dispatch: id },
    });
    return (path: string, body: unknown, token: string | null = seal) =>
      w.stub.fetch("https://repo/ci/dispatches/" + id + path, {
        method: "POST",
        headers: token === null ? {} : { authorization: "Bearer " + token },
        body: JSON.stringify(body),
      });
  }
  it("takes the keys and text the runner sends: a matrix's, its own, a long subject", async () => {
    const w = await world();
    const post = await sent(w);
    const made = await post("/runs", {
      workflowPath: CI,
      workflowName: "CI",
      title: "x".repeat(256),
      jobs: [
        { key: "build (linux, 1)", name: "n".repeat(300) },
        { key: "(workflow)", name: "x", needs: ["build (linux, 1)"] },
      ],
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const { runId } = await made.json<Dispatch.Registered>();
    expect((await runState(w, runId))?.title).toHaveLength(255);
    // All of a commit's files together past the engine's caps: the directory's run.
    const big = await post("/runs", {
      workflowPath: ".github/workflows",
      workflowName: ".github/workflows",
      jobs: [{ key: "(workflow)", name: "Invalid workflow file" }],
    });
    expect(big.status).toBe(201);
    for (const key of ["", "(approval)", "k".repeat(1025)])
      expect(
        (
          await post("/runs", {
            workflowPath: LINT,
            workflowName: "Lint",
            jobs: [{ key, name: "x" }],
          })
        ).status,
        key.slice(0, 12),
      ).toBe(400);
  });

  it("ends one workflow's run failed with the runner's reason, the rest untouched, then the dispatch", async () => {
    const w = await world();
    w.files = [
      { path: CI, content: "on: push" },
      { path: LINT, content: "on: push" },
    ];
    const post = await sent(w);
    const held = await placeholders(w);
    expect((await post("/failed", { reason: "x" }, null)).status).toBe(401);
    expect((await post("/failed", { workflow: CI })).status).toBe(400);
    const told = { workflow: CI, reason: "githost answered 400: too many" };
    expect(await (await post("/failed", told)).json()).toEqual({ failed: 1 });
    // A retry ends nothing more.
    expect(await (await post("/failed", told)).json()).toEqual({ failed: 0 });
    const [ci, lint] = held;
    if (ci === undefined || lint === undefined) throw new Error("two runs");
    expect(await runState(w, ci.runId)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    expect(await why(w, ci.runId)).toEqual([told.reason]);
    expect((await runState(w, lint.runId))?.status).toBe("queued");
    expect(await rows(w)).toMatchObject([{ state: "sent" }]);
    // The whole dispatch: what's left ends too, and the dispatch is failed with the reason.
    expect(await (await post("/failed", { reason: "no disk" })).json()).toEqual(
      { failed: 1 },
    );
    expect(await why(w, lint.runId)).toEqual(["no disk"]);
    expect(await rows(w)).toMatchObject([
      { state: "failed", error: "no disk" },
    ]);
    expect(await allRuns(w)).toHaveLength(2);
  });

  it("makes the run when the dispatch had no placeholder for it", async () => {
    const w = await world();
    w.files = null;
    const post = await sent(w);
    expect(await allRuns(w)).toEqual([]);
    await post("/failed", { workflow: CI, reason: "refused" });
    const [run] = await allRuns(w);
    expect(run).toMatchObject({ conclusion: "failure", headOid: A });
    expect(await why(w, run?.runId ?? 0)).toEqual(["refused"]);
  });

  it("says why on a run no runner took, too", async () => {
    const w = await world();
    w.runner = { kind: "refused", error: "bad event" };
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    const [run] = await allRuns(w);
    expect((await why(w, run?.runId ?? 0))[0]).toMatch(/bad event/);
  });

  it("re-runs the whole workflow after one that couldn't start, and never passes jobs that didn't run", async () => {
    const w = await world();
    const post = await sent(w);
    await post("/failed", { workflow: CI, reason: "refused" });
    const runId = (await allRuns(w))[0]?.runId ?? 0;
    const again = async (kind: "failed") => {
      const { dispatchId: id } = await withAccess(w, (a) =>
        CiControlOps.rerun(a, ownerAnswer, runId, { kind }, Date.now()),
      );
      await step(w);
      return runnerOf(w, id);
    };
    const jobs = [{ key: "build", name: "build" }];
    const second = await again("failed");
    const real = await second("/runs", {
      workflowPath: CI,
      workflowName: "CI",
      jobs,
    });
    expect(real.status, await real.clone().text()).toBe(201);
    expect(await jobsOf(w, runId)).toEqual({ build: ["queued", null] });
    const build = (await real.json<Dispatch.Registered>()).jobs[0]?.jobId ?? 0;
    await second("/jobs/" + String(build), {
      status: "completed",
      conclusion: "failure",
    });
    // The failed job re-run where the workflow can't run at all: that failure, not a pass.
    const third = await again("failed");
    await third("/runs", {
      workflowPath: CI,
      workflowName: "CI",
      jobs: [{ key: "(workflow)", name: "No sandbox on this runner" }],
    });
    expect(await jobsOf(w, runId)).toEqual({ "(workflow)": ["queued", null] });
    // A re-run githost refuses: the re-run's dispatch fails, the run as it was.
    await third("/failed", { workflow: CI, reason: "gone" });
    expect((await runState(w, runId))?.conclusion).toBe("failure");
    const fourth = await again("failed");
    await fourth("/failed", { workflow: CI, reason: "refused again" });
    expect(await runState(w, runId)).toMatchObject({
      attempt: 3,
      dispatch: { state: "failed", error: "refused again" },
    });
  });
});

// What runs the default branch's workflows at its last commit: schedule, issues and issue_comment.
describe("the default branch's events", () => {
  const NIGHTLY = ".github/workflows/nightly.yml";
  const TRIAGE = ".github/workflows/triage.yml";
  const nightly = (cron: string) =>
    "name: Nightly\non:\n  schedule:\n    - cron: '" + cron + "'\n";
  const at = (iso: string): number => Date.parse(iso);

  /** A world whose default branch is at `A`, with `files`. */
  async function withFiles(
    files: readonly { path: string; content: string }[],
  ): Promise<World> {
    const w = await world();
    w.files = files;
    await moveMain(w, A);
    return w;
  }

  /** `ref` at `oid` by `by`, and its line in the log, with no event. */
  const setRef = (
    w: World,
    ref: string,
    oid: string,
    by: Repo.Actor | null,
    countsAs: object | null = null,
  ) =>
    withAccess(w, (a) => {
      writeRef(a.context, ref, oid, by, countsAs);
    });

  function writeRef(
    { sql }: Repo.Context,
    ref: string,
    oid: string,
    by: Repo.Actor | null,
    countsAs: object | null = null,
  ): void {
    sql.exec(
      "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
      ref,
      oid,
    );
    sql.exec(
      ref,
      A,
      oid,
      by?.accountId ?? null,
      by?.ownerId ?? null,
      countsAs === null ? null : JSON.stringify(countsAs),
    );
  }

  /** The default branch moved to `oid` by `by`, as a push does. */
  async function moveMain(
    w: World,
    oid: string,
    by: Repo.Actor | null = person,
  ): Promise<void> {
    await setRef(w, "refs/heads/main", oid, by);
    await pushed(w, "refs/heads/main", A, oid, by);
  }

  const C = "c".repeat(40);
  const who = (accountId: number): Repo.Actor => ({ accountId, ownerId: null });

  /** Run the queued ci/learn, ci/trigger and ci/schedule due by `now`, as the alarm would; how many. */
  async function drain(w: World, now: number): Promise<number> {
    return runInDurableObject(w.stub, async (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      let n = 0;
      for (; n < 100; n++) {
        const row = context.sql
          .exec<{ payload: string }>(
            "DELETE FROM actor_queue WHERE messageId = (SELECT messageId FROM actor_queue " +
              "WHERE type IN ('ci/learn', 'ci/trigger', 'ci/schedule') AND scheduled <= ? ORDER BY scheduled, messageId LIMIT 1) RETURNING payload",
            now,
          )
          .toArray()[0];
        if (row === undefined) return n;
        const m = JSON.parse(row.payload) as CiDefaultOps.Message;
        if (m.type === "ci/learn")
          await CiDefaultOps.receiveLearn(context, m, now);
        else if (m.type === "ci/trigger")
          await CiDefaultOps.receiveTrigger(context, m, now);
        else CiDefaultOps.fireDue(context, m, now);
      }
      throw new Error("the queue never ran dry");
    });
  }

  interface Made {
    readonly event: string;
    readonly sha: string;
    readonly ref: string;
    readonly actor: number | null;
    readonly workflows: readonly string[];
    readonly title: string | undefined;
    readonly payload: { readonly [key: string]: unknown };
  }

  /** The dispatches these events made. */
  const made = (w: World): Promise<Made[]> =>
    withAccess(w, (a) =>
      a.context.sql
        .exec<{ body: string; actor: number | null }>(
          "SELECT body, actor_id AS actor FROM ci_dispatches ORDER BY created_at, rowid",
        )
        .toArray()
        .flatMap((r) => {
          const b = JSON.parse(r.body) as Dispatch.Body;
          return b.payload === undefined
            ? []
            : [
                {
                  event: b.event,
                  sha: b.sha,
                  ref: b.ref,
                  actor: r.actor,
                  workflows: b.workflows ?? [],
                  title: b.headTitle,
                  payload: b.payload,
                },
              ];
        }),
    );

  const nextRuns = (w: World) =>
    withAccess(w, (a) =>
      a.context.sql
        .exec<{ path: string; actor: number | null; next: number | null }>(
          "SELECT path, actor_id AS actor, next_at AS next FROM ci_schedules ORDER BY path, cron",
        )
        .toArray()
        .map((r) => ({
          ...r,
          next: r.next === null ? null : new Date(r.next).toISOString(),
        })),
    );

  const stateOf = (w: World, path: string) =>
    withAccess(
      w,
      (a) => CiRunsSql.workflowAt(a.context.sql, w.repoId, path)?.state,
    );

  const set = (w: World, path: string, enabled: boolean, now: number) =>
    withAccess(w, (a) =>
      CiControlOps.enableWorkflow(a, { workflow: path, enabled }, now),
    );

  const acting = (accountId: number): Issues.Acting => ({
    actor: { accountId, ownerId: null },
    relation: "none",
    role: "read",
    refs: [],
    countsAs: null,
  });

  const open = (w: World, title: string, by = 77) =>
    withAccess(
      w,
      (a) =>
        IssuesOps.openIssue(
          a,
          acting(by),
          { create: { title }, mentions: [] },
          Date.now(),
        ).number,
    );

  it("runs a schedule at the default branch's last commit, as who last changed it, with one call a push and none a run", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("30 2 * * *") },
    ]);
    const t0 = at("2031-03-01T00:00:00Z");
    await drain(w, t0);
    expect(w.engineCalls.map(([a]) => a)).toEqual(["workflows"]);
    expect(await nextRuns(w)).toEqual([
      { path: NIGHTLY, actor: OWNER, next: "2031-03-01T02:30:00.000Z" },
    ]);
    // Someone else's push that leaves the schedule alone leaves it theirs.
    await moveMain(w, B, { accountId: 78, ownerId: null });
    await drain(w, t0);
    expect((await nextRuns(w))[0]?.actor).toBe(OWNER);
    expect(await made(w)).toEqual([]);
    const calls = w.engineCalls.length;
    await drain(w, at("2031-03-01T02:30:10Z"));
    expect(await made(w)).toEqual([
      {
        event: "schedule",
        sha: B,
        ref: "refs/heads/main",
        actor: OWNER,
        workflows: [NIGHTLY],
        title: "Nightly",
        payload: { schedule: "30 2 * * *" },
      },
    ]);
    expect(w.engineCalls).toHaveLength(calls);
    // Asleep for a week: one late run, then the next on time.
    await drain(w, at("2031-03-08T12:00:00Z"));
    expect(await made(w)).toHaveLength(2);
    expect((await nextRuns(w))[0]?.next).toBe("2031-03-09T02:30:00.000Z");
    // One clock, however often it was set.
    expect(
      await withAccess(w, (a) =>
        a.context.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'ci/schedule'")
          .toArray(),
      ),
    ).toHaveLength(1);
    // Changed, it's the changer's; gone from the file, it's gone.
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await moveMain(w, A, { accountId: 78, ownerId: null });
    await drain(w, at("2031-03-08T12:00:00Z"));
    expect(await nextRuns(w)).toEqual([
      { path: NIGHTLY, actor: 78, next: "2031-03-09T04:00:00.000Z" },
    ]);
    w.files = [];
    await moveMain(w, B);
    await drain(w, at("2031-03-10T12:00:00Z"));
    expect(await nextRuns(w)).toEqual([]);
    expect(await made(w)).toHaveLength(2);
  });

  it("keeps whom a schedule's pusher counts as, and each of its runs does", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    // An agent nobody gave a role here, which counts as its lead, sets the schedule.
    const agent = { accountId: 2 ** 40 + 78, ownerId: OWNER };
    const lead = { accountId: 2 ** 40 + 77, login: "acme/lead" };
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await setRef(w, "refs/heads/main", B, agent, lead);
    await pushed(w, "refs/heads/main", A, B, agent);
    await drain(w, t0);
    await drain(w, at("2031-03-01T04:00:10Z"));
    const kept = await withAccess(w, (a) => ({
      schedule: a.context.sql
        .exec<{ countsAs: string | null }>(
        )
        .toArray(),
      dispatches: a.context.sql
        .exec<{ countsAs: string | null }>(
        )
        .toArray(),
    }));
    const text = JSON.stringify(lead);
    expect(kept).toEqual({
      schedule: [{ countsAs: text }],
      dispatches: [{ countsAs: text }],
    });
  });

  it("gives each schedule to whoever pushed it, however many pushes wait to be read", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    // 77's schedule, then, before anything is read, 78's unrelated push, or a job's.
    for (const later of [who(78), null, who(JOB_ID)]) {
      const w = await withFiles([]);
      await drain(w, t0);
      w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
      await moveMain(w, B, who(77));
      await moveMain(w, C, later);
      await drain(w, t0);
      expect(await nextRuns(w)).toEqual([
        { path: NIGHTLY, actor: 77, next: "2031-03-01T04:00:00.000Z" },
      ]);
      expect(await allRuns(w)).toEqual([]);
    }
  });

  it("gives a schedule to its own pusher when another push lands while it's being read", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    w.filesAt.set(B, [{ path: NIGHTLY, content: nightly("0 4 * * *") }]);
    w.filesAt.set(C, [
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: nightly("0 5 * * *") },
    ]);
    await moveMain(w, B, who(77));
    w.onCode = (context) => writeRef(context, "refs/heads/main", C, who(78));
    await drain(w, t0);
    expect((await nextRuns(w)).map((s) => [s.path, s.actor])).toEqual([
      [NIGHTLY, 77],
      [TRIAGE, 78],
    ]);
  });

  it("reads one author's pushes in a row once, at the last", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    const calls = w.engineCalls.length;
    for (const oid of [B, C, A, B]) await moveMain(w, oid, who(77));
    await moveMain(w, C, who(78));
    await drain(w, t0);
    expect(
      w.engineCalls
        .slice(calls)
        .map(([, p]) => (p as { readonly commit: string }).commit),
    ).toEqual([B, C]);
  });

  it("never runs a schedule a job pushed, says so once, and runs it when a person changes it", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    for (const job of [null, who(JOB_ID)]) {
      const w = await withFiles([]);
      await drain(w, t0);
      w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
      await moveMain(w, B, job);
      await drain(w, t0);
      const none = [{ path: NIGHTLY, actor: null, next: null }];
      expect(await nextRuns(w)).toEqual(none);
      const [run] = await allRuns(w);
      expect((await why(w, run?.runId ?? 0))[0]).toMatch(/a job pushed it/);
      // Not the next pusher's either, and turning it off and on doesn't start it.
      await moveMain(w, C, who(78));
      await drain(w, t0);
      await set(w, "nightly.yml", false, t0);
      await set(w, "nightly.yml", true, t0);
      await drain(w, at("2031-03-03T00:00:00Z"));
      expect(await nextRuns(w)).toEqual(none);
      expect(await made(w)).toEqual([]);
      expect(await allRuns(w)).toHaveLength(1);
      w.files = [{ path: NIGHTLY, content: nightly("0 5 * * *") }];
      await moveMain(w, A, who(78));
      await drain(w, at("2031-03-03T00:00:00Z"));
      expect(await nextRuns(w)).toEqual([
        { path: NIGHTLY, actor: 78, next: "2031-03-03T05:00:00.000Z" },
      ]);
    }
  });

  it("gives another default branch's schedules to who chose it, and later ones to their pushers", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await drain(w, t0);
    w.filesAt.set(B, [{ path: TRIAGE, content: nightly("0 5 * * *") }]);
    await setRef(w, "refs/heads/dev", B, who(77));
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      context.entity = { ...context.entity, defaultBranch: "dev" };
      context.storage.transactionSync(() =>
        RecordEvent.event(
          context,
          {
            type: "repo.edited",
            actor: who(78),
            subject: { kind: "repo", id: String(w.repoId) },
            payload: { defaultBranchFrom: "main" },
          },
          t0,
        ),
      );
    });
    // Pushed after the switch, before the read: still its pusher's.
    w.filesAt.set(C, [
      { path: TRIAGE, content: nightly("0 5 * * *") },
      { path: NIGHTLY, content: nightly("0 6 * * *") },
    ]);
    await setRef(w, "refs/heads/dev", C, who(79));
    await pushed(w, "refs/heads/dev", B, C, who(79));
    await drain(w, t0);
    expect((await nextRuns(w)).map((s) => [s.path, s.actor])).toEqual([
      [NIGHTLY, 79],
      [TRIAGE, 78],
    ]);
  });

  it("reads a long history it never read only as it stands, as the owner's", async () => {
    const w = await world();
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    for (let i = 0; i < 51; i++)
      await setRef(w, "refs/heads/main", A, who(77 + (i % 2)));
    const calls = w.engineCalls.length;
    await open(w, "It breaks");
    await drain(w, Date.now());
    expect(w.engineCalls).toHaveLength(calls + 1);
    expect((await nextRuns(w))[0]?.actor).toBe(OWNER);
  });

  it("goes on past a push it can't read for 6 hours, its schedules nobody's", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    w.files = null;
    await moveMain(w, B, who(77));
    await moveMain(w, C, who(78));
    for (let m = 0; m <= 366; m += 5) await drain(w, t0 + m * 60_000);
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await drain(w, t0 + 7 * 3600_000);
    expect(await nextRuns(w)).toEqual([
      { path: NIGHTLY, actor: null, next: null },
    ]);
  });

  it("fails a run whose account is gone after a few tries, saying so", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    w.gone.add(OWNER + 1);
    await withAccess(w, (a) => a.context.sql.exec("DELETE FROM ci_dispatches"));
    await pushed(w, "refs/heads/x", A, B, who(OWNER + 1));
    const t0 = Date.now();
    for (let i = 0; i < 4; i++) await step(w, t0 + i * 10 * 60_000);
    expect(await rows(w)).toMatchObject([
      { state: "failed", error: "The account it would run as doesn't exist" },
    ]);
    expect(w.sent).toEqual([]);
  });

  it("keeps sooner and later schedules on one clock, each with its own cron", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: nightly("*/30 * * * *") },
    ]);
    await drain(w, at("2031-03-01T03:00:30Z"));
    for (let m = 1; m <= 180; m++)
      await drain(w, at("2031-03-01T03:00:30Z") + m * 60_000);
    const ran = (await made(w)).map((d) => d.workflows[0]);
    expect(ran.filter((p) => p === TRIAGE)).toHaveLength(6);
    expect(ran.filter((p) => p === NIGHTLY)).toHaveLength(1);
    expect((await made(w)).map((d) => d.payload["schedule"])).toEqual(
      ran.map((p) => (p === TRIAGE ? "*/30 * * * *" : "0 4 * * *")),
    );
  });

  it("shows a schedule it can't read as a failed run that says why, once a commit", async () => {
    const w = await withFiles([{ path: NIGHTLY, content: nightly("@daily") }]);
    await drain(w, Date.now());
    await drain(w, Date.now());
    const [run, ...rest] = await allRuns(w);
    expect(rest).toEqual([]);
    expect(run).toMatchObject({ conclusion: "failure", headOid: A });
    expect((await why(w, run?.runId ?? 0))[0]).toMatch(
      /nightly\.yml: on\.schedule: .*@daily/s,
    );
  });

  it("tries the read again when the engine fails, and then has the schedule", async () => {
    const w = await withFiles([]);
    w.files = null;
    const t0 = at("2031-03-01T00:00:00Z");
    await withAccess(w, (a) =>
      a.context.sql.exec("UPDATE actor_queue SET scheduled = ?", t0),
    );
    await drain(w, t0);
    expect(await nextRuns(w)).toEqual([]);
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    expect(await drain(w, t0 + 14_000)).toBe(0);
    await drain(w, t0 + 15_000);
    expect(await nextRuns(w)).toHaveLength(1);
  });

  it("starts the workflows that listen for an issue's or a comment's event, with GitHub's body", async () => {
    const w = await withFiles([
      {
        path: TRIAGE,
        content: "name: Triage\non:\n  issues:\n    types: [opened]",
      },
      { path: ".github/workflows/all.yml", content: "on: [issues]" },
      { path: ".github/workflows/talk.yml", content: "on: issue_comment" },
      { path: ".github/workflows/ci.yml", content: "on: push" },
    ]);
    await drain(w, Date.now());
    const calls = w.engineCalls.length;
    const number = await open(w, "It breaks");
    await drain(w, Date.now());
    const [opened] = await made(w);
    expect(opened).toMatchObject({
      event: "issues",
      sha: A,
      ref: "refs/heads/main",
      actor: 77,
      workflows: [".github/workflows/all.yml", TRIAGE],
      title: "It breaks",
      payload: {
        action: "opened",
        issue: { number, title: "It breaks", user: { login: "u77" } },
        sender: { login: "u77" },
      },
    });
    await withAccess(w, (a) =>
      IssuesOps.commentOn(
        a,
        acting(78),
        { number, body: "Here too", mentions: [] },
        Date.now(),
      ),
    );
    await drain(w, Date.now());
    expect((await made(w))[1]).toMatchObject({
      event: "issue_comment",
      actor: 78,
      workflows: [".github/workflows/talk.yml"],
      payload: { action: "created", comment: { body: "Here too" } },
    });
    // Nothing read again: what they listen for is known.
    expect(w.engineCalls).toHaveLength(calls);
    // Opened by a job: nothing, as on GitHub.
    await open(w, "From a job", JOB_ID);
    await drain(w, Date.now());
    expect(await made(w)).toHaveLength(2);
  });

  it("starts them for an issue kept as a file, with the file as GitHub's issue", async () => {
    const w = await withFiles([
      {
        path: TRIAGE,
        content: "name: Triage\non:\n  issues:\n    types: [closed]",
      },
    ]);
    await drain(w, Date.now());
    const path = "issues/wrap.md";
    const number = await withAccess(w, (a) => {
      const { sql } = a.context;
      RecordSql.putFile(sql, "record_files", {
        path,
        project: "",
        kind: "issue",
        issue: null,
        title: "Wrap the header",
        front: JSON.stringify({ state: "done" }),
        state: "done",
        body: "# Wrap the header\n\nIt overflows.",
        body_truncated: 0,
        branch: null,
        diverged: 0,
        oid: null,
        added_sha: null,
        added_at: null,
        added_by: null,
        changed_sha: null,
        changed_at: null,
        changed_by: null,
        decided_sha: null,
        decided_at: null,
        decided_by: null,
        known: 1,
        feedback_sha: null,
        feedback_at: null,
        feedback_by: null,
        built_from: A,
        parent: null,
        parent_written: null,
        parent_rel: null,
        parent_top: null,
        changed_keys: null,
      });
      const n = IssuesSql.allocateNumber(sql, "file", path, Date.now());
      // As the record pass raises a push's close of it (record-events.ts), as its pusher's.
      RecordEvent.event(
        a.context,
        {
          type: "issues.closed",
          actor: { accountId: 77, ownerId: null },
          subject: { kind: "issue", id: String(n) },
          payload: {},
        },
        Date.now(),
      );
      return n;
    });
    await drain(w, Date.now());
    expect(await made(w)).toMatchObject([
      {
        event: "issues",
        actor: 77,
        workflows: [TRIAGE],
        title: "Wrap the header",
        payload: {
          action: "closed",
          issue: { number, title: "Wrap the header", state: "closed" },
          sender: { login: "u77" },
        },
      },
    ]);
  });

  it("starts a pull's workflows for any of its types, with GitHub's pull_request body", async () => {
    const LABELS = ".github/workflows/labels.yml";
    const w = await withFiles([
      { path: LABELS, content: "on:\n  pull_request:\n    types: [labeled]" },
      { path: ".github/workflows/ci.yml", content: "on: pull_request" },
    ]);
    await drain(w, Date.now());
    await step(w); // the push
    w.sent.length = 0;
    const number = await withAccess(w, (a) => {
      const { sql } = a.context;
      const n = IssuesSql.allocateNumber(sql, "pull", null, 1);
      IssuesSql.insert(sql, {
        repoId: w.repoId,
        number: n,
        title: "Fix the parser",
        body: "",
        author: { accountId: 77, ownerId: null },
        isPull: true,
        authorRelation: "owner",
        milestone: null,
        createdAt: 1,
      });
      PullsSql.insert(sql, {
        number: n,
        head: { ref: "refs/heads/fix", oid: A, repoId: w.repoId },
        base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
        draft: false,
        maintainerCanModify: true,
        waitingOn: { kind: "reviewers", accounts: [] },
        authorChain: [],
        topic: null,
        countsAs: null,
      });
      a.context.storage.transactionSync(() =>
        RecordEvent.event(
          a.context,
          {
            type: "pulls.labeled",
            actor: { accountId: 78, ownerId: null },
            subject: { kind: "pull", id: String(n) },
            payload: { label: { name: "ready" } },
          },
          Date.now(),
          "writer",
        ),
      );
      return n;
    });
    await drain(w, Date.now());
    await step(w);
    expect(w.sent).toMatchObject([
      {
        event: "pull_request",
        actor: "u78",
        pr: { number, action: "labeled" },
        pullPayload: {
          action: "labeled",
          number,
          label: { name: "ready" },
          pull_request: { number, title: "Fix the parser", merged: false },
          sender: { login: "u78" },
        },
      },
    ]);
    // Never as `payload`, which a runner that predates pullPayload would take as judged, and start all.
    expect(w.sent[0]).not.toHaveProperty("payload");
    // Queued only for the workflow whose types name it: `on: pull_request` is opened, synchronize, reopened.
    expect(
      await withAccess(w, (a) =>
        a.context.sql
          .exec<{ path: string }>(
            "SELECT p.workflow_path AS path FROM ci_placeholders p JOIN ci_dispatches d ON d.dispatch_id = p.dispatch_id " +
              "WHERE json_extract(d.body, '$.event') = 'pull_request' ORDER BY p.workflow_path",
          )
          .toArray()
          .map((r) => r.path),
      ),
    ).toEqual([LABELS]);
  });

  it("gives the runner only the workflows judged here, and shows them queued by name", async () => {
    const w = await withFiles([
      { path: TRIAGE, content: "name: Triage\non: issues" },
      { path: ".github/workflows/ci.yml", content: "on: push" },
    ]);
    await drain(w, Date.now());
    await step(w); // the push
    w.sent.length = 0;
    await open(w, "It breaks");
    await drain(w, Date.now());
    const calls = w.engineCalls.length;
    await step(w);
    expect(w.sent).toMatchObject([
      { event: "issues", actor: "u77", payload: { action: "opened" } },
    ]);
    expect(w.engineCalls).toHaveLength(calls);
    const id = w.sent[0]?.dispatchId ?? "";
    const files = await withAccess(w, (a) =>
      CiDispatchOps.workflows(a.context, { dispatchId: id }),
    );
    expect(files.files.map((f) => f.path)).toEqual([TRIAGE]);
    const run = (await allRuns(w)).find((r) => r?.event === "issues");
    expect(run).toMatchObject({ status: "queued", title: "It breaks" });
  });

  it("gives an issue's run the repository's secrets", async () => {
    const jobs = [{ key: "build", name: "build" }];
    const opened = async () => {
      const w = await withFiles([{ path: TRIAGE, content: "on: issues" }]);
      await runInDurableObject(w.stub, async (instance: RepoDomain) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        await CiSecretsOps.putSecret(context, "token", { value: "s3cr3t" }, 1);
      });
      const now = Date.now();
      await drain(w, now);
      await open(w, "It breaks");
      await drain(w, Date.now());
      await step(w);
      const sent = w.sent.find((d) => d.event === "issues");
      const res = await registerIn(w, sent?.dispatchId ?? "", jobs);
      return {
        w,
        reg: await res.json<
          Dispatch.Registered & { readonly secrets?: unknown }
        >(),
      };
    };
    const ours = await opened();
    expect(ours.reg.cancelled).toBeUndefined();
    expect(ours.reg.secrets).toEqual({ TOKEN: "s3cr3t" });
  });

  it("starts nothing of a disabled workflow: no schedule, event, push, hand or re-run", async () => {
    const ci = ".github/workflows/ci.yml";
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: "on: issues" },
      { path: ci, content: "on: push" },
    ]);
    const t0 = at("2031-03-01T00:00:00Z");
    await drain(w, t0);
    for (const p of ["nightly.yml", TRIAGE, "ci.yml"])
      await set(w, p, false, t0);
    expect(await stateOf(w, ci)).toBe("disabled_manually");
    await drain(w, at("2031-03-02T00:00:00Z"));
    await open(w, "It breaks");
    await drain(w, at("2031-03-02T00:00:00Z"));
    expect(await made(w)).toEqual([]);
    await step(w);
    expect(await allRuns(w)).toEqual([]);
    // Nor is a runner started to find that out.
    expect(w.sent).toEqual([]);
    await expect(
      withAccess(w, (a) =>
        CiControlOps.workflowDispatch(
          a,
          ownerAnswer,
          { workflow: "ci.yml", ref: "main", inputs: {} },
          t0,
        ),
      ),
    ).rejects.toThrow(/disabled/);
    // A push doesn't turn it back on; a person does, and its schedule goes on from now.
    await moveMain(w, B);
    await drain(w, at("2031-03-02T00:00:00Z"));
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_manually");
    await set(w, "nightly.yml", true, at("2031-03-05T12:00:00Z"));
    expect((await nextRuns(w))[0]?.next).toBe("2031-03-06T04:00:00.000Z");
    await drain(w, at("2031-03-06T04:00:00Z"));
    expect(await made(w)).toHaveLength(1);
  });

  it("says which workflows nothing starts, as the default branch's files stand", async () => {
    const release = ".github/workflows/release.yml";
    const w = await withFiles([{ path: release, content: "on: release" }]);
    const of = () =>
      withAccess(w, (a) =>
        CiRunsSql.workflowAt(a.context.sql, a.context.entity.repoId, release),
      );
    await drain(w, Date.now());
    expect(await of()).toMatchObject({
      canStart: false,
      unsupportedEvents: ["release"],
    });
    w.files = [{ path: release, content: "on: [push, release]" }];
    await moveMain(w, B);
    await drain(w, Date.now());
    expect(await of()).toMatchObject({
      canStart: true,
      unsupportedEvents: ["release"],
    });
    // Gone from the branch, there's nothing to say of it.
    w.files = [];
    await moveMain(w, A);
    await drain(w, Date.now());
    expect(await of()).toMatchObject({ canStart: true, unsupportedEvents: [] });
    // Where issues are kept as files, a change to one's file starts them too (record-events.ts).
    w.files = [{ path: release, content: "on: [issues, push]" }];
    await moveMain(w, B);
    await drain(w, Date.now());
    expect(await of()).toMatchObject({ canStart: true, unsupportedEvents: [] });
    await withAccess(w, (a) =>
      RecordSql.putSummary(a.context.sql, true, null, 1, Date.now()),
    );
    expect(await of()).toMatchObject({ canStart: true, unsupportedEvents: [] });
  });

  it("hides a workflow disabled after its runner started from that runner", async () => {
    const ci = ".github/workflows/ci.yml";
    const w = await withFiles([{ path: ci, content: "on: push" }]);
    const now = Date.now();
    await drain(w, now);
    await step(w);
    const dispatchId = w.sent[0]?.dispatchId ?? "";
    const read = async (): Promise<string[]> =>
      (
        await withAccess(w, (a) =>
          CiDispatchOps.workflows(a.context, { dispatchId }),
        )
      ).files.map((f) => f.path);
    expect(await read()).toEqual([ci]);
    await set(w, "ci.yml", false, now);
    expect(await read()).toEqual([]);
  });

  it("disables a public repository's schedules after 60 days without activity, until someone changes or enables them", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      context.entity = { ...context.entity, visibility: "public" };
    });
    const start = Date.now();
    const DAY = 24 * 3600_000;
    await drain(w, start);
    await drain(w, start + 59 * DAY);
    expect(await stateOf(w, NIGHTLY)).toBe("active");
    const ran = (await made(w)).length;
    await drain(w, start + 62 * DAY);
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_inactivity");
    expect(await nextRuns(w)).toMatchObject([{ next: null }]);
    expect(await made(w)).toHaveLength(ran);
    w.files = [{ path: NIGHTLY, content: nightly("0 5 * * *") }];
    await moveMain(w, B);
    await drain(w, start + 62 * DAY);
    expect(await stateOf(w, NIGHTLY)).toBe("active");
    expect((await nextRuns(w))[0]?.next).not.toBeNull();
  });

  it("leaves a fork's schedules disabled, and one added since on", async () => {
    const w = await world();
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await withAccess(w, (a) => {
      CiDefaultOps.forked(a.context.sql, Date.now());
    });
    await setRef(w, "refs/heads/main", A, person);
    await drain(w, Date.now());
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_fork");
    expect(await nextRuns(w)).toMatchObject([{ next: null }]);
    w.files = [
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: nightly("0 6 * * *") },
    ];
    await moveMain(w, B);
    await drain(w, Date.now());
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_fork");
    expect(await stateOf(w, TRIAGE)).toBe("active");
  });

  it("stops the clock while the repository is deleted, and goes on from when it's back", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await drain(w, at("2031-03-01T00:00:00Z"));
    const live = (state: "live" | "deleted") =>
      runInDurableObject(w.stub, (instance: RepoDomain) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        context.entity = { ...context.entity, state };
      });
    await live("deleted");
    await drain(w, at("2031-03-03T00:00:00Z"));
    expect(await made(w)).toEqual([]);
    await live("live");
    await withAccess(w, (a) =>
      a.context.storage.transactionSync(() =>
        RecordEvent.event(
          a.context,
          {
            type: "repo.restored",
            actor: person,
            subject: { kind: "repo", id: String(w.repoId) },
            payload: {},
          },
          at("2031-03-05T12:00:00Z"),
        ),
      ),
    );
    await drain(w, at("2031-03-06T03:59:00Z"));
    expect(await made(w)).toEqual([]);
    await drain(w, at("2031-03-06T04:00:00Z"));
    expect(await made(w)).toHaveLength(1);
  });
});
