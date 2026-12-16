// The repository's retention, on a real Repo's storage: the event log's month, a page at a time, and
// who hears that the database is filling.
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as RetentionOps from "../src/retention/retention-ops.ts";
import * as RetentionSql from "../src/retention/retention-sql.ts";
import { T0, queued, withCollab } from "./fixtures/collab-world.ts";

const NOW = T0 + 40 * RetentionOps.DAY_MS;

/** `count` events at `at`, in the log alone. */
function events(
  access: Repo.ContextAccess,
  count: number,
  at: number,
  type: "issues.opened" | "protection.edited" = "issues.opened",
): void {
  for (let i = 0; i < count; i++)
    EventsSql.append(
      access.context.sql,
      {
        type,
        actor: null,
        subject: { kind: "issue", id: String(i) },
        payload: {},
      },
      at,
    );
}

const kept = (access: Repo.ContextAccess): number[] =>
  access.context.sql
    .exec<{ at: number }>("SELECT at FROM repo_events ORDER BY seq")
    .toArray()
    .map((r) => r.at);

const steps = (access: Repo.ContextAccess): number[] =>
  queued(access)
    .filter((m) => m.type === "retention/step")
    .map((m) => m.scheduled);

/** The drain's taking of what's queued. */
const take = (access: Repo.ContextAccess): void => {
  access.context.sql.exec("DELETE FROM actor_queue");
};

describe("the event log's retention", () => {
  it("goes a page a step, keeps a month, and looks again a day later", async () => {
    await withCollab(async (access) => {
      take(access);
      access.context.sql.exec("DELETE FROM repo_events");
      const recent = NOW - RetentionOps.EVENTS_KEEP_MS;
      events(access, RetentionOps.PRUNE_PAGE + 5, recent - 1);
      events(access, 2, recent);
      await RetentionOps.step(access.context, NOW);
      expect(kept(access)).toHaveLength(7);
      expect(steps(access)).toEqual([NOW]);
      take(access);
      await RetentionOps.step(access.context, NOW);
      expect(kept(access)).toEqual([recent, recent]);
      take(access);
      await RetentionOps.step(access.context, NOW);
      expect(steps(access)).toEqual([NOW + RetentionOps.DAY_MS]);
    });
  });

  it("keeps for good what only the log records, and reads past it once", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      sql.exec("DELETE FROM repo_events");
      const page = RetentionOps.PRUNE_PAGE;
      // More than a page of what stays, so a step that read it again would never get past it.
      events(access, page + 1, T0, "protection.edited");
      events(access, 3, T0);
      events(access, 1, NOW);
      for (let i = 0; i < 3; i++) {
        take(access);
        await RetentionOps.step(access.context, NOW);
      }
      const types = sql
        .exec<{ type: string; n: number }>(
          "SELECT type, COUNT(*) AS n FROM repo_events GROUP BY type ORDER BY type",
        )
        .toArray();
      expect(types).toEqual([
        { type: "issues.opened", n: 1 },
        { type: "protection.edited", n: page + 1 },
      ]);
      expect(steps(access)).toEqual([]);
    });
  });

  it("keeps the newest event, then stops until another is written", async () => {
    await withCollab(async (access) => {
      access.context.sql.exec("DELETE FROM repo_events");
      events(access, 3, T0);
      const last = EventsSql.lastSeq(access.context.sql);
      await RetentionOps.step(access.context, NOW);
      take(access);
      await RetentionOps.step(access.context, NOW);
      expect(EventsSql.lastSeq(access.context.sql)).toBe(last);
      expect(kept(access)).toHaveLength(1);
      expect(steps(access)).toEqual([]);
      RetentionOps.written(access.context, NOW);
      RetentionOps.written(access.context, NOW + 1);
      expect(steps(access)).toEqual([NOW + RetentionOps.DAY_MS]);
    });
  });
});

describe("a database that's filling", () => {
  it("is told to every site administrator once for each size it passes", async () => {
    await withCollab(async (access) => {
      const { context } = access;
      let admins: () => Promise<{ owner: string; ids: number[] }> = () =>
        Promise.reject(new Error("the directory is away"));
      const told: Repo.Context = {
        ...context,
        ports: {
          ...context.ports,
          directory: {
            ...context.ports.directory,
            siteAdmins: () => admins(),
          },
        },
      };
      const out = (): unknown[] =>
        context.sql
          .exec<{ dest: string; event: string }>(
            "SELECT dest, event FROM replication_out WHERE dest LIKE 'inbox:%' ORDER BY dest",
          )
          .toArray()
          .map((r) => [r.dest, JSON.parse(r.event) as unknown]);
      const size = context.sql.databaseSize;
      // Who they are can't be read: the next day's step tries again.
      await RetentionOps.warn(told, NOW, size);
      expect(out()).toEqual([]);
      expect(RetentionSql.selectWarned(context.sql)).toBe(0);
      admins = () => Promise.resolve({ owner: "acme", ids: [71, 72] });
      await RetentionOps.warn(told, NOW, size);
      await RetentionOps.warn(told, NOW + 1, size);
      expect(out()).toMatchObject(
        [71, 72].map((id) => [
          `inbox:${String(id)}@0`,
          {
            type: "inbox/delivery",
            delivery: {
              repo: null,
              reason: "account",
              subject: {
                type: "AccountNotice",
                title: expect.stringMatching(
                  /^acme\/.+'s database holds \d+\.\d GB\. At 10\.0 GB nothing more can be written/,
                ) as string,
              },
            },
          },
        ]),
      );
      // Far smaller than it was warned of, it's warned of again when it grows back.
      RetentionSql.setWarned(context.sql, size * 4);
      await RetentionOps.warn(told, NOW, size);
      expect(RetentionSql.selectWarned(context.sql)).toBeLessThan(size * 4);
    });
  });
});
