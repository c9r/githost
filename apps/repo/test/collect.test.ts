// Collect in the Workers runtime (packs/collect-ops.ts): garbage packs deleted from R2 through the
// engine port once their grace has passed, a page at a time, their rows dropped once the delete
// answers; in a fork network, released to the ledger first.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub, SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as CollectOps from "../src/packs/collect-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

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

/** What the fakes saw and do: each delete's keys, and the ledger's answer. */
interface World {
  deleted: string[][];
  released: string[][];
  /** The engine's delete fails while set. */
  down: boolean;
  /** The ledger lets these go; every key when undefined. */
  deletable: ((keys: readonly string[]) => string[]) | undefined;
}

/** A constructed repository whose engine and fork ports are `world`'s. */
async function repository(repoId: number, world: World): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    const ports = instance.portsOf();
    instance.ports = {
      ...ports,
      engine: {
        ...noEngine,
        deletePacks(_repo, keys) {
          if (world.down)
            return Promise.reject(new Error("engine unreachable"));
          world.deleted.push([...keys]);
          return Promise.resolve(keys.length);
        },
      },
      forks: {
        ...ports.forks,
        release(_networkId, _repoId, keys) {
          world.released.push([...keys]);
          return Promise.resolve(
            world.deletable === undefined ? [...keys] : world.deletable(keys),
          );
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
      name: "collect" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
}

const world = (): World => ({
  deleted: [],
  released: [],
  down: false,
  deletable: undefined,
});

const queued = (sql: SqlStorage): number =>
  sql.exec("SELECT 1 FROM actor_queue WHERE type = 'packs/collect'").toArray()
    .length;

const rows = (sql: SqlStorage): string[] =>
  sql
    .exec<{ key: string }>("SELECT key FROM pack_garbage ORDER BY key")
    .toArray()
    .map((r) => r.key);

/** Age every garbage row past the grace, and make the mark due. */
function ripen(sql: SqlStorage): void {
  sql.exec(
    "UPDATE pack_garbage SET at = at - ?",
    PacksSql.COLLECT_GRACE_MS + 1,
  );
  sql.exec("UPDATE pack_work SET due_at = 0 WHERE name = 'collect'");
}

describe("collect", () => {
  it("deletes garbage past its grace, once, and keeps what's listed again", async () => {
    const w = world();
    await repository(9301, w);
    await inRepo(9301, async (c) => {
      const now = Date.now();
      c.storage.transactionSync(() => {
        PacksSql.insertGarbage(c.sql, "r9301/a.pack", "repacked", now);
        PacksSql.insertGarbage(c.sql, "r9301/b.pack", "rewritten", now);
        PacksSql.insertGarbage(c.sql, "r9301/c.pack", "job refused", now);
        PacksSql.insertGarbage(c.sql, "r1/elsewhere.pack", "a bad row", now);
        // c is listed again (a key a later swap listed): it stays.
        listPack(
          c.sql,
          {
            key: "r9301/c.pack",
            objects: 1,
            bytes: 1,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          now,
        );
      });
      // Armed once, for the grace.
      expect(queued(c.sql)).toBe(1);
      expect(PacksSql.selectWork(c.sql, "collect")).toBe(
        now + PacksSql.COLLECT_GRACE_MS,
      );
      // Before the grace: nothing.
      await CollectOps.collect(c);
      expect(w.deleted).toEqual([]);

      ripen(c.sql);
      await CollectOps.collect(c);
      expect(w.deleted).toEqual([["r9301/a.pack", "r9301/b.pack"]]);
      expect(rows(c.sql)).toEqual(["r9301/c.pack"]);
      // c is still garbage, so the mark stays armed for it.
      expect(PacksSql.selectWork(c.sql, "collect")).toBeDefined();

      c.sql.exec("DELETE FROM pack_garbage");
      ripen(c.sql);
      await CollectOps.collect(c);
      expect(PacksSql.selectWork(c.sql, "collect")).toBe(undefined);
      expect(w.deleted).toHaveLength(1);
    });
  });

  it("goes a page at a time, and the next page at once", async () => {
    const w = world();
    await repository(9302, w);
    await inRepo(9302, async (c) => {
      c.storage.transactionSync(() => {
        for (let i = 0; i <= CollectOps.COLLECT_PAGE; i++)
          PacksSql.insertGarbage(
            c.sql,
            `r9302/${String(i).padStart(4, "0")}.pack`,
            "repacked",
            1,
          );
      });
      ripen(c.sql);
      const before = Date.now();
      await CollectOps.collect(c);
      expect(w.deleted.map((d) => d.length)).toEqual([CollectOps.COLLECT_PAGE]);
      expect(PacksSql.selectWork(c.sql, "collect")).toBeLessThanOrEqual(
        Date.now(),
      );
      expect(PacksSql.selectWork(c.sql, "collect")).toBeGreaterThanOrEqual(
        before,
      );
      await CollectOps.collect(c);
      expect(w.deleted.map((d) => d.length)).toEqual([
        CollectOps.COLLECT_PAGE,
        1,
      ]);
      expect(rows(c.sql)).toEqual([]);
    });
  });

  it("keeps the rows and backs off when the delete fails", async () => {
    const w = world();
    await repository(9303, w);
    await inRepo(9303, async (c) => {
      c.storage.transactionSync(() => {
        PacksSql.insertGarbage(c.sql, "r9303/a.pack", "repacked", 1);
      });
      ripen(c.sql);
      w.down = true;
      await CollectOps.collect(c);
      expect(rows(c.sql)).toEqual(["r9303/a.pack"]);
      expect(PacksSql.selectCount(c.sql, "collect-failures")).toBe(1);
      expect(PacksSql.selectWork(c.sql, "collect")).toBeGreaterThan(Date.now());
      w.down = false;
      c.sql.exec("UPDATE pack_work SET due_at = 0 WHERE name = 'collect'");
      await CollectOps.collect(c);
      expect(w.deleted).toEqual([["r9303/a.pack"]]);
      expect(PacksSql.selectCount(c.sql, "collect-failures")).toBe(0);
    });
  });

  it("in a fork network, deletes only what the ledger lets go", async () => {
    const w = world();
    w.deletable = (keys) => keys.filter((k) => k !== "r9304/borrowed.pack");
    await repository(9304, w);
    await inRepo(9304, async (c) => {
      c.storage.transactionSync(() => {
        ForksSql.setNetwork(c.sql, 3);
        PacksSql.insertGarbage(c.sql, "r9304/borrowed.pack", "repacked", 1);
        PacksSql.insertGarbage(c.sql, "r9304/mine.pack", "repacked", 1);
      });
      ripen(c.sql);
      await CollectOps.collect(c);
      expect(w.released).toEqual([["r9304/borrowed.pack", "r9304/mine.pack"]]);
      expect(w.deleted).toEqual([["r9304/mine.pack"]]);
      // The ledger holds the borrowed one now (an orphan its last borrower deletes).
      expect(rows(c.sql)).toEqual([]);
    });
  });
});
