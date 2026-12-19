// A message whose type the running code doesn't know is kept, never dropped, and holds nothing up:
// one with no policy, and one a receiver's exhaustive switch doesn't list (the default, which is
// `never` at compile time, throws UnknownQueueMessage). Each waits UNKNOWN_HOLD_MS at a time, logged
// NEVER RUNS at each look, its lane free, and runs once code that knows it is deployed.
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

type Known =
  | { readonly type: "billing/stripe"; readonly n: number }
  | { readonly type: "billing/later"; readonly n: number };
/** What a newer deploy queued: billing/refund is a type this code has no receiver case for. */
type Newer = Known | { readonly type: "billing/refund"; readonly n: number };
/** And one it has no policy for at all. */
type Stored = Newer | { readonly type: "billing/gone"; readonly n: number };

const POLICY: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  why: "a test's",
  cost: 1,
};

/** The receiver's switch over the types it knows: exhaustive, so its default is `never`. */
function receiveKnown(message: Known, ran: string[]): void {
  switch (message.type) {
    case "billing/stripe":
    case "billing/later":
      ran.push(message.type + " " + String(message.n));
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

/**
 * What reaches a switch's default when it lists `Listed` of the union `M`: `never` only when it lists
 * them all, so `unknownMessage(message)` there compiles only then.
 */
type AtDefault<M extends Queue.Message, Listed extends string> = Exclude<
  M,
  { readonly type: Listed }
>;
/** Checked by the test's typecheck: true only if the type holds. */
const holds = <T extends true>(): T => true as T;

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

/**
 * One drain at `at` by this deploy: its policies list billing/refund (the union's), but its receiver
 * (as a stale switch would) has no case for it; billing/gone has no policy. Or, `upgraded`, the
 * deploy that knows billing/refund.
 */
async function drainAt(
  context: Queue.Context,
  at: number,
  ran: string[],
  upgraded = false,
): Promise<QueueOps.Drained> {
  return QueueOps.drain<Queue.Context, Newer>(context, {
    entity: "test",
    receive: async (_access, message) => {
      await Promise.resolve();
      if (upgraded && message.type === "billing/refund") {
        ran.push(message.type + " " + String(message.n));
        return;
      }
      // What this deploy's receiver is handed: the stored payload, whatever its type.
      receiveKnown(message as Known, ran);
    },
    policies: {
      "billing/stripe": POLICY,
      "billing/later": POLICY,
      "billing/refund": POLICY,
    },
    now: () => at,
    budgetLeft: () => 100,
    retryAfter: () => 1_000,
  });
}

function enqueue(context: Queue.Context, message: Stored, at: number): void {
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled: at,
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

describe("a message of a type this code doesn't know", () => {
  it("is a compile error in a switch that leaves it out, and throws UnknownQueueMessage when stored", () => {
    // A switch listing every type leaves `never` at its default; one leaving billing/refund out
    // leaves billing/refund there, which unknownMessage's `never` parameter refuses.
    holds<[AtDefault<Known, Known["type"]>] extends [never] ? true : false>();
    holds<
      AtDefault<Newer, Known["type"]> extends { type: "billing/refund" }
        ? true
        : false
    >();
    // As the drain hands it over: a stored payload parsed back at the Domain's type.
    const stored = JSON.parse('{"type":"billing/refund","n":1}') as Known;
    expect(() => {
      receiveKnown(stored, []);
    }).toThrow(Queue.UnknownQueueMessage);
  });

  it("is kept, off its lane's hold, and looked at again in six hours, loudly", async () => {
    await withQueue("queue-unknown-kept", async (context) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const now = Date.now() + HOUR_MS;
        enqueue(context, { type: "billing/refund", n: 1 }, now);
        enqueue(context, { type: "billing/gone", n: 2 }, now);
        enqueue(context, { type: "billing/stripe", n: 3 }, now);
        const ran: string[] = [];
        const drained = await drainAt(context, now, ran);
        // Its lane-mate ran: neither holds the lane.
        expect(ran).toEqual(["billing/stripe 3"]);
        expect(drained).toEqual({ done: 1, dropped: 0, more: false });
        const later = now + QueueOps.UNKNOWN_HOLD_MS;
        expect(rows(context)).toEqual([
          {
            type: "billing/gone",
            scheduled: later,
            attempts: 0,
            heldUntil: null,
          },
          {
            type: "billing/refund",
            scheduled: later,
            attempts: 0,
            heldUntil: null,
          },
        ]);
        const logged = errors.mock.calls.map((c) => String(c[0]));
        expect(logged.filter((l) => l.startsWith("NEVER RUNS"))).toHaveLength(
          2,
        );
        expect(logged.some((l) => l.includes("billing/refund"))).toBe(true);
        expect(logged.some((l) => l.includes("billing/gone"))).toBe(true);

        // A lane-mate queued meanwhile runs at once.
        enqueue(context, { type: "billing/later", n: 4 }, now + 1);
        await drainAt(context, now + 1, ran);
        expect(ran).toEqual(["billing/stripe 3", "billing/later 4"]);

        // Six hours on, still unknown: looked at, kept again, never dropped.
        const drainedAgain = await drainAt(context, later, ran);
        expect(drainedAgain.dropped).toBe(0);
        expect(rows(context).map((r) => r.scheduled)).toEqual([
          later + QueueOps.UNKNOWN_HOLD_MS,
          later + QueueOps.UNKNOWN_HOLD_MS,
        ]);

        // The deploy that knows billing/refund runs it; billing/gone waits on.
        const known = later + QueueOps.UNKNOWN_HOLD_MS;
        await drainAt(context, known, ran, true);
        expect(ran).toEqual([
          "billing/stripe 3",
          "billing/later 4",
          "billing/refund 1",
        ]);
        expect(rows(context).map((r) => r.type)).toEqual(["billing/gone"]);
      } finally {
        errors.mockRestore();
      }
    });
  });

  it("waits out an alarm's retry without its attempt counting", async () => {
    await withQueue("queue-unknown-retrying", async (context) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const now = Date.now() + HOUR_MS;
        enqueue(context, { type: "billing/refund", n: 1 }, now);
        const ran: string[] = [];
        await QueueOps.drain<Queue.Context, Newer>(context, {
          entity: "test",
          receive: async (_access, message) => {
            await Promise.resolve();
            receiveKnown(message as Known, ran);
          },
          policies: {
            "billing/stripe": POLICY,
            "billing/later": POLICY,
            "billing/refund": POLICY,
          },
          now: () => now,
          budgetLeft: () => 100,
          retryAfter: () => 1_000,
          retrying: true,
        });
        expect(rows(context)).toEqual([
          {
            type: "billing/refund",
            scheduled: now + QueueOps.UNKNOWN_HOLD_MS,
            attempts: 0,
            heldUntil: null,
          },
        ]);
      } finally {
        errors.mockRestore();
      }
    });
  });
});
