// The orphan sweep in the Workers runtime (packs/orphans-ops.ts): a job's start marks a pass two
// ages on; the pass lists the repository's packs, then its code search segments, a page at a time
// through the engine port, and makes garbage of those no row names that are older than the age.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub, SqlStorage } from "@cloudflare/workers-types";
import type { ListPage } from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as OrphansOps from "../src/packs/orphans-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as SearchSql from "../src/search/search-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const AGE = OrphansOps.ORPHAN_AGE_MS;

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

/** What R2 holds under the prefix, listed `per` a page; each list's cursor recorded. */
interface Stored {
  objects: ListPage["objects"];
  /** What it holds under `search/<repo>/` (`area: "search"`). */
  segments?: ListPage["objects"] | undefined;
  per: number;
  /** Each list's cursor, a search list's as `search:<cursor>`. */
  cursors: (string | null)[];
  /** The list fails while set. */
  down: boolean;
}

/** A constructed repository whose engine lists `stored`. */
async function repository(repoId: number, stored: Stored): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        listPacks(_repo, cursor, area) {
          if (stored.down)
            return Promise.reject(new Error("engine unreachable"));
          stored.cursors.push(
            area === "search" ? `search:${String(cursor)}` : cursor,
          );
          const all =
            area === "search" ? (stored.segments ?? []) : stored.objects;
          const from = cursor === null ? 0 : Number(cursor);
          const to = from + stored.per;
          return Promise.resolve({
            objects: all.slice(from, to),
            cursor: to < all.length ? String(to) : null,
          });
        },
      },
    };
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "orphans" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
}

const queued = (sql: SqlStorage): number =>
  sql.exec("SELECT 1 FROM actor_queue WHERE type = 'packs/orphans'").toArray()
    .length;

const garbage = (sql: SqlStorage): string[] =>
  sql
    .exec<{ key: string }>("SELECT key FROM pack_garbage ORDER BY key")
    .toArray()
    .map((r) => r.key);

/** Make the sweep's mark due now. */
const due = (sql: SqlStorage): void => {
  sql.exec("UPDATE pack_work SET due_at = 0 WHERE name = 'orphans'");
};

describe("the orphan sweep", () => {
  it("collects the old packs no row names, a page at a time, and marks the next pass", async () => {
    const now = Date.now();
    const old = now - AGE - 60_000;
    const at = (key: string, uploaded: number) => ({
      key,
      uploaded,
      size: 100,
    });
    const stored: Stored = {
      objects: [
        at("r9311/1-listed.pack", old),
        at("r9311/2-garbage.pack", old),
        at("r9311/3-collect.pack", old),
        at("r9311/4-extra.pack", old),
        at("r9311/5-orphan.pack", old),
        at("r9311/6-young.pack", now),
        at("r9311/7-roots.roots", old),
        at("r9311/8-orphan.pack", old),
        at("r9311/cover-9-serving.pack", old),
        // A whole cover built as a flight: its parts are named by its row's prefix.
        at("r9311/cover-10-flight/0", old),
        at("r9311/cover-10-flight/1", old),
        at("r9311/cover-11-lost/0", old),
      ],
      segments: [
        at("search/r9311/1-manifest.seg", old),
        at("search/r9311/2-superseded.seg", old),
        at("search/r9311/3-orphan.seg", old),
        at("search/r9311/4-young.seg", now),
        at("search/r9311/5-other.tmp", old),
      ],
      per: 3,
      cursors: [],
      down: false,
    };
    await repository(9311, stored);
    await inRepo(9311, async (c) => {
      c.storage.transactionSync(() => {
        listPack(
          c.sql,
          {
            key: "r9311/1-listed.pack",
            objects: 1,
            bytes: 100,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          now,
        );
        PacksSql.insertGarbage(c.sql, "r9311/2-garbage.pack", "repacked", now);
        // A base serving clones for longer than the sweep's age: a cover row names it.
        c.sql.exec(
          "INSERT INTO pack_covers (job_id, kind, ref, tip, base_id, state, key, packs, log_seq, started_at, deadline) VALUES ('j9', 'base', 'refs/heads/main', ?, NULL, 'ready', 'r9311/cover-9-serving.pack', '[]', 0, ?, ?)",
          "a".repeat(40),
          old,
          old,
        );
        c.sql.exec(
          "INSERT INTO pack_covers (job_id, kind, ref, tip, base_id, state, key, flight_size, parts, packs, log_seq, started_at, deadline) VALUES ('j10', 'rest', NULL, NULL, NULL, 'ready', 'r9311/cover-10-flight', 8388608, 2, '[]', 0, ?, ?)",
          old,
          old,
        );
        // A rewrite to collect again: its key and extras are stored, named by nothing else.
        PacksSql.setCollect(c.sql, {
          pick: "r9311/1-listed.pack",
          key: "r9311/3-collect.pack",
          extras: ["r9311/4-extra.pack"],
          older: [],
        });
        SearchSql.swap(
          c.sql,
          null,
          {
            indexed: "a".repeat(40),
            segments: [
              { key: "search/r9311/1-manifest.seg", docs: 1, bytes: 100 },
            ],
            stats: {},
          },
          now,
        );
        PacksSql.insertGarbage(
          c.sql,
          "search/r9311/2-superseded.seg",
          "superseded segment",
          now,
        );
      });

      // A job's start marks a pass two ages on, with its message; a second marks the next.
      c.storage.transactionSync(() => {
        OrphansOps.noteWriter(c.sql, now);
      });
      expect(PacksSql.selectWork(c.sql, "orphans")).toBe(now + 2 * AGE);
      expect(queued(c.sql)).toBe(1);
      c.storage.transactionSync(() => {
        OrphansOps.noteWriter(c.sql, now + 1);
      });
      expect(PacksSql.selectWork(c.sql, "orphans")).toBe(now + 2 * AGE);
      expect(queued(c.sql)).toBe(1);

      // Not yet due: nothing listed.
      await OrphansOps.sweep(c);
      expect(stored.cursors).toEqual([]);

      // Due: four pages of packs, then two of segments, each step one list, paging on at once.
      due(c.sql);
      for (let i = 0; i < 6; i++) await OrphansOps.sweep(c);
      expect(stored.cursors).toEqual([
        null,
        "3",
        "6",
        "9",
        "search:null",
        "search:3",
      ]);
      expect(garbage(c.sql)).toEqual([
        "r9311/2-garbage.pack",
        "r9311/5-orphan.pack",
        "r9311/8-orphan.pack",
        "r9311/cover-11-lost/0",
        "search/r9311/2-superseded.seg",
        "search/r9311/3-orphan.seg",
      ]);
      // Past the grace already: the next collect takes them.
      const [row] = c.sql
        .exec<{ at: number }>(
          "SELECT at FROM pack_garbage WHERE key = 'r9311/5-orphan.pack'",
        )
        .toArray();
      expect(row?.at).toBeLessThanOrEqual(
        Date.now() - PacksSql.COLLECT_GRACE_MS,
      );
      // The job started while the pass was due marks the next, two ages on from it.
      expect(PacksSql.selectWork(c.sql, "orphans")).toBe(now + 1 + 2 * AGE);
      expect(PacksSql.selectWorkCursor(c.sql, "orphans")).toBeNull();
      expect(PacksSql.selectWork(c.sql, "orphans-last")).toBeUndefined();
      expect(PacksSql.selectWork(c.sql, "orphans-search")).toBeUndefined();

      // That pass, with no job since, ends with no mark.
      due(c.sql);
      for (let i = 0; i < 6; i++) await OrphansOps.sweep(c);
      expect(PacksSql.selectWork(c.sql, "orphans")).toBeUndefined();
    });
  });

  it("tries a failed list again later, and keeps its place", async () => {
    const stored: Stored = { objects: [], per: 3, cursors: [], down: true };
    await repository(9312, stored);
    await inRepo(9312, async (c) => {
      const now = Date.now();
      c.storage.transactionSync(() => {
        OrphansOps.noteWriter(c.sql, now);
        PacksSql.setWorkCursor(c.sql, "orphans", "6");
      });
      due(c.sql);
      await OrphansOps.sweep(c);
      const next = PacksSql.selectWork(c.sql, "orphans");
      expect(next).toBeGreaterThan(now);
      expect(next).toBeLessThan(now + AGE);
      expect(PacksSql.selectWorkCursor(c.sql, "orphans")).toBe("6");
      stored.down = false;
      due(c.sql);
      await OrphansOps.sweep(c);
      expect(stored.cursors).toEqual(["6"]);
    });
  });
});
