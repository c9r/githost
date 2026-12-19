// A message asked for again by another request while it runs, on a real Repo: the drain and each
// request read the object's storage afresh (this.ctx.storage.sql), and the queue keeps what's running
// in memory keyed by that storage, so an ask that comes in while the receiver waits on a call must
// find the run it belongs to and run it again after. A wake that ends before the run does still
// runs the message, from its row.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import type * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";

const HOUR_MS = 3_600_000;
const MESSAGE = { type: "test/fanout" } as const;
const ASK: Queue.EnqueueParams = { priority: 1 };

/** Each request into the object, reading its storage afresh as a Domain's request and drain do. */
async function inObject<T>(
  name: string,
  fn: (sql: SqlStorage, state: DurableObjectState) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(
    env.RepoDomain.getByName(name),
    async (_instance, state: DurableObjectState) =>
      fn(state.storage.sql, state),
  );
}

const rows = (sql: SqlStorage): { messageId: number; scheduled: number }[] =>
  sql
    .exec<{ messageId: number; scheduled: number }>(
      "SELECT messageId, scheduled FROM actor_queue WHERE type = ?",
      MESSAGE.type,
    )
    .toArray();

/** A promise and the function that settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe("a message asked for by another request while it runs", () => {
  it("is the same storage to every request, as the queue's memory needs", async () => {
    const name = "queue-rerun-same";
    const first = await inObject(name, (sql) => sql);
    const second = await inObject(name, (sql, state) => {
      expect(state.storage.sql).toBe(sql);
      return sql;
    });
    expect(second).toBe(first);
  });

  it("runs again when the ask comes while the receiver waits on a call", async () => {
    const name = "queue-rerun-await";
    await inObject(name, (sql, state) => {
      applyAspectMigrations(state.storage, MIGRATIONS);
      QueueSql.ensure(sql, MESSAGE, ASK);
    });
    const called = gate();
    const answered = gate();
    // The drain's request: claims, then waits on its call (the fan-out's sends), with the object's
    // input open to other requests as a real await leaves it.
    const run = inObject(name, async (sql) => {
      const { claimed } = QueueSql.claim(sql, Date.now());
      if (claimed === undefined) throw new Error("nothing claimed");
      const before = rows(sql)[0]?.messageId;
      called.open();
      await answered.wait;
      // Case 2: the receiver returns as it read, without asking for itself again.
      QueueSql.ack(sql, claimed);
      return before;
    });
    await called.wait;
    // Case 1: another request's write ensures the same message while it's claimed.
    await inObject(name, (sql) => {
      QueueSql.ensure(sql, MESSAGE, ASK);
      expect(rows(sql)).toHaveLength(1);
    });
    answered.open();
    const before = await run;
    await inObject(name, async (sql, state) => {
      const after = rows(sql);
      expect(after).toHaveLength(1);
      // A new message in the line: the run that follows the ask.
      expect(after[0]?.messageId).not.toBe(before);
      expect(QueueSql.claim(sql, Date.now()).claimed?.type).toBe(MESSAGE.type);
      QueueSql.unclaim(sql);
      await state.storage.deleteAlarm();
    });
  });

  it("goes when nothing asked for it while it ran", async () => {
    const name = "queue-rerun-none";
    await inObject(name, (sql, state) => {
      applyAspectMigrations(state.storage, MIGRATIONS);
      QueueSql.ensure(sql, MESSAGE, ASK);
    });
    const claimed = await inObject(name, (sql) => {
      const c = QueueSql.claim(sql, Date.now()).claimed;
      if (c === undefined) throw new Error("nothing claimed");
      return c;
    });
    await inObject(name, async (sql, state) => {
      QueueSql.ack(sql, claimed);
      expect(rows(sql)).toHaveLength(0);
      await state.storage.deleteAlarm();
    });
  });

  it("runs from its row when the wake ends before the run does", async () => {
    const name = "queue-rerun-evicted";
    await inObject(name, (sql, state) => {
      applyAspectMigrations(state.storage, MIGRATIONS);
      QueueSql.ensure(sql, MESSAGE, ASK);
      const { claimed } = QueueSql.claim(sql, Date.now());
      expect(claimed?.type).toBe(MESSAGE.type);
      // Case 3: asked for again, now and for later, then the object is gone before the ack.
      QueueSql.ensure(sql, MESSAGE, ASK);
      QueueSql.ensure(sql, MESSAGE, {
        ...ASK,
        scheduled: Date.now() + HOUR_MS,
      });
      QueueSql.forget(sql);
    });
    await inObject(name, async (sql, state) => {
      // Its row was never taken: the next wake claims it again, now.
      const { claimed } = QueueSql.claim(sql, Date.now());
      expect(claimed?.type).toBe(MESSAGE.type);
      QueueSql.unclaim(sql);
      await state.storage.deleteAlarm();
    });
  });
});
