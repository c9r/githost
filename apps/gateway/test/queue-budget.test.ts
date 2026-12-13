// The queue consumers' subrequest audit (charter: every invocation makes a small, fixed number of
// subrequests). Each platform consumer gets its worst-case batch, 100 messages, each in a
// different repository, with the most recipients and hooks there can be, and runs under the
// same counting Env as production (src/index.ts: budgeted(env, budget, BINDINGS)). Its count is
// held to a fixed ceiling, so a change that makes it grow with the batch fails here. The table
// is in program projects/platform/notebooks/events.md. CI, collab and search consumers are their
// streams' (ci-gateway's ci/budget-audit pattern); the HTTP routes are plat-api's (tests/api/budget.ts).
import { env, runInDurableObject } from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";
import { Budget, BUDGET, budgeted, runWith } from "../src/budget";
import { BINDINGS, CONSUMERS } from "../src/index";
import { repoStub, tenantStub } from "../src/env";
import type { Env } from "../src/env";
import type { QueueBody, RepoEvent } from "../src/events/emit";
import type { Repo } from "../src/repo";
import { Q, ROUTES } from "../src/events/queue";
import { deliveryConsumer } from "../src/hooks/deliver";
import { MAX_HOOKS, type DeliveryMessage } from "../src/hooks/store";
import type { Delivery } from "../src/events/inbox";

/** Each consumer's ceiling, and why it can't grow. */
const CEILINGS: Record<string, { max: number; why: string }> = {
  [Q.events]: { max: ROUTES.length, why: "one sendBatch per downstream queue" },
  [Q.index]: {
    max: 12,
    why: "4 truncated payloads fetched back + 1 directory query (tenants not carried) + 6 Tenant ingests (the rest retried) + 1 Registry grants",
  },
  [Q.notify]: {
    max: 12,
    why: "1 directory batch (tenants, site admins) + ≤ 6 Tenant readersOf (other tenants' events retried) + ⌈10 events × 50 recipients / 100⌉ sendBatches",
  },
  [Q.notifyDeliver]: { max: 10, why: "1 Inbox call each, 10 per invocation" },
  [Q.hooks]: {
    max: 6,
    why: "1 Repo DO hookTargets per repository, 5 events per invocation + 1 sendBatch",
  },
  [Q.hookDeliveries]: {
    max: 12,
    why: "4 per invocation × (prepare + POST + record)",
  },
};

const A = "a".repeat(40);
const B = "b".repeat(40);
const N = 100;

function message<T>(body: T) {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    body,
    attempts: 1,
    ack() {},
    retry() {},
  };
}
const batchOf = <T>(queue: string, bodies: T[]) =>
  ({
    queue,
    messages: bodies.map(message),
    ackAll() {},
    retryAll() {},
  }) as unknown as MessageBatch<T>;

/** `queue`'s consumer (src/index.ts CONSUMERS); a queue without one fails the test. */
function consumerOf(queue: string) {
  const consumer = CONSUMERS[queue];
  assert(consumer, `${queue}: no consumer`);
  return consumer;
}

/** Run `queue`'s consumer as production does, counting; returns the count. */
async function count<T>(
  queue: string,
  bodies: T[],
  run?: (b: MessageBatch<T>, e: Env, budget: Budget) => Promise<void>,
): Promise<number> {
  const budget = new Budget(1000);
  const e = budgeted(env as unknown as Env, budget, BINDINGS);
  const batch = batchOf(queue, bodies);
  await runWith(budget, () =>
    run
      ? run(batch, e, budget)
      : consumerOf(queue)(batch as unknown as MessageBatch<QueueBody>, e),
  );
  return budget.used;
}

const seen: Record<string, number> = {};
function hold(queue: string, used: number) {
  seen[queue] = used;
  const ceiling = CEILINGS[queue];
  assert(ceiling, `${queue}: no ceiling`);
  expect(ceiling.max).toBeLessThanOrEqual(BUDGET);
  expect(
    used,
    `${queue}: ${used} subrequests, ceiling ${ceiling.max} (${ceiling.why})`,
  ).toBeLessThanOrEqual(ceiling.max);
}

/** The qa repositories' tenant (stamped on their envelopes, as Repo DOs do). */
const QA = 880_000;
/** The qa repositories made in their tenants (public, seq 1 applied), so no event waits and every participant reads. */
async function made(tenantOf: (i: number) => number, n = N) {
  const by = new Map<number, QueueBody[]>();
  for (let i = 0; i < n; i++) {
    const t = tenantOf(i);
    by.set(t, [
      ...(by.get(t) ?? []),
      ev(i, {
        seq: 1,
        type: "repository",
        action: "created",
        payload: { collaborators: [] },
        repo: {
          id: 900_000 + i,
          full_name: `qa-org/r${i}`,
          visibility: "public",
          tenant: t,
        },
      }) as unknown as QueueBody,
    ]);
  }
  for (const [t, bodies] of by)
    await tenantStub(env as unknown as Env, t).ingest(t, bodies);
}

const participants = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    login: `qa-p${i}`,
    reason: "mention",
  }));
function ev(i: number, over: Partial<RepoEvent> = {}): RepoEvent {
  return {
    seq: 2,
    id: `qa${i}:2`,
    repo: {
      id: 900_000 + i,
      full_name: `qa-org/r${i}`,
      visibility: "public",
      tenant: QA,
    },
    type: "push",
    action: null,
    actor: { id: 1, login: "qa-actor", type: "Bot", kind: "agent" },
    at: new Date().toISOString(),
    // Every route wants it: a push to the default branch naming outgoing fork pulls, with participants.
    payload: {
      ref: "refs/heads/main",
      before: A,
      after: B,
      default_branch: "main",
      outgoing_pulls: [{ number: 1 }],
    },
    notify: {
      subject: { type: "PullRequest", number: 1, title: "qa" },
      participants: participants(60),
    },
    ...over,
  } as unknown as RepoEvent;
}

describe("queue consumers: worst-case subrequests per invocation, held to fixed ceilings", () => {
  it("router (events): 100 events every route wants, in 100 repositories", async () => {
    hold(
      Q.events,
      await count(
        Q.events,
        Array.from({ length: N }, (_, i) => ev(i)),
      ),
    );
  });

  it("index: 100 events in 100 tenants, many truncated, some without a tenant, the rest granting collaborators", async () => {
    const bodies = Array.from({ length: N }, (_, i) =>
      i < 20
        ? ev(i, {
            type: "issues",
            action: "opened",
            payload: { truncated: true },
          })
        : i < 40
          ? ev(i, {
              seq: 1,
              type: "repository",
              action: "created",
              payload: { collaborators: [] },
            })
          : ev(i, {
              seq: 1,
              type: "repository",
              action: "created",
              repo: {
                id: 900_000 + i,
                full_name: `qa-org/r${i}`,
                visibility: "public",
                tenant: 700_000 + i,
              },
              payload: {
                collaborators: [
                  { login: `qa-c${i}`, role: "write", refs: null },
                ],
              },
            }),
    );
    hold(Q.index, await count(Q.index, bodies));
  });

  it("notify: 100 events in 100 tenants with 60 participants each, every one a reader (public repositories)", async () => {
    await made((i) => QA + 1 + i, 10);
    hold(
      Q.notify,
      await count(
        Q.notify,
        Array.from({ length: N }, (_, i) =>
          ev(i, {
            repo: {
              id: 900_000 + i,
              full_name: `qa-org/r${i}`,
              visibility: "public",
              tenant: QA + 1 + i,
            },
          }),
        ),
      ),
    );
  });

  it("notify-deliver: 100 deliveries to 100 inboxes", async () => {
    const d = (i: number): Delivery =>
      ({
        login: `qa-p${i}`,
        event: `qa${i}:2`,
        repo: {
          id: 900_000 + i,
          full_name: `qa-org/r${i}`,
          visibility: "public",
        },
        subject: { type: "PullRequest", number: 1, title: "qa" },
        reason: "mention",
        actor: { login: "qa-actor", type: "Bot" },
        at: Date.now(),
      }) as unknown as Delivery;
    hold(
      Q.notifyDeliver,
      await count(
        Q.notifyDeliver,
        Array.from({ length: N }, (_, i) => d(i)),
      ),
    );
  });

  it("hooks: 100 events in 100 repositories, each with the most hooks a repository can have", async () => {
    for (let i = 0; i < 5; i++) {
      const repo = `qa-org/r${i}`;
      for (let h = 0; h < MAX_HOOKS; h++)
        await repoStub(env as unknown as Env, repo).createHook(repo, {
          name: "web",
          active: true,
          events: ["*"],
          config: {
            url: `http://hooks.test/${i}/${h}`,
            content_type: "json",
            insecure_ssl: "0",
            secret: null,
          },
        });
    }
    hold(
      Q.hooks,
      await count(
        Q.hooks,
        Array.from({ length: N }, (_, i) => ev(i)),
      ),
    );
  });

  it("hook-deliveries: 100 deliveries that each send and record", async () => {
    const res = await (
      await import("cloudflare:test")
    ).SELF.fetch("http://localhost/api/repos", {
      method: "POST",
      headers: {
        authorization: "Bearer test-admin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "qa-hd", writers: [] }),
    });
    expect(res.status).toBeLessThan(300);
    const stub = repoStub(env as unknown as Env, "acceptance/qa-hd");
    await stub.update(
      { repo: "qa-hd", name: "pusher", kind: "agent" },
      [{ ref: "refs/heads/main", old: "0".repeat(40), new: A }],
      false,
    );
    const h = (await stub.createHook("acceptance/qa-hd", {
      name: "web",
      active: true,
      events: ["push"],
      config: {
        url: "http://hooks.test/hd",
        content_type: "json",
        insecure_ssl: "0",
        secret: "s",
      },
    })) as { id: number };
    const first = await runInDurableObject(stub, (r: Repo) => r.event(1));
    assert(first, "the push emitted no event 1");
    const seq = first.type === "push" ? 1 : 2;
    const msgs: DeliveryMessage[] = Array.from({ length: N }, (_, i) => ({
      repo: "acceptance/qa-hd",
      hook: h.id,
      seq,
      event: "push",
      action: null,
      guid: crypto.randomUUID() + String(i).slice(0, 0),
    }));
    // The POST is counted as production's global fetch is (src/budget.ts patches it).
    const used = await count(Q.hookDeliveries, msgs, (b, e, budget) =>
      deliveryConsumer(b, e, (async () => {
        budget.spend("fetch hook");
        return new Response("ok");
      }) as typeof fetch),
    );
    hold(Q.hookDeliveries, used);
  });

  it("past the caps nothing is lost: a 100-message batch is retried, never acked, until all of it is delivered", async () => {
    // Drain: run the consumer on the batch, then again on whatever it retried, until nothing is.
    async function drain<T>(
      queue: string,
      bodies: T[],
      binding: string,
    ): Promise<{ sent: unknown[]; runs: number }> {
      const sent: unknown[] = [];
      let left = bodies;
      let runs = 0;
      while (left.length) {
        if (++runs > 100) throw new Error(`${queue}: never drains`);
        const retried: T[] = [];
        const acked: T[] = [];
        const batch = {
          queue,
          messages: left.map((body) => ({
            id: crypto.randomUUID(),
            timestamp: new Date(),
            body,
            attempts: 99,
            ack: () => acked.push(body),
            retry: () => retried.push(body),
          })),
          ackAll() {},
          retryAll() {},
        } as unknown as MessageBatch<QueueBody>;
        const e = {
          ...(env as unknown as Env),
          [binding]: {
            sendBatch: async (ms: { body: unknown }[]) =>
              void sent.push(...ms.map((m) => m.body)),
            send: async () => {},
          },
        };
        await consumerOf(queue)(batch, e as unknown as Env);
        expect(acked).toEqual([]);
        left = retried;
      }
      return { sent, runs };
    }
    // Its own setup (storage may be per test): public repositories in their tenant, MAX_HOOKS hooks
    // in each of the 5 the hook events go to (a full repository refuses more: harmless).
    await made(() => QA);
    for (let i = 0; i < 5; i++)
      for (let k = 0; k < MAX_HOOKS; k++)
        await repoStub(env as unknown as Env, `qa-org/r${i}`).createHook(
          `qa-org/r${i}`,
          {
            name: "web",
            active: true,
            events: ["*"],
            config: {
              url: `http://hooks.test/${i}/${k}`,
              content_type: "json",
              insecure_ssl: "0",
              secret: null,
            },
          },
        );
    // notify: 100 events × 50 readers each = 5000 deliveries, 10 events a run.
    const n = await drain(
      Q.notify,
      Array.from({ length: N }, (_, i) => ev(i)),
      "NOTIFY_DELIVER",
    );
    expect(n.runs).toBe(N / 10);
    expect(
      new Set(
        (n.sent as { login: string; event: string }[]).map(
          (d) => `${d.event} ${d.login}`,
        ),
      ).size,
    ).toBe(N * 50);
    // hooks: 100 events in the 5 repositories with MAX_HOOKS hooks = 2000 deliveries, 5 events a run.
    const h = await drain(
      Q.hooks,
      Array.from({ length: N }, (_, i) =>
        ev(i % 5, { seq: 100 + i, id: `qa-h${i}` }),
      ),
      "HOOK_DELIVERIES",
    );
    expect(h.runs).toBe(N / 5);
    expect(
      new Set((h.sent as DeliveryMessage[]).map((d) => `${d.seq} ${d.hook}`))
        .size,
    ).toBe(N * MAX_HOOKS);
  });

  it("every platform consumer is audited, and the table is current", () => {
    expect(Object.keys(seen).sort()).toEqual(Object.keys(CEILINGS).sort());
    console.log(
      [
        "queue | worst case | ceiling | why",
        ...Object.entries(CEILINGS).map(
          ([q, c]) => `${q} | ${seen[q]} | ${c.max} | ${c.why}`,
        ),
      ].join("\n"),
    );
  });
});
