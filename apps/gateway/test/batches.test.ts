// Each consumer's batch is what one invocation takes whole inside its subrequest ceiling (BATCHES
// in src/index.ts), so no message is retried for capacity: a retry means a failure, and
// max_retries keeps that meaning (program projects/platform/issues/index-notify-tenant-cap.md).
// Here: production's config, and a self-hosted instance's render of it, hand each consumer that
// batch, and 100 tenants' events, delivered in production's batches, go through the router, the
// index and notify with no message retried, so none can reach the dead-letter queue however
// Cloudflare counts a retry. Local development (wrangler.jsonc) keeps larger batches on purpose:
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
import local from "../wrangler.jsonc?raw";
import production from "../wrangler.production.jsonc?raw";

type Consumers = {
  queues?: { consumers?: { queue: string; max_batch_size?: number }[] };
};

/** JSONC as JSON: comments out (outside strings), then trailing commas. */
function jsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const end = /"(?:[^"\\]|\\.)*"/y;
      end.lastIndex = i;
      const m = end.exec(text);
      if (m === null) throw new Error(`unterminated string at ${i}`);
      out += m[0];
      i += m[0].length - 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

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
    const sizes = (t: Consumers) =>
      Object.fromEntries(
        (t.queues?.consumers ?? []).map((c) => [c.queue, c.max_batch_size]),
      );
    expect(
      sizes(jsonc(production) as Consumers),
      "wrangler.production.jsonc",
    ).toEqual(BATCHES);
    // A self-hosted instance renders production's sizes: tests/selfhost checks the render.
    const dev = sizes(jsonc(local) as Consumers);
    expect(Object.keys(dev).sort(), "wrangler.jsonc").toEqual(
      Object.keys(BATCHES).sort(),
    );
    for (const [q, n] of Object.entries(BATCHES))
      expect(dev[q], `wrangler.jsonc ${q}`).toBeGreaterThanOrEqual(n);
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
});
