// The event log's window (events-window.ts): 90 days in rows, never a row the fan-out hasn't gone
// through, and older rows moved to R2 as segments, a page per step, on a real Repo's storage.
import { byOf } from "./fixtures/acts.ts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import * as EventsWindow from "../src/events/events-window.ts";
import type * as Events from "../src/events/events.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import { T0, withCollab } from "./fixtures/collab-world.ts";

const DAY = 24 * 3600_000;

const labelled = (n: number): Events.Def => ({
  type: "issues.label_created",
  actor: null,
  subject: { kind: "label", id: String(n) },
  payload: { name: "l" + String(n) },
});

const count = (access: Repo.ContextAccess, table: string): number =>
  access.context.sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM " + table)
    .one().n;

describe("the event log's window", () => {
  it("keeps 90 days in rows and moves what's older, once the fan-out has it, to a segment in R2", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const start = EventsSql.lastSeq(sql);
      for (let i = 1; i <= 3; i++)
        RecordEvent.event(access.context, labelled(i), T0 + i, byOf(sql));
      RecordEvent.event(access.context, labelled(4), T0 + 50 * DAY, byOf(sql));
      const now = T0 + 100 * DAY;
      // Nothing the fan-out hasn't gone through moves, however old.
      ReplicationOps.forgetPending(access.context);
      sql.exec(
        "UPDATE stream_fanout SET done = ?",
        (start + 1) * ReplicationOps.SLOTS + ReplicationOps.SLOTS - 1,
      );
      const held = await EventsWindow.moveExpired(access.context, now);
      expect(
        sql
          .exec<{ seq: number }>(
            "SELECT seq FROM repo_events ORDER BY seq LIMIT 1",
          )
          .one().seq,
      ).toBe(start + 2);
      // Then everything past 90 days does: the three old ones, not the one within the window.
      ReplicationOps.forgetPending(access.context);
      const next = await EventsWindow.moveExpired(access.context, now);
      expect(held).toBeDefined();
      expect(next).toBe(T0 + 50 * DAY + EventsWindow.EVENT_WINDOW_MS);
      const left = sql
        .exec<{ seq: number }>("SELECT seq FROM repo_events ORDER BY seq")
        .toArray()
        .map((r) => r.seq);
      expect(left).toEqual([start + 4]);
      const segments = sql
        .exec<{ key: string; first: number; last: number }>(
          "SELECT key, first_seq AS first, last_seq AS last FROM event_segments ORDER BY first_seq",
        )
        .toArray();
      expect(segments.at(-1)?.last).toBe(start + 3);
      const body = await env.packs.get(segments.at(-1)?.key ?? "");
      const lines = (await body?.text())?.trim().split("\n") ?? [];
      expect(lines.at(-1)).toContain('"l3"');
      // The newest row stays, however old: the log always knows its last seq.
      ReplicationOps.forgetPending(access.context);
      await EventsWindow.moveExpired(access.context, now + 365 * DAY);
      expect(count(access, "repo_events")).toBe(1);
      RecordEvent.event(access.context, labelled(5), now, byOf(sql));
      expect(EventsSql.lastSeq(sql)).toBe(start + 5);
    });
  });

  it("moves a page a step, and says the next is due at once while a page was full", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      access.context.storage.transactionSync(() => {
        for (let i = 0; i < EventsWindow.SEGMENT_ROWS + 5; i++)
          RecordEvent.event(access.context, labelled(i), T0, byOf(sql));
      });
      ReplicationOps.forgetPending(access.context);
      const now = T0 + 91 * DAY;
      const before = count(access, "repo_events");
      expect(await EventsWindow.moveExpired(access.context, now)).toBe(now);
      expect(before - count(access, "repo_events")).toBe(
        EventsWindow.SEGMENT_ROWS,
      );
      await EventsWindow.moveExpired(access.context, now);
      expect(count(access, "repo_events")).toBe(1);
      expect(sql.exec("SELECT COUNT(*) AS n FROM event_segments").one().n).toBe(
        2,
      );
    });
  });
});
