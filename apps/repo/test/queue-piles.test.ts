// Work that's asked for again and again has one message waiting, on a real Repo's storage: each ask
// here is one a busy day repeats (a push, an ended job, an administrator), and what's counted is the
// queue's rows.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as CollectOps from "../src/packs/collect-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import * as RefsActor from "../src/refs/refs-actor.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import * as CommitsOps from "../src/search/commits-ops.ts";
import * as SearchOps from "../src/search/search-ops.ts";
import { withCollab } from "./fixtures/collab-world.ts";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";

const HOUR_MS = 3_600_000;

/** Run `fn` on the storage of a Repo of its own, its migrations applied (no repository row). */
async function withSql(
  name: string,
  fn: (sql: SqlStorage) => void,
): Promise<void> {
  const stub = env.RepoDomain.getByName(name);
  await runInDurableObject(
    stub,
    async (_instance, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, MIGRATIONS);
      fn(state.storage.sql);
      await state.storage.deleteAlarm();
    },
  );
}

/** When each message of `type` waiting is due. */
const waiting = (sql: SqlStorage, type: string): number[] =>
  sql
    .exec<{ scheduled: number }>(
      "SELECT scheduled FROM actor_queue WHERE type = ? ORDER BY messageId",
      type,
    )
    .toArray()
    .map((r) => r.scheduled);

describe("work asked for while it waits", () => {
  it("is brought forward, never put off, and keeps its place", async () => {
    await withSql("queue-piles-ensure", (sql) => {
      const now = Date.now() + HOUR_MS;
      const ask = (type: `test/${string}`, scheduled: number) =>
        QueueSql.ensure(sql, { type }, { priority: 1, scheduled });
      ask("test/a", now);
      ask("test/b", now + 1);
      ask("test/a", now + 2);
      expect(waiting(sql, "test/a")).toEqual([now]);
      ask("test/b", now - 1);
      expect(waiting(sql, "test/b")).toEqual([now - 1]);
      // One that's running has read what it covers: an ask since then runs it again.
      const { claimed } = QueueSql.claim(sql, now);
      expect(claimed?.type).toBe("test/b");
      if (claimed === undefined) throw new Error("nothing claimed");
      ask("test/b", now + 3);
      expect(waiting(sql, "test/b")).toEqual([now - 1]);
      QueueSql.ack(sql, claimed);
      expect(waiting(sql, "test/b")).toEqual([now + 3]);
    });
  });

  it("is taken back by itself, and a trigger after that still runs", async () => {
    await withSql("queue-piles-delete", (sql) => {
      const now = Date.now() + HOUR_MS;
      const message = { type: "test/a", of: 1 } as const;
      const ask = (scheduled: number) =>
        QueueSql.enqueue(sql, message, { priority: 1, scheduled });
      ask(now);
      QueueSql.enqueue(
        sql,
        { type: "test/a", of: 2 },
        { priority: 1, scheduled: now + 1 },
      );
      QueueSql.delete(sql, message);
      expect(waiting(sql, "test/a")).toEqual([now + 1]);
      QueueSql.delete(sql, message); // one that isn't there
      // Taken back while it runs: what was asked before goes, what's asked after runs.
      ask(now);
      const { claimed } = QueueSql.claim(sql, now);
      if (claimed === undefined) throw new Error("nothing claimed");
      ask(now + 2);
      QueueSql.delete(sql, message);
      ask(now + 3);
      QueueSql.ack(sql, claimed);
      expect(new Set(waiting(sql, "test/a"))).toEqual(
        new Set([now + 1, now + 3]),
      );
      // One held for its backoff lets its lane go.
      const failed = QueueSql.claim(sql, now + 3).claimed;
      if (failed === undefined) throw new Error("nothing claimed");
      QueueSql.hold(sql, failed, { until: now + HOUR_MS, attempts: 1 });
      QueueSql.delete(sql, { type: "test/a", of: 2 });
      expect(QueueSql.claim(sql, now + 3).claimed?.key).toBe(
        JSON.stringify(message),
      );
    });
  });

  it("keeps a later time asked while it runs, though the run never ends", async () => {
    await withSql("queue-piles-died", (sql) => {
      const now = Date.now();
      const message = { type: "test/a" } as const;
      const times = () =>
        sql
          .exec<{ scheduled: number; latest: number | null }>(
            "SELECT scheduled, latest FROM actor_queue",
          )
          .toArray();
      const claim = () => {
        const { claimed } = QueueSql.claim(sql, Date.now());
        if (claimed === undefined) throw new Error("nothing claimed");
        return claimed;
      };
      QueueSql.enqueue(sql, message, { priority: 1, scheduled: now });
      claim();
      QueueSql.enqueue(sql, message, {
        priority: 1,
        scheduled: now + HOUR_MS,
      });
      // The invocation dies: what was in memory is gone, and the row runs again, now and then.
      QueueSql.forget(sql);
      expect(times()).toEqual([{ scheduled: now, latest: now + HOUR_MS }]);
      QueueSql.ack(sql, claim());
      expect(times()).toEqual([{ scheduled: now + HOUR_MS, latest: null }]);
      // Put back unrun, a replace's exact time is kept the same way, in place of a later one.
      QueueSql.replace(sql, message, { priority: 1, scheduled: now });
      claim();
      QueueSql.enqueue(sql, message, {
        priority: 1,
        scheduled: now + 3 * HOUR_MS,
      });
      QueueSql.replace(sql, message, {
        priority: 1,
        scheduled: now + 2 * HOUR_MS,
      });
      QueueSql.unclaim(sql);
      expect(times()).toEqual([{ scheduled: now, latest: now + 2 * HOUR_MS }]);
      QueueSql.ack(sql, claim());
      expect(times()).toEqual([{ scheduled: now + 2 * HOUR_MS, latest: null }]);
    });
  });

  it("goes behind what's due at the same time when it asks for itself again", async () => {
    await withSql("queue-piles-turns", (sql) => {
      const now = Date.now();
      const ask = (type: `test/${string}`) =>
        QueueSql.enqueue(sql, { type }, { priority: 1, scheduled: now });
      ask("test/again");
      ask("test/other");
      const ran: string[] = [];
      for (let i = 0; i < 4; i++) {
        const { claimed } = QueueSql.claim(sql, now);
        if (claimed === undefined) break;
        ran.push(claimed.type);
        if (claimed.type === "test/again") ask("test/again");
        QueueSql.ack(sql, claimed);
      }
      expect(ran).toEqual([
        "test/again",
        "test/other",
        "test/again",
        "test/again",
      ]);
    });
  });

  it("is one message for each job that ends, and for each sooner time", async () => {
    await withSql("queue-piles-jobs", (sql) => {
      const at = Date.now() + 24 * HOUR_MS;
      ReclaimOps.markReclaim(sql, at);
      SearchOps.markIndex(sql, at);
      for (let i = 0; i < 5; i++) {
        ReclaimOps.afterJob(sql, at - HOUR_MS);
        SearchOps.afterJob(sql, at - HOUR_MS);
      }
      expect(waiting(sql, "packs/reclaim")).toEqual([at]);
      expect(waiting(sql, "packs/index")).toEqual([at]);
      ReclaimOps.markReclaim(sql, at - HOUR_MS);
      SearchOps.markIndex(sql, at - HOUR_MS);
      expect(waiting(sql, "packs/reclaim")).toEqual([at - HOUR_MS]);
      expect(waiting(sql, "packs/index")).toEqual([at - HOUR_MS]);
    });
  });

  it("comes back for a pass it was brought ahead of", async () => {
    await withCollab(async ({ context }) => {
      const { sql } = context;
      sql.exec("DELETE FROM actor_queue");
      const later = Date.now() + HOUR_MS;
      const due = (type: string): number[] => {
        const at = waiting(sql, type);
        sql.exec("DELETE FROM actor_queue WHERE type = ?", type);
        return at;
      };
      // An ask joined the message while a step ran, and the step's own next is due later: the message
      // runs now, with nothing to do yet, and is all there was to run then.
      sql.exec(
        "INSERT OR REPLACE INTO kept_expiry (id, due) VALUES (1, ?)",
        later,
      );
      await RefsActor.receive({ context }, { type: "refs/expire-kept" });
      expect(due("refs/expire-kept")).toEqual([later]);
      for (const [work, type, run] of [
        ["reclaim", "packs/reclaim", ReclaimOps.reclaim],
        ["index", "packs/index", SearchOps.index],
        ["commits", "packs/commits", CommitsOps.walk],
      ] as const) {
        PacksSql.setWork(sql, work, later);
        await run(context);
        expect(due(type)).toEqual([later]);
      }
    });
  });

  it("keeps a person's place when reclaim runs early", async () => {
    await withCollab(async ({ context }) => {
      const { sql } = context;
      ReclaimOps.askReclaim(sql, Date.now());
      // The step that took the ask failed to start, and is tried again later.
      PacksSql.setWork(sql, "reclaim", Date.now() + HOUR_MS);
      sql.exec("DELETE FROM actor_queue");
      await ReclaimOps.reclaim(context);
      expect(
        sql
          .exec<{ type: string; priority: number }>(
            "SELECT type, priority FROM actor_queue",
          )
          .toArray(),
      ).toEqual([
        { type: "packs/reclaim", priority: Queue.PRIORITY_FOREGROUND },
      ]);
    });
  });

  it("joins one that threw, which runs once more for those asks if it's dropped", async () => {
    await withSql("queue-piles-held", (sql) => {
      const now = Date.now() + HOUR_MS;
      const ask = (at: number) =>
        QueueSql.ensure(
          sql,
          { type: "test/a" },
          { priority: 1, scheduled: at },
        );
      ask(now);
      const first = QueueSql.claim(sql, now).claimed;
      if (first === undefined) throw new Error("nothing claimed");
      QueueSql.hold(sql, first, { until: now + 1, attempts: 6 });
      ask(now);
      ask(now);
      expect(waiting(sql, "test/a")).toEqual([now + 1]);
      // Its hold ends, it fails its last attempt, and it runs once more for the asks it swallowed.
      const last = QueueSql.claim(sql, now + 1).claimed;
      if (last === undefined) throw new Error("nothing claimed");
      expect(QueueSql.drop(sql, last, now + 1)).toBe(false);
      expect(
        sql
          .exec<{
            scheduled: number;
            attempts: number;
            heldUntil: number | null;
          }>(
            "SELECT scheduled, attempts, heldUntil FROM actor_queue WHERE type = 'test/a'",
          )
          .toArray(),
      ).toEqual([{ scheduled: now + 1, attempts: 0, heldUntil: null }]);
      // Dropped with nothing asked since, it's gone.
      const again = QueueSql.claim(sql, now + 1).claimed;
      if (again === undefined) throw new Error("nothing claimed");
      expect(QueueSql.drop(sql, again, now + 1)).toBe(true);
      expect(waiting(sql, "test/a")).toEqual([]);
    });
  });

  it("is one row for a trigger repeated with the same payload, and runs by the latest time asked", async () => {
    await withSql("queue-piles-enqueue", (sql) => {
      const now = Date.now() + HOUR_MS;
      const ask = (at: number) =>
        QueueSql.enqueue(
          sql,
          { type: "test/t" },
          { priority: 1, scheduled: at },
        );
      ask(now + 10);
      ask(now + 10);
      ask(now + 30);
      ask(now + 20);
      ask(now + 5);
      expect(
        sql
          .exec<{ scheduled: number; latest: number | null }>(
            "SELECT scheduled, latest FROM actor_queue WHERE type = 'test/t'",
          )
          .toArray(),
      ).toEqual([{ scheduled: now + 5, latest: now + 30 }]);
      // It runs by the earliest, and again by the latest, which every ask is then followed by.
      const first = QueueSql.claim(sql, now + 5).claimed;
      if (first === undefined) throw new Error("nothing claimed");
      QueueSql.ack(sql, first);
      expect(waiting(sql, "test/t")).toEqual([now + 30]);
      const second = QueueSql.claim(sql, now + 30).claimed;
      if (second === undefined) throw new Error("nothing claimed");
      QueueSql.ack(sql, second);
      expect(waiting(sql, "test/t")).toEqual([]);
      // Different payloads are different messages: nothing a trigger carries is lost.
      QueueSql.enqueue(
        sql,
        { type: "test/t" as const, n: 1 },
        {
          priority: 1,
          scheduled: now,
        },
      );
      QueueSql.enqueue(
        sql,
        { type: "test/t" as const, n: 2 },
        {
          priority: 1,
          scheduled: now,
        },
      );
      expect(waiting(sql, "test/t")).toEqual([now, now]);
    });
  });

  it("runs by the later time it kept, when it asks for itself later still as it runs", async () => {
    await withSql("queue-piles-rerun", (sql) => {
      const now = Date.now() + HOUR_MS;
      const ask = (at: number) =>
        QueueSql.enqueue(
          sql,
          { type: "test/r" },
          { priority: 1, scheduled: at },
        );
      ask(now + 30);
      ask(now + 5);
      const first = QueueSql.claim(sql, now + 5).claimed;
      if (first === undefined) throw new Error("nothing claimed");
      // A receiver that arms its own next step past the time it was also asked for.
      ask(now + 60);
      QueueSql.ack(sql, first);
      expect(
        sql
          .exec<{ scheduled: number; latest: number | null }>(
            "SELECT scheduled, latest FROM actor_queue WHERE type = 'test/r'",
          )
          .toArray(),
      ).toEqual([{ scheduled: now + 30, latest: now + 60 }]);
      // A replace as it runs sets the time exactly, as it does on a waiting row.
      ask(now + 90);
      const second = QueueSql.claim(sql, now + 30).claimed;
      if (second === undefined) throw new Error("nothing claimed");
      QueueSql.replace(
        sql,
        { type: "test/r" },
        { priority: 1, scheduled: now + 45 },
      );
      QueueSql.ack(sql, second);
      expect(waiting(sql, "test/r")).toEqual([now + 45]);
    });
  });

  it("follows a pack mark that moves later, so a step is never run after it", async () => {
    await withSql("queue-piles-pack-marks", (sql) => {
      const now = Date.now() + HOUR_MS;
      for (const at of [now + 10, now + 30, now + 20])
        CollectOps.armAt(sql, at);
      expect(waiting(sql, "packs/collect")).toEqual([now + 20]);
      expect(PacksSql.selectWork(sql, "collect")).toBe(now + 20);
    });
  });

  it("is one message however often an administrator asks for kept tips to go", async () => {
    await withSql("queue-piles-kept", (sql) => {
      const now = Date.now() + HOUR_MS;
      // One waits already, at background priority, for the window's end: the ask raises it.
      QueueSql.enqueue(
        sql,
        { type: "refs/expire-kept" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + HOUR_MS },
      );
      for (let i = 0; i < 5; i++)
        RefsSql.askExpireKept(sql, now, null, now + i);
      expect(waiting(sql, "refs/expire-kept")).toEqual([now]);
      expect(
        sql
          .exec<{ priority: number }>(
            "SELECT priority FROM actor_queue WHERE type = 'refs/expire-kept'",
          )
          .one().priority,
      ).toBe(Queue.PRIORITY_FOREGROUND);
    });
  });
});
