// The queue consumers' subrequest audit (charter: every invocation makes a small, fixed number of
// subrequests). Each platform consumer gets a batch past its configured size (BATCHES in
// src/index.ts), 100 messages, each in a
// different repository, with the most recipients and hooks there can be, and runs under the
// same counting Env as production (src/index.ts: budgeted(env, budget, BINDINGS)). Its count is
// held to a fixed ceiling, so a change that makes it grow with the batch fails here. The table
// is in program projects/platform/notebooks/events.md. CI, collab and search consumers are their
// streams' (ci-gateway's ci/budget-audit pattern); the HTTP routes are plat-api's (tests/api/budget.ts).
import { constructed } from "./construct";
import type { MessageBatch } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";
import { Budget, BUDGET, budgeted, runWith } from "../src/budget";
import { BINDINGS, CONSUMERS } from "../src/index";
import { repoStub, tenantStub } from "../src/env";
import type { Env } from "../src/env";
import type {
  NotifyMessage,
  NotifySpec,
  QueueBody,
  RepoEvent,
} from "../src/events/emit";
import type { Involved } from "../src/search/involve";
import type { Repo } from "../src/repo";
import { Q, ROUTES } from "../src/events/queue";
import { MAX_SENDS, NOTIFY_EVENTS, PER_EVENT } from "../src/events/notify";
import { TEAM_MEMBERS } from "../src/events/feed";
import { deliveryConsumer, HOOK_EVENTS } from "../src/hooks/deliver";
import { MAX_HOOKS, type DeliveryMessage } from "../src/hooks/store";
import type { Delivery } from "../src/events/inbox";
import { batchOf, fakeBatch, fakeMessage } from "./batch";
import { envWith } from "./env-with";

/** Each consumer's ceiling, and why it can't grow. */
const CEILINGS: Record<string, { max: number; why: string }> = {
  [Q.events]: {
    max: 2 * ROUTES.length,
    why: "≤ 2 sendBatches per downstream queue (ROUTER_BATCH events of ≤ 120 KB)",
  },
  [Q.index]: {
    max: 15,
    why: "6 truncated payloads fetched back + 1 directory query (tenants not carried) + 7 Tenant ingests + 1 directory write",
  },
  [Q.notify]: {
    max: 12,
    why: "1 directory batch (tenants, site admins) + ≤ 6 Tenant readersOf (one per event of a batch) + ≤ MAX_SENDS (4) sendBatches + 1 sendBatch of the events delivered in part (resume_after)",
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

/** What the consumers call of a delivery queue (method syntax: a real Queue satisfies it). */
type DeliverySink = {
  sendBatch(ms: { body: unknown }[]): Promise<unknown>;
  send(body: unknown): Promise<unknown>;
};

const A = "a".repeat(40);
const B = "b".repeat(40);
const N = 100;

/** `queue`'s consumer (src/index.ts CONSUMERS); a queue without one fails the test. */
function consumerOf(queue: string) {
  const consumer = CONSUMERS[queue];
  assert(consumer !== undefined, `${queue}: no consumer`);
  return consumer;
}

/** Run `queue`'s consumer as production does, counting; returns the count. */
async function count<T>(
  queue: string,
  bodies: T[],
  run?: (b: MessageBatch<T>, e: Env, budget: Budget) => Promise<void>,
): Promise<number> {
  const budget = new Budget(1000);
  const e = budgeted(env, budget, BINDINGS);
  const batch = batchOf(queue, bodies);
  // As src/index.ts hands a queue's batch to its consumer: the consumer checks what its bodies are.
  const raw: MessageBatch<unknown> = batch;
  await runWith(budget, () =>
    run !== undefined
      ? run(batch, e, budget)
      : consumerOf(queue)(raw as MessageBatch<QueueBody>, e),
  );
  return budget.used;
}

const seen: Record<string, number> = {};
function hold(queue: string, used: number) {
  seen[queue] = used;
  const ceiling = CEILINGS[queue];
  assert(ceiling !== undefined, `${queue}: no ceiling`);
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
      }),
    ]);
  }
  for (const [t, bodies] of by) await tenantStub(env, t).ingest(t, bodies);
}

const participants = (n: number): NotifySpec["participants"] =>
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
    // Every route wants it: a push to the default branch naming outgoing fork pulls and a
    // `pushed` hook, with participants.
    payload: {
      ref: "refs/heads/main",
      before: A,
      after: B,
      default_branch: "main",
      outgoing_pulls: [{ number: 1 }],
      pushed_hooks: true,
    },
    notify: {
      subject: { type: "PullRequest", number: 1, title: "qa", url: "/qa" },
      participants: participants(60),
    },
    ...over,
  };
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

  it("notify: an event whose snapshot rides in 50 deliveries goes out in bounded invocations, each resuming where the last left off", async () => {
    await made((i) => QA + 200 + i, 1);
    const people = Array.from({ length: 50 }, (_, i) => `qa-s${i}`);
    // A snapshot near a message's size: two deliveries fill a sendBatch, so 50 need 25.
    const involved: Involved = {
      number: 1,
      pull: 1,
      title: "t".repeat(100_000),
      author: "qa-s0",
      author_kind: "user",
      author_id: null,
      author_owner: null,
      state: "open",
      state_reason: null,
      merged: 0,
      draft: 0,
      labels: [],
      assignees: [],
      comments: 0,
      created_at: 0,
      updated_at: 0,
      closed_at: null,
      merged_at: null,
      reviewers: [],
      commenters: [],
      mentions: people,
    };
    let body: NotifyMessage = ev(0, {
      repo: {
        id: 900_000,
        full_name: "qa-org/r0",
        visibility: "public",
        tenant: QA + 200,
      },
      notify: undefined,
      involved,
    });
    const delivered: string[] = [];
    for (let round = 0; round < 10; round++) {
      const again: NotifyMessage[] = [];
      const deliver: {
        sendBatch(ms: { body: unknown }[]): Promise<unknown>;
      } = {
        sendBatch: async (ms) =>
          void delivered.push(...ms.map((m) => (m.body as Delivery).login)),
      };
      const notify: {
        sendBatch(ms: { body: NotifyMessage }[]): Promise<unknown>;
      } = {
        sendBatch: async (ms) => void again.push(...ms.map((m) => m.body)),
      };
      const e = envWith({ NotifyDeliverQueue: deliver, NOTIFY_QUEUE: notify });
      const budget = new Budget(1000);
      await runWith(budget, () =>
        consumerOf(Q.notify)(
          batchOf(Q.notify, [body]) as MessageBatch<QueueBody>,
          budgeted(e, budget, BINDINGS),
        ),
      );
      hold(Q.notify, budget.used);
      const next = again[0];
      if (next === undefined) break;
      expect(again.length).toBe(1);
      body = next;
    }
    // Everyone once, in recipient order, across the rounds.
    expect(delivered).toEqual([...people].sort());
  });

  it("notify: past a page's people and a team's members, an event goes on in bounded invocations until everyone has heard, once, in order", async () => {
    const T = QA + 300;
    await made(() => T, 1);
    // One member's login in mixed case: binary order puts it first, login order last.
    const members = [
      ...Array.from(
        { length: 2 * TEAM_MEMBERS + 20 },
        (_, i) => `qa-m${String(i).padStart(3, "0")}`,
      ),
      "Qa-mZed",
    ];
    await runInDurableObject(tenantStub(env, T), (_i, st) => {
      const sql = st.storage.sql;
      sql.exec(
        "INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES ('qa-org', ?, 'Organization', NULL, 1)",
        T,
      );
      sql.exec(
        "INSERT INTO org_members (login, role, seq) VALUES ('qa-actor', 'member', 1)",
      );
      sql.exec("INSERT INTO teams (tid, slug, seq) VALUES (1, 'big', 1)");
      for (const m of members)
        sql.exec(
          "INSERT INTO team_members (tid, login, present, seq) VALUES (1, ?, 1, 1)",
          m,
        );
    });
    const people = Array.from(
      { length: 2 * PER_EVENT + 20 },
      (_, i) => `qa-p${String(i).padStart(3, "0")}`,
    );
    let body: NotifyMessage = ev(0, {
      repo: {
        id: 900_000,
        full_name: "qa-org/r0",
        visibility: "public",
        tenant: T,
      },
      notify: {
        subject: { type: "PullRequest", number: 1, title: "qa", url: "/qa" },
        participants: [
          ...people.map((login) => ({ login, reason: "mention" as const })),
          { login: "qa-org/big", reason: "team_mention" },
        ],
      },
    });
    const delivered: string[] = [];
    let rounds = 0;
    for (; rounds < 20; rounds++) {
      const again: NotifyMessage[] = [];
      const deliver: {
        sendBatch(ms: { body: unknown }[]): Promise<unknown>;
      } = {
        sendBatch: async (ms) =>
          void delivered.push(
            ...ms.map((m) => {
              const d = m.body as Delivery;
              return d.look === true ? `look:${d.login}` : d.login;
            }),
          ),
      };
      const notify: {
        sendBatch(ms: { body: NotifyMessage }[]): Promise<unknown>;
      } = {
        sendBatch: async (ms) => void again.push(...ms.map((m) => m.body)),
      };
      const e = envWith({ NotifyDeliverQueue: deliver, NOTIFY_QUEUE: notify });
      const budget = new Budget(1000);
      await runWith(budget, () =>
        consumerOf(Q.notify)(
          batchOf(Q.notify, [body]) as MessageBatch<QueueBody>,
          budgeted(e, budget, BINDINGS),
        ),
      );
      hold(Q.notify, budget.used);
      const next = again[0];
      if (next === undefined) break;
      expect(again.length).toBe(1);
      body = next;
    }
    // Everyone once, people and the team's members, and the actor's look, in key order.
    expect(delivered).toEqual(
      [...people, ...members, "qa-actor"]
        .sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : 1))
        .map((l) => (l === "qa-actor" ? "look:qa-actor" : l)),
    );
    expect(rounds).toBeGreaterThan(2);
  });

  it("notify-deliver: 100 deliveries to 100 inboxes", async () => {
    const d = (i: number): Delivery => ({
      login: `qa-p${i}`,
      event: `qa${i}:2`,
      repo: {
        id: 900_000 + i,
        full_name: `qa-org/r${i}`,
        visibility: "public",
      },
      subject: { type: "PullRequest", number: 1, title: "qa", url: "/qa" },
      reason: "mention",
      actor: { login: "qa-actor", type: "Bot" },
      at: Date.now(),
    });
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
        await (
          await constructed(repoStub(env, repo))
        ).createHook(repo, {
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
    const stub = await constructed(repoStub(env, "acceptance/qa-hd"));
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
    assert(first !== undefined, "the push emitted no event 1");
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
      deliveryConsumer(b, e, async () => {
        budget.spend("fetch hook");
        return new Response("ok");
      }),
    );
    hold(Q.hookDeliveries, used);
  });

  it("past the caps nothing is lost: a 100-message batch is retried, never acked, until all of it is delivered", async () => {
    // Drain: run the consumer on the batch, then again on whatever it retried, until nothing is.
    async function drain<T extends QueueBody>(
      queue: string,
      bodies: T[],
      withSink: (sink: DeliverySink) => Env,
    ): Promise<{ sent: unknown[]; runs: number }> {
      const sent: unknown[] = [];
      // A resumed event (events/notify.ts resume_after) comes back as a new message.
      let resumed: T[] = [];
      const sink: DeliverySink = {
        sendBatch: async (ms) => void sent.push(...ms.map((m) => m.body)),
        send: async (b) => void resumed.push(b as T),
      };
      const e = withSink(sink);
      let left = bodies;
      let runs = 0;
      while (left.length > 0) {
        if (++runs > 100) throw new Error(`${queue}: never drains`);
        const messages = left.map((body) => fakeMessage(body, 99));
        await consumerOf(queue)(fakeBatch(queue, messages), e);
        expect(messages.filter((m) => m.acked)).toEqual([]);
        left = [
          ...messages.filter((m) => m.retried !== null).map((m) => m.body),
          ...resumed,
        ];
        resumed = [];
      }
      return { sent, runs };
    }
    // Its own setup (storage may be per test): public repositories in their tenant, MAX_HOOKS hooks
    // in each of the 5 the hook events go to (a full repository refuses more: harmless).
    await made(() => QA);
    for (let i = 0; i < 5; i++)
      for (let k = 0; k < MAX_HOOKS; k++)
        await (
          await constructed(repoStub(env, `qa-org/r${i}`))
        ).createHook(`qa-org/r${i}`, {
          name: "web",
          active: true,
          events: ["*"],
          config: {
            url: `http://hooks.test/${i}/${k}`,
            content_type: "json",
            insecure_ssl: "0",
            secret: null,
          },
        });
    // notify: 100 events × 60 readers each = 6000 deliveries, and 100 looks.
    const n = await drain(
      Q.notify,
      Array.from({ length: N }, (_, i) => ev(i)),
      (sink) => {
        const again: {
          sendBatch(ms: { body: NotifyMessage }[]): Promise<unknown>;
        } = {
          sendBatch: (ms) => Promise.all(ms.map((m) => sink.send(m.body))),
        };
        return envWith({ NotifyDeliverQueue: sink, NOTIFY_QUEUE: again });
      },
    );
    // 61 deliveries an event (its 60 readers and the actor's look), in two pages (PER_EVENT people,
    // then the rest): a run fills at most MAX_SENDS batches or works at most NOTIFY_EVENTS
    // messages, and an event cut short (by its page or the batches) goes on in a message of its own
    // (resume_after). So the runs are at least the batches' worth and the pages' worth, and at most
    // their sum.
    const per = 61;
    const full = Math.ceil((N * per) / (MAX_SENDS * 100));
    const pages = Math.ceil((N * 2) / NOTIFY_EVENTS);
    expect(n.runs).toBeGreaterThanOrEqual(Math.max(full, pages));
    expect(n.runs).toBeLessThanOrEqual(full + pages);
    expect(
      new Set(
        (n.sent as { login: string; event: string }[]).map(
          (d) => `${d.event} ${d.login}`,
        ),
      ).size,
    ).toBe(N * per); // every reader, and each event's actor's look (events/slots.ts)
    // hooks: 100 events in the 5 repositories with MAX_HOOKS hooks = 2000 deliveries, HOOK_EVENTS events a run.
    const h = await drain(
      Q.hooks,
      Array.from({ length: N }, (_, i) =>
        ev(i % 5, { seq: 100 + i, id: `qa-h${i}` }),
      ),
      (sink) => envWith({ HookDeliveriesQueue: sink }),
    );
    expect(h.runs).toBe(Math.ceil(N / HOOK_EVENTS));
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
