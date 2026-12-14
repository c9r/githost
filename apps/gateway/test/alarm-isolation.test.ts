// The Repo DO's alarm runs each of its passes on its own (repo.ts alarm): a repack whose engine
// is down used to throw out of the alarm, so pack collection, the sweep, storage reports, CI
// charges and retention never ran while it was down, and once Cloudflare's retries ran out the
// alarm was gone until something set it again.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { ALARM_RETRY_MS, type Repo, SYSTEM } from "../src/repo";

const DAY = 86_400_000;

describe("the Repo alarm's passes", () => {
  it("a repack that fails (no engine) leaves the later passes running and the alarm set", async () => {
    const repo = "ai-org/isolated";
    const stub = repoStub(env, repo);
    await stub.initRepo(
      {
        id: 99_101,
        owner: "ai-org",
        ownerType: "Organization",
        name: "isolated",
        visibility: "private",
        protected: [],
        createdAt: Date.now(),
      },
      repo,
      [],
      SYSTEM,
    );
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('key', 'r99101')");
      // Packs enough, overlapping, that the alarm plans a repack: the engine call fails, since
      // nothing answers at ENGINE_URL in unit tests.
      for (let i = 0; i < 12; i++)
        sql.exec(
          "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, 1, 100, 1, 'a', ?)",
          `r99101/${i}.pack`,
          Date.now(),
        );
      // A merged pack past its grace, for collection, the pass after the repack.
      const gone = "r99101/old.pack";
      await env.PACKS.put(`packs/${gone}`, "x");
      sql.exec(
        "INSERT INTO pack_garbage (key, at) VALUES (?, ?)",
        gone,
        Date.now() - DAY,
      );
      await state.storage.deleteAlarm();
      const before = Date.now();
      await inst.alarm();
      expect(
        sql.exec("SELECT count(*) AS n FROM packs").one().n,
        "the repack didn't happen",
      ).toBe(12);
      expect(
        sql.exec("SELECT count(*) AS n FROM pack_garbage").one().n,
        "collection ran after the failed repack",
      ).toBe(0);
      expect(await env.PACKS.head(`packs/${gone}`)).toBeNull();
      const at = await state.storage.getAlarm();
      expect(at, "the alarm comes back for the repack").not.toBeNull();
      expect(at ?? Infinity).toBeLessThanOrEqual(Date.now() + ALARM_RETRY_MS);
      expect(at ?? 0).toBeGreaterThanOrEqual(before);
    });
  });
});
