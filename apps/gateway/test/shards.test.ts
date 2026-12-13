// The event path's shards (src/events/shards.ts): which pair of `events` and `index` queues a
// tenant's events take, the outbox's choice, the router's index, and the consumers by queue name.
// test/batches.test.ts sends 100 tenants through two shards end to end.
import { describe, expect, it } from "vitest";
import { CONSUMERS, consumerFor } from "../src/index";
import type { QueueBody, RepoEvent } from "../src/events/emit";
import { Q, router } from "../src/events/queue";
import {
  eventsFor,
  keyOf,
  shardCount,
  shardOf,
  shardOfQueue,
} from "../src/events/shards";
import { batchOf } from "./batch";
import { envPlus, sink } from "./env-with";

const ev = (tenant: number | undefined, owner = "o"): RepoEvent => ({
  seq: 1,
  id: `sh${tenant}:1`,
  repo: { id: 1, full_name: `${owner}/r`, visibility: "private", tenant },
  type: "repository",
  action: "created",
  actor: { id: 1, login: "a", type: "User" },
  at: new Date(0).toISOString(),
  payload: {},
});

describe("event shards", () => {
  it("EVENT_SHARDS is a whole number of at least 1; anything else is 1", () => {
    expect(shardCount({})).toBe(1);
    expect(shardCount({ EVENT_SHARDS: "4" })).toBe(4);
    for (const bad of ["0", "-2", "1.5", "two", ""])
      expect(shardCount({ EVENT_SHARDS: bad }), bad).toBe(1);
  });

  it("a tenant's shard is its id mod N; without one, its owner's login decides, in any case", () => {
    expect(shardOf({ tenant: 7, login: "x" }, 1)).toBe(0);
    expect(shardOf({ tenant: 7, login: "x" }, 4)).toBe(3);
    const s = shardOf({ login: "Octo" }, 8);
    expect(shardOf({ login: "octo" }, 8)).toBe(s);
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThan(8);
    // Logins spread over the shards.
    const seen = new Set(
      Array.from({ length: 64 }, (_, i) => shardOf({ login: `u${i}` }, 4)),
    );
    expect(seen.size).toBe(4);
    expect(keyOf(ev(5, "own"))).toEqual({ tenant: 5, login: "own" });
  });

  it("a queue's name says its shard, and every shard has its role's consumer", () => {
    expect(shardOfQueue("githost-events")).toBe(0);
    expect(shardOfQueue("githost-events-3")).toBe(3);
    expect(shardOfQueue("staging-index-12-preview")).toBe(12);
    expect(consumerFor("githost-events-1")).toBe(CONSUMERS[Q.events]);
    expect(consumerFor("staging-index-3-preview")).toBe(CONSUMERS[Q.index]);
    expect(consumerFor("githost-notify-deliver")).toBe(
      CONSUMERS[Q.notifyDeliver],
    );
  });

  it("an outbox sends to its tenant's shard", () => {
    const a = sink<unknown>([]);
    const b = sink<unknown>([]);
    const two = { EVENT_SHARDS: "2", EVENTS: a, EVENTS_1: b };
    const pick = eventsFor(envPlus(two));
    expect(pick({ tenant: 4, login: "x" })).toBe(a);
    expect(pick({ tenant: 3, login: "x" })).toBe(b);
    // One shard: always EVENTS, whatever else is bound.
    const one = eventsFor(envPlus({ ...two, EVENT_SHARDS: "1" }));
    expect(one({ tenant: 3, login: "x" })).toBe(a);
  });

  it("shard i's router sends to shard i's index, and the other routes as before", async () => {
    const index0: QueueBody[] = [];
    const index1: QueueBody[] = [];
    const ci: QueueBody[] = [];
    const e = envPlus({
      INDEX_QUEUE: sink(index0),
      INDEX_QUEUE_1: sink(index1),
      CI_QUEUE: sink(ci),
    });
    const push = { ...ev(3), type: "push", action: null };
    await router(batchOf("githost-events-1", [push]), e);
    expect(index1).toEqual([push]);
    expect(index0).toEqual([]);
    expect(ci).toEqual([push]);
    await router(batchOf("githost-events", [ev(4)]), e);
    expect(index0).toEqual([ev(4)]);
  });
});
