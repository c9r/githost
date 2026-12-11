// Retention (src/retention.ts, docs/RETENTION.md): what githost keeps only for a while goes in
// bounded alarm pages, judged by each row's own time.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStub, repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import type { Account } from "../src/accounts/account";
import { OUTBOX_KEEP_MS, PRUNE_PAGE, pruneOutbox, prunedThrough } from "../src/events/emit";
import { CI_EVENTS_KEEP_MS, pruneCiEvents } from "../src/ci/events";
import { searchDocs } from "../src/issues/search";

const DAY = 86_400_000;

type Ev = { seq: number; sent: number; at: number };
const rows = (sql: SqlStorage) => sql.exec<Ev>("SELECT seq, sent, at FROM repo_events ORDER BY seq").toArray();

/** `n` events at `at`, sent or not, written straight into the outbox. */
function put(sql: SqlStorage, n: number, at: number, sent: 0 | 1) {
  for (let i = 0; i < n; i++) sql.exec("INSERT INTO repo_events (type, actor, at, payload, sent) VALUES ('push', '{}', ?, '{}', ?)", at, sent);
}

describe("outbox prune", () => {
  it("deletes sent events past 7 days a page at a time, never unsent ones, never the newest", async () => {
    await runInDurableObject(repoStub(env, "ret/outbox"), (_: Repo, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      const old = now - OUTBOX_KEEP_MS - DAY;
      put(sql, 3, old, 0); // unsent (the queue refused them): they stay however old
      put(sql, PRUNE_PAGE + 500, old, 1);
      put(sql, 2, now - DAY, 1); // inside the window
      put(sql, 1, old, 1); // late but old: it waits behind the younger ones
      put(sql, 1, old, 1); // the newest: kept, it carries the seq
      const top = rows(sql).at(-1)!.seq;

      expect(pruneOutbox(sql, now)).toBe(now); // a full page: come back
      expect(rows(sql).filter((r) => r.sent === 1).length).toBe(500 + 4);
      // The next page stops at the first event still inside the window, and says when it's due.
      expect(pruneOutbox(sql, now)).toBe(now - DAY + OUTBOX_KEEP_MS);
      const left = rows(sql);
      expect(left.filter((r) => r.sent === 0).length).toBe(3);
      expect(left.filter((r) => r.sent === 1).map((r) => r.at)).toEqual([now - DAY, now - DAY, old, old]);
      expect(left.at(-1)!.seq).toBe(top);
      expect(prunedThrough(sql)).toBe(left.find((r) => r.sent === 1)!.seq - 1);

      // Eight days on, everything sent goes but the newest; then nothing is due.
      expect(pruneOutbox(sql, now + 8 * DAY)).toBeNull();
      expect(rows(sql).filter((r) => r.sent === 1).map((r) => r.seq)).toEqual([top]);
      expect(pruneOutbox(sql, now + 9 * DAY)).toBeNull();
    });
  });

  it("runs from the Repo DO's alarm and keeps the alarm set for the next page", async () => {
    const stub = repoStub(env, "ret/alarm");
    const now = Date.now();
    await runInDurableObject(stub, async (_: Repo, state) => {
      const sql = state.storage.sql;
      put(sql, 10, now - OUTBOX_KEEP_MS - DAY, 1);
      put(sql, 1, now - DAY, 1);
      put(sql, 1, now, 1);
      await state.storage.setAlarm(now);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_: Repo, state) => {
      expect(rows(state.storage.sql).length).toBe(2);
      const due = state.storage.sql.exec<{ due: number }>("SELECT due FROM _retention WHERE pass = 'outbox'").one().due;
      expect(due).toBe(now - DAY + OUTBOX_KEEP_MS);
      const alarm = await state.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeLessThanOrEqual(due);
    });
  });

  it("runs from an organization's Account DO alarm", async () => {
    const stub = accountStub(env, "ret-org");
    const now = Date.now();
    await runInDurableObject(stub, async (_: Account, state) => {
      put(state.storage.sql, 5, now - OUTBOX_KEEP_MS - DAY, 1);
      put(state.storage.sql, 1, now, 1);
      await state.storage.setAlarm(now);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runInDurableObject(stub, (_: Account, state) => rows(state.storage.sql).length)).toBe(1);
  });

  it("sends a search cursor behind the prune back for a full pass", async () => {
    await runInDurableObject(repoStub(env, "ret/search"), (_: Repo, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      put(sql, 5, now - OUTBOX_KEEP_MS - DAY, 1);
      put(sql, 1, now, 1);
      pruneOutbox(sql, now);
      const through = prunedThrough(sql);
      expect(through).toBeGreaterThan(0);
      expect(searchDocs(sql, through - 1, null)).toMatchObject({ next: 0, restart: true, more: true });
      expect(searchDocs(sql, through, null)).toMatchObject({ next: null, restart: false });
    });
  });
});

describe("CI events window", () => {
  it("keeps 90 days, and a cursor older than that gets 410", async () => {
    const stub = repoStub(env, "ret/ci");
    await runInDurableObject(stub, async (inst: Repo, state) => {
      // CI makes its tables on first use.
      await inst.ci("events", { repo: "ret/ci", after: 0, limit: 100 });
      const sql = state.storage.sql;
      const now = Date.now();
      const add = (at: number) => sql.exec("INSERT INTO ci_events (type, action, actor, at, payload) VALUES ('status', NULL, '{}', ?, '{}')", at);
      for (let i = 0; i < 4; i++) add(now - CI_EVENTS_KEEP_MS - DAY);
      add(now - DAY);
      expect(pruneCiEvents(sql, now)).toBe(now - DAY + CI_EVENTS_KEEP_MS);
      const kept = sql.exec<{ seq: number }>("SELECT seq FROM ci_events").toArray().map((r) => r.seq);
      expect(kept.length).toBe(1);
      expect(await inst.ci("events", { repo: "ret/ci", after: 1, limit: 100 })).toMatchObject({ $error: 410 });
      expect(await inst.ci("events", { repo: "ret/ci", after: kept[0] - 1, limit: 100 })).toHaveLength(1);
      expect(await inst.ci("events", { repo: "ret/ci", after: 0, limit: 100 })).toHaveLength(1);
    });
  });
});
