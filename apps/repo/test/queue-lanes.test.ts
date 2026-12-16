// A message whose receiver throws holds only its own lane, its aspect: on a real Repo's storage, the
// queue's lanes run past a held one, its lane-mates wait in order behind it, and the alarm comes for
// the other lanes however long the hold.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";

const HOUR_MS = 3_600_000;

type Message =
  | { readonly type: "billing/stripe"; readonly n: number }
  | { readonly type: "billing/later"; readonly n: number }
  | { readonly type: "session/stop"; readonly n: number };

/** Billing's own: tried for a day, as auth's billing/stripe is. */
const LONG: Queue.Retry = { attempts: 24, baseMs: 10_000, capMs: 6 * HOUR_MS };

const POLICY: Queue.TypePolicy = {
  kind: "may-be-dropped",
  why: "a test's",
  cost: 1,
  retry: LONG,
};

const POLICIES: Queue.Policies<Message> = {
  "billing/stripe": POLICY,
  "billing/later": POLICY,
  "session/stop": POLICY,
};

/** Run `fn` on a queue of a Repo of its own, its migrations applied, its alarm deleted after. */
async function withQueue(
  name: string,
  fn: (context: Queue.Context) => Promise<void>,
): Promise<void> {
  const stub = env.RepoDomain.getByName(name);
  await runInDurableObject(
    stub,
    async (_instance, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, MIGRATIONS);
      await fn({
        storage: state.storage,
        sql: state.storage.sql,
        activeStream: undefined,
      });
      await state.storage.deleteAlarm();
    },
  );
}

/** One drain at `at`, recording what ran; billing/stripe throws while `failing`. */
async function drainAt(
  context: Queue.Context,
  at: number,
  ran: string[],
  failing: boolean,
): Promise<QueueOps.Drained> {
  return QueueOps.drain<Queue.Context, Message>(context, {
    entity: "test",
    receive: async (_access, message) => {
      if (failing && message.type === "billing/stripe")
        throw new Error("stripe is down");
      ran.push(message.type + " " + String(message.n));
      await Promise.resolve();
    },
    policies: POLICIES,
    now: () => at,
    budgetLeft: () => 100,
    retryAfter: (attempts, retry) =>
      Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
  });
}

function enqueue(context: Queue.Context, message: Message, at: number): void {
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled: at,
  });
}

const waiting = (context: Queue.Context): string[] =>
  context.sql
    .exec<{ type: string; heldUntil: number | null }>(
      "SELECT type, heldUntil FROM actor_queue ORDER BY messageId",
    )
    .toArray()
    .map((r) => r.type + (r.heldUntil === null ? "" : " held"));

describe("a message that throws", () => {
  it("holds its own lane, and the other lanes run in the same drain", async () => {
    await withQueue("queue-lanes-held", async (context) => {
      const now = Date.now() + HOUR_MS;
      enqueue(context, { type: "billing/stripe", n: 1 }, now);
      enqueue(context, { type: "billing/later", n: 2 }, now);
      enqueue(context, { type: "session/stop", n: 3 }, now);
      const ran: string[] = [];
      const drained = await drainAt(context, now, ran, true);
      expect(ran).toEqual(["session/stop 3"]);
      expect(drained).toEqual({ done: 1, dropped: 0, more: false });
      // Its lane-mate waits behind it, unrun.
      expect(waiting(context)).toEqual([
        "billing/stripe held",
        "billing/later",
      ]);
      // A stop that comes while billing is held runs at once too.
      enqueue(context, { type: "session/stop", n: 4 }, now + 1);
      await drainAt(context, now + 1, ran, true);
      expect(ran).toEqual(["session/stop 3", "session/stop 4"]);
    });
  });

  it("keeps its lane's order: when its hold ends it runs first, then its lane-mates", async () => {
    await withQueue("queue-lanes-order", async (context) => {
      const now = Date.now() + HOUR_MS;
      enqueue(context, { type: "billing/stripe", n: 1 }, now);
      enqueue(context, { type: "billing/later", n: 2 }, now);
      const ran: string[] = [];
      await drainAt(context, now, ran, true);
      expect(ran).toEqual([]);
      // The hold is the first backoff, 10 s: nothing in the lane runs before it ends.
      await drainAt(context, now + 9_999, ran, false);
      expect(ran).toEqual([]);
      await drainAt(context, now + 10_000, ran, false);
      expect(ran).toEqual(["billing/stripe 1", "billing/later 2"]);
      expect(waiting(context)).toEqual([]);
    });
  });

  it("doesn't put off the alarm for another lane, however long it's held", async () => {
    await withQueue("queue-lanes-alarm", async (context) => {
      const now = Date.now() + HOUR_MS;
      enqueue(context, { type: "billing/stripe", n: 1 }, now);
      // Held as at its 12th attempt: six hours, far past one backoff.
      const claimed = QueueSql.claim(context.sql, now);
      if (claimed === undefined) throw new Error("nothing claimed");
      QueueSql.release(context.sql, claimed, {
        heldUntil: now + 6 * HOUR_MS,
        ran: true,
      });
      expect(QueueSql.nextDue(context.sql, now)).toBe(now + 6 * HOUR_MS);
      // A stop scheduled a minute out is what the alarm comes for.
      enqueue(context, { type: "session/stop", n: 2 }, now + 60_000);
      expect(QueueSql.nextDue(context.sql, now)).toBe(now + 60_000);
      await QueueOps.scheduleNextAlarm(context, now);
      expect(await context.storage.getAlarm()).toBe(now + 60_000);
      // Due now, it's due now: the alarm fires at once.
      enqueue(context, { type: "session/stop", n: 3 }, now);
      expect(QueueSql.nextDue(context.sql, now)).toBe(now);
      // And a lane-mate of the held one waits for the hold, wherever it's scheduled.
      context.sql.exec("DELETE FROM actor_queue WHERE type = 'session/stop'");
      enqueue(context, { type: "billing/later", n: 4 }, now);
      expect(QueueSql.nextDue(context.sql, now)).toBe(now + 6 * HOUR_MS);
    });
  });
});
