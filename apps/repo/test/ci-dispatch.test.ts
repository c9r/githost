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
import * as RecordEvent from "../src/events/record.ts";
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
      engine: noEngine,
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
          CiDispatchOps.record(context, event, 1);
          CiDispatchOps.record(context, event, 2);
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
