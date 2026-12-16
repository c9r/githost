// Work that's asked for again and again has one message waiting, on a real Repo's storage: each ask
// here is one a busy day repeats (a push, an ended job, an administrator), and what's counted is the
// queue's rows.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import * as SearchOps from "../src/search/search-ops.ts";

const HOUR_MS = 3_600_000;

/** Run `fn` on the storage of a Repo of its own, whose first request applied its migrations. */
async function withSql(
  name: string,
  fn: (sql: SqlStorage) => void,
): Promise<void> {
  const stub = env.RepoDomain.getByName(name);
  await (await stub.fetch("https://repo/")).text();
  await runInDurableObject(
    stub,
    async (_instance, state: DurableObjectState) => {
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
      const ask = (type: string, scheduled: number) =>
        QueueSql.ensure(sql, { type }, { priority: 1, scheduled });
      ask("test/a", now);
      ask("test/b", now + 1);
      ask("test/a", now + 2);
      expect(waiting(sql, "test/a")).toEqual([now]);
      ask("test/b", now - 1);
      expect(waiting(sql, "test/b")).toEqual([now - 1]);
      // One that's running has read what it covers: an ask since then needs another.
      expect(QueueSql.claim(sql, now)?.type).toBe("test/b");
      ask("test/b", now + 3);
      expect(waiting(sql, "test/b")).toEqual([now - 1, now + 3]);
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

  it("is one message however often an administrator asks for kept tips to go", async () => {
    await withSql("queue-piles-kept", (sql) => {
      const now = Date.now() + HOUR_MS;
      // One waits already, at background priority, for the window's end: the ask raises it.
      QueueSql.enqueue(
        sql,
        { type: "refs/expire-kept" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + HOUR_MS },
      );
      for (let i = 0; i < 5; i++) RefsSql.askExpireKept(sql, now, now + i);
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
