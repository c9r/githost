// Each consumer's batch is what one invocation takes whole inside its subrequest ceiling (BATCHES
// in src/index.ts), so no message is retried for capacity: a retry means a failure, and
// max_retries keeps that meaning (program projects/platform/issues/index-notify-tenant-cap.md).
// Here: production's config, and a self-hosted instance's render of it, hand each consumer that
// batch, and 100 tenants' events, delivered in production's batches, go through the router, the
// index and notify with no message retried, so none can reach the dead-letter queue however
// Cloudflare counts a retry. A local build (resources("local")) keeps larger batches on purpose:
// Miniflare drains one batch at a time per queue (program projects/platform/notebooks/events.md).
import type { MessageBatch } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BATCHES, CONSUMERS } from "../src/index";
import { tenantStub } from "../src/env";
import type { QueueBody, RepoEvent } from "../src/events/emit";
import type { Delivery } from "../src/events/inbox";
import { indexConsumer, Q, ROUTES, router } from "../src/events/queue";
import { notifyConsumer } from "../src/events/notify";
import { fakeBatch, fakeMessage, type FakeMessage } from "./batch";
import { envWith, sink } from "./env-with";
import { resources, type Mode } from "../resources";

const N = 100;
const T0 = 610_000;
const R0 = 620_000;

function ev(i: number, over: Partial<RepoEvent> = {}): RepoEvent {
  return {
    seq: 1,
    id: `qb${i}:1`,
    repo: {
      id: R0 + i,
      full_name: `qb${i}/r`,
      visibility: "public",
      tenant: T0 + i,
    },
    type: "repository",
    action: "created",
    actor: { id: 1, login: "qb-actor", type: "Bot", kind: "agent" },
    at: new Date().toISOString(),
    payload: { collaborators: [] },
    ...over,
  };
}

/** `bodies` in batches of `size`, as the platform delivers them; every message, in order. */
function delivered<T>(queue: string, bodies: T[], size: number) {
  const messages = bodies.map((b) => fakeMessage(b));
  const batches: MessageBatch<T>[] = [];
  for (let i = 0; i < messages.length; i += size)
    batches.push(fakeBatch(queue, messages.slice(i, i + size)));
  return { messages, batches };
}

const retried = <T>(ms: FakeMessage<T>[]) =>
  ms.filter((m) => m.retried !== null).map((m) => m.body);

describe("batches: each consumer takes its configured batch whole", () => {
  it("production gives each consumer its batch; local batches are no smaller", () => {
    expect(Object.keys(BATCHES).sort()).toEqual(Object.keys(CONSUMERS).sort());
    const sizes = (m: Mode): Record<string, number> =>
      Object.fromEntries(
        resources(m).queues.consumers.map((c) => [c.queue, c.maxBatchSize]),
      );
    expect(sizes("production"), "production").toEqual(BATCHES);
    // A self-hosted instance renders production's sizes: tests/selfhost checks the render.
    const dev = sizes("local");
    expect(Object.keys(dev).sort(), "local").toEqual(
      Object.keys(BATCHES).sort(),
    );
    for (const [q, n] of Object.entries(BATCHES))
      expect(dev[q], `local ${q}`).toBeGreaterThanOrEqual(n);
  });

  it("100 tenants' events through the router, the index and notify, in configured batches: none retried, all delivered", async () => {
    // The router: every message of every batch goes on, to every route that wants it.
    const routed: Record<string, QueueBody[]> = {};
    const fakes = Object.fromEntries(
      ROUTES.map((r) => [r.binding, sink((routed[r.binding] = []))]),
    );
    const re = { ...env, ...fakes };
    const events = Array.from({ length: N }, (_, i) => ev(i));
    const r = delivered(Q.events, events, BATCHES[Q.events]!);
    for (const b of r.batches) await router(b, re);
    expect(retried(r.messages)).toEqual([]);
    expect(routed.INDEX_QUEUE).toEqual(events);

    // The index: each tenant has its repository after one pass.
    const x = delivered(Q.index, events, BATCHES[Q.index]!);
    for (const b of x.batches) await indexConsumer(b, env);
    expect(retried(x.messages)).toEqual([]);
    for (let i = 0; i < N; i++)
      expect(
        await runInDurableObject(tenantStub(env, T0 + i), (_t, s) =>
          s.storage.sql.exec("SELECT id FROM repos").toArray(),
        ),
      ).toEqual([{ id: R0 + i }]);

    // Notify: a pushed event in each of the 100 tenants, three participants each, every one a
    // reader (public repositories); each gets its notification, and the actor its look.
    const out: Delivery[] = [];
    const pushes = Array.from({ length: N }, (_, i) =>
      ev(i, {
        seq: 2,
        id: `qb${i}:2`,
        type: "push",
        action: null,
        payload: { ref: "refs/heads/main" },
        notify: {
          subject: { type: "PullRequest", number: 1, title: "qb", url: "/qb" },
          participants: [0, 1, 2].map((k) => ({
            login: `qb-p${k}`,
            reason: "mention",
          })),
        },
      }),
    );
    const n = delivered(Q.notify, pushes, BATCHES[Q.notify]!);
    const ne = envWith({ NotifyDeliverQueue: sink(out) });
    for (const b of n.batches) await notifyConsumer(b, ne);
    expect(retried(n.messages)).toEqual([]);
    // Three participants' notifications and the actor's look (events/slots.ts) an event.
    expect(new Set(out.map((d) => `${d.event} ${d.login}`)).size).toBe(N * 4);
  });

  it("a queue the router produces to and isn't bound fails the batch, so it retries: never dropped", async () => {
    const routed: Record<string, QueueBody[]> = {};
    const fakes = Object.fromEntries(
      ROUTES.map((r) => [r.binding, sink((routed[r.binding] = []))]),
    );
    // env with the router's queues, one of them taken away (env's type doesn't name the queues the
    // router knows only by their ROUTES entries).
    const all: typeof env & { SEARCH_INDEX?: unknown } = { ...env, ...fakes };
    const { SEARCH_INDEX: _gone, ...rest } = all;
    const r = delivered(Q.events, [ev(0)], BATCHES[Q.events]!);
    for (const b of r.batches)
      await expect(
        router(b, rest as unknown as Parameters<typeof router>[1]),
      ).rejects.toThrow("SEARCH_INDEX");
    expect(Object.values(routed).flat()).toEqual([]);
  });
});
