// A must-not-be-lost message whose receiver throws past every attempt is kept, never dropped: off its
// lane's hold, so its lane-mates run, tried again every STUCK_HOLD_MS and logged STUCK each time,
// until a receiver that works runs it. A may-be-dropped one is still dropped at its last attempt.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";

const HOUR_MS = 3_600_000;

type Message =
  | { readonly type: "leaks/end"; readonly n: number }
  | { readonly type: "notes/note"; readonly n: number }
  | { readonly type: "leaks/later"; readonly n: number };

const RETRY: Queue.Retry = { attempts: 3, baseMs: 1_000, capMs: 1_000 };
const POLICIES: Queue.Policies<Message> = {
  "leaks/end": {
    kind: "must-not-be-lost",
    why: "a test's",
    cost: 1,
    retry: RETRY,
  },
  "notes/note": {
    kind: "may-be-dropped",
    why: "a test's",
    cost: 1,
    retry: RETRY,
  },
  "leaks/later": {
    kind: "must-not-be-lost",
    why: "a test's",
    cost: 1,
    retry: RETRY,
  },
};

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

/** One drain at `at`; leaks/end and notes/note throw while `failing`. */
async function drainAt(
  context: Queue.Context,
  at: number,
  ran: string[],
  failing: boolean,
  retrying = false,
): Promise<QueueOps.Drained> {
  return QueueOps.drain<Queue.Context, Message>(context, {
    entity: "test",
    receive: async (_access, message) => {
      await Promise.resolve();
      if (failing && message.type !== "leaks/later")
        throw new Error("the other end said Not Found");
      ran.push(message.type + " " + String(message.n));
    },
    policies: POLICIES,
    now: () => at,
    budgetLeft: () => 100,
    retryAfter: () => 1_000,
    retrying,
  });
}

const rows = (context: Queue.Context) =>
  context.sql
    .exec<{
      type: string;
      scheduled: number;
      attempts: number;
      heldUntil: number | null;
    }>(
      "SELECT type, scheduled, attempts, heldUntil FROM actor_queue ORDER BY type",
    )
    .toArray();

describe("a must-not-be-lost message that fails every attempt", () => {
  it("is kept, off its lane's hold, tried again in six hours and logged STUCK; a may-be-dropped one goes", async () => {
    await withQueue("queue-stuck-kept", async (context) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const warns = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        let now = Date.now() + HOUR_MS;
        QueueSql.enqueue(
          context.sql,
          { type: "leaks/end", n: 1 } satisfies Message,
          {
            priority: Queue.PRIORITY_FOREGROUND,
            scheduled: now,
          },
        );
        QueueSql.enqueue(
          context.sql,
          { type: "notes/note", n: 2 } satisfies Message,
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: now,
          },
        );
        const ran: string[] = [];
        let dropped = 0;
        // Its attempts, a second apart: held with its lane until the last.
        for (let i = 0; i < RETRY.attempts; i++) {
          dropped += (await drainAt(context, now, ran, true)).dropped;
          now += 1_000;
        }
        expect(dropped).toBe(1);
        const stuck = now - 1_000 + QueueOps.STUCK_HOLD_MS;
        expect(rows(context)).toEqual([
          {
            type: "leaks/end",
            scheduled: stuck,
            attempts: RETRY.attempts,
            heldUntil: null,
          },
        ]);
        const logged = errors.mock.calls.map((c) => String(c[0]));
        expect(logged.filter((l) => l.startsWith("STUCK"))).toHaveLength(1);
        expect(logged.filter((l) => l.startsWith("DROPPED"))).toHaveLength(1);
        expect(logged.find((l) => l.startsWith("DROPPED"))).toContain(
          "notes/note",
        );

        // Its lane is free: a lane-mate runs at once.
        QueueSql.enqueue(
          context.sql,
          { type: "leaks/later", n: 3 } satisfies Message,
          {
            priority: Queue.PRIORITY_FOREGROUND,
            scheduled: now,
          },
        );
        await drainAt(context, now, ran, true);
        expect(ran).toEqual(["leaks/later 3"]);

        // Six hours on, still failing: tried once, kept again, never dropped.
        const again = await drainAt(context, stuck, ran, true);
        expect(again.dropped).toBe(0);
        expect(rows(context)).toEqual([
          {
            type: "leaks/end",
            scheduled: stuck + QueueOps.STUCK_HOLD_MS,
            attempts: RETRY.attempts + 1,
            heldUntil: null,
          },
        ]);

        // The deploy that fixes its receiver runs it, and it goes.
        await drainAt(context, stuck + QueueOps.STUCK_HOLD_MS, ran, false);
        expect(ran).toEqual(["leaks/later 3", "leaks/end 1"]);
        expect(rows(context)).toEqual([]);
      } finally {
        errors.mockRestore();
        warns.mockRestore();
      }
    });
  });

  it("is kept when its invocations die on it, on a retried alarm", async () => {
    await withQueue("queue-stuck-retried", async (context) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const now = Date.now() + HOUR_MS;
        QueueSql.enqueue(
          context.sql,
          { type: "leaks/end", n: 1 } satisfies Message,
          {
            priority: Queue.PRIORITY_FOREGROUND,
            scheduled: now,
          },
        );
        // As if each invocation had died on it: its attempts all written, none ended.
        context.sql.exec("UPDATE actor_queue SET attempts = ?", RETRY.attempts);
        const drained = await drainAt(context, now, [], true, true);
        expect(drained.dropped).toBe(0);
        expect(rows(context)).toEqual([
          {
            type: "leaks/end",
            scheduled: now + QueueOps.STUCK_HOLD_MS,
            attempts: RETRY.attempts,
            heldUntil: null,
          },
        ]);
      } finally {
        errors.mockRestore();
      }
    });
  });
});
