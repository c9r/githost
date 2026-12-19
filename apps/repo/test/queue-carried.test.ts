// The coalesced queue's migration (actor 0003) on storage that has the queue before it, with work
// waiting: githost.ai's objects have rows in the old table when it applies, and none may be lost.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as QueueSql from "@githost/lib/queue-sql";

const HOUR_MS = 3_600_000;

describe("the queue's rebuild, on an object with work waiting", () => {
  it("carries every message over, one row each, by its earliest time and again by its latest", async () => {
    await runInDurableObject(
      env.RepoDomain.getByName("queue-carried"),
      async (_instance, state: DurableObjectState) => {
        const sql = state.storage.sql;
        applyAspectMigrations(state.storage, QueueSql.migrations.slice(0, 2));
        const now = Date.now();
        const old = (
          type: string,
          payload: unknown,
          priority: number,
          scheduled: number,
          held?: { attempts: number; until: number },
          claimedAt?: number,
        ): void => {
          sql.exec(
            "INSERT INTO actor_queue (type, payload, priority, scheduled, attempts, heldUntil, claimedAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            type,
            JSON.stringify({ type, ...(payload as object) }),
            priority,
            scheduled,
            held?.attempts ?? 0,
            held?.until ?? null,
            claimedAt ?? null,
            now,
          );
        };
        // A sweep asked for three times; a purge at the window's end; one message that failed and
        // waits out its hold; one a drain had claimed when the deploy came; one at a priority the
        // queue no longer has.
        old("decisions/sweep", {}, 1, now + 3 * HOUR_MS);
        old("decisions/sweep", {}, 1, now + HOUR_MS);
        old("decisions/sweep", {}, 0, now + 2 * HOUR_MS);
        old("repo/purge", {}, 1, now + 24 * HOUR_MS);
        old("ci/prune", {}, 1, now - 1000, {
          attempts: 2,
          until: now + 60_000,
        });
        old(
          "packs/swap",
          { jobId: "j1" },
          0,
          now - 5000,
          undefined,
          now - 4000,
        );
        old("facts/write", {}, 7, now);
        // One that failed, and the same asked for afresh at the same time: the fresh one's run is kept.
        old("hooks/send", {}, 1, now + HOUR_MS, {
          attempts: 2,
          until: now + HOUR_MS,
        });
        old("hooks/send", {}, 1, now + HOUR_MS);
        applyAspectMigrations(state.storage, QueueSql.migrations);
        const rows = sql
          .exec<{
            type: string;
            payload: string;
            priority: number;
            scheduled: number;
            latest: number | null;
            attempts: number;
            heldUntil: number | null;
            lane: string;
          }>(
            "SELECT type, payload, priority, scheduled, latest, attempts, heldUntil, lane FROM actor_queue ORDER BY type",
          )
          .toArray();
        expect(rows).toEqual([
          {
            type: "ci/prune",
            payload: '{"type":"ci/prune"}',
            priority: 1,
            scheduled: now - 1000,
            latest: null,
            attempts: 2,
            heldUntil: now + 60_000,
            lane: "ci",
          },
          {
            type: "decisions/sweep",
            payload: '{"type":"decisions/sweep"}',
            priority: 0,
            scheduled: now + HOUR_MS,
            latest: now + 3 * HOUR_MS,
            attempts: 0,
            heldUntil: null,
            lane: "decisions",
          },
          {
            type: "facts/write",
            payload: '{"type":"facts/write"}',
            priority: 2,
            scheduled: now,
            latest: null,
            attempts: 0,
            heldUntil: null,
            lane: "facts",
          },
          {
            type: "hooks/send",
            payload: '{"type":"hooks/send"}',
            priority: 1,
            scheduled: now + HOUR_MS,
            latest: now + HOUR_MS,
            attempts: 2,
            heldUntil: now + HOUR_MS,
            lane: "hooks",
          },
          {
            type: "packs/swap",
            payload: '{"type":"packs/swap","jobId":"j1"}',
            priority: 0,
            scheduled: now - 5000,
            latest: null,
            attempts: 0,
            heldUntil: null,
            lane: "packs",
          },
          {
            type: "repo/purge",
            payload: '{"type":"repo/purge"}',
            priority: 1,
            scheduled: now + 24 * HOUR_MS,
            latest: null,
            attempts: 0,
            heldUntil: null,
            lane: "repo",
          },
        ]);
        // The queue takes it from there: the claimed one is first, then the facts write; the held
        // lane waits out its hold.
        QueueSql.forget(sql);
        const first = QueueSql.claim(sql, now).claimed;
        expect(first?.type).toBe("packs/swap");
        if (first === undefined) throw new Error("nothing claimed");
        QueueSql.ack(sql, first);
        const second = QueueSql.claim(sql, now).claimed;
        expect(second?.type).toBe("facts/write");
        if (second !== undefined) QueueSql.ack(sql, second);
        expect(QueueSql.claim(sql, now).claimed).toBeUndefined();
        await state.storage.deleteAlarm();
      },
    );
  });
});
