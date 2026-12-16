// The repository's retention, on a real Repo's storage: its daily step, and who hears that the database is filling.
import { describe, expect, it } from "vitest";
import type * as Repo from "../src/repo/repo.ts";
import * as RetentionOps from "../src/retention/retention-ops.ts";
import * as RetentionSql from "../src/retention/retention-sql.ts";
import { T0, queued, withCollab } from "./fixtures/collab-world.ts";

const NOW = T0 + 40 * RetentionOps.DAY_MS;

const steps = (access: Repo.ContextAccess): number[] =>
  queued(access)
    .filter((m) => m.type === "retention/step")
    .map((m) => m.scheduled);

/** The drain's taking of what's queued. */
const take = (access: Repo.ContextAccess): void => {
  access.context.sql.exec("DELETE FROM actor_queue");
};

describe("the daily step", () => {
  it("is queued once by what's written, and not again with nothing left to expire", async () => {
    await withCollab(async (access) => {
      take(access);
      RetentionSql.setDue(access.context.sql, null);
      RetentionOps.written(access.context, NOW);
      RetentionOps.written(access.context, NOW + 1);
      expect(steps(access)).toEqual([NOW + RetentionOps.DAY_MS]);
      take(access);
      await RetentionOps.step(access.context, NOW + RetentionOps.DAY_MS);
      expect(steps(access)).toEqual([]);
      // The next write queues it again, so a repository that grows is always looked at.
      RetentionOps.written(access.context, NOW + 2 * RetentionOps.DAY_MS);
      expect(steps(access)).toEqual([NOW + 3 * RetentionOps.DAY_MS]);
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
