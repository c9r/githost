// Re-sending a whole table (remirror) is paged: a seed cursor per table, ≤ MIRROR_KEYS keys a step,
// by the primary key's index, never one statement over the table. The post-deploy sync advances a
// page once the outbox is empty, and counts a table still being re-sent as pending.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { registry } from "../src/env";
import { MIRROR_KEYS } from "../src/mirror";
import type { Registry } from "../src/registry";

const ROWS = MIRROR_KEYS * 2 + 37;
const BASE = 800_000_000;
const d1Count = async () =>
  (
    await env.accounts
      .withSession("first-primary")
      .prepare("SELECT count(*) AS n FROM account_reach WHERE id > ?")
      .bind(BASE)
      .first<{ n: number }>()
  )?.n ?? 0;
const sync = async () => {
  const r = await SELF.fetch("http://h/internal/mirror/sync", {
    method: "POST",
    headers: { "x-githost-secret": "s" },
  });
  expect(r.status).toBe(200);
  return (await r.json<{ pending: number }>()).pending;
};
const outbox = (reg: ReturnType<typeof registry>) =>
  runInDurableObject(
    reg,
    (_: Registry, state) =>
      state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM mirror_outbox")
        .one().n,
  );

describe("remirror pages a whole table", () => {
  it("queues nothing at once, then re-sends every row a page at a time", async () => {
    const reg = registry(env);
    // Rows the DO has, sent to D1, then lost from D1 (a database restored or replaced).
    await runInDurableObject(reg, (_: Registry, state) => {
      state.storage.sql.exec(
        "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) INSERT INTO account_reach (id, repos) SELECT ? + n, n FROM i",
        ROWS,
        BASE,
      );
    });
    for (let i = 0; i < 20 && (await sync()) > 0; i++);
    expect(await d1Count()).toBe(ROWS);
    await env.accounts
      .prepare("DELETE FROM account_reach WHERE id > ?")
      .bind(BASE)
      .run();

    const q = await reg.remirror();
    expect(q.queued).toBeGreaterThan(0); // tables, not rows
    // Nothing whole was copied: every table has a cursor, the outbox only what was already there.
    expect(await outbox(reg)).toBeLessThan(MIRROR_KEYS);
    const cursors = await runInDurableObject(
      reg,
      (_: Registry, state) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM mirror_seed")
          .one().n,
    );
    expect(cursors).toBe(q.queued);
    // Each sync: a flush, and with the outbox empty one seed page: never more than a page queued.
    let pending = 1;
    for (let i = 0; i < 200 && pending > 0; i++) {
      pending = await sync();
      expect(await outbox(reg)).toBeLessThanOrEqual(MIRROR_KEYS);
    }
    expect(pending).toBe(0);
    expect(await d1Count()).toBe(ROWS);
  });
});
