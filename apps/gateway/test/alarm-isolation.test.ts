// The Repo DO's alarm runs each of its passes on its own (repo.ts alarm): a repack whose engine
// is down used to throw out of the alarm, so pack collection, the sweep, storage reports, CI
// charges and retention never ran while it was down, and once Cloudflare's retries ran out the
// alarm was gone until something set it again.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin, repoStub, tenantStub } from "../src/env";
import type { Account } from "../src/accounts/account";
import type { Tenant } from "../src/tenant";
import { envOf, patchEnv } from "./interleave";
import { type Repo, SYSTEM } from "../src/repo";
import { RETRY_FIRST_MS as ALARM_RETRY_MS } from "../src/retention";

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
      await env.packs.put(`packs/${gone}`, "x");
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
      expect(await env.packs.head(`packs/${gone}`)).toBeNull();
      const at = await state.storage.getAlarm();
      expect(at, "the alarm comes back for the repack").not.toBeNull();
      expect(at ?? Infinity).toBeLessThanOrEqual(Date.now() + ALARM_RETRY_MS);
      expect(at ?? 0).toBeGreaterThanOrEqual(before);
    });
  });
});

describe("a pass that keeps failing", () => {
  it("Tenant: a home that can't receive backs off on its own, and the others are delivered", async () => {
    const stub = tenantStub(env, 99_901);
    const calls: number[] = [];
    await runInDurableObject(stub, async (inst: Tenant, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT OR REPLACE INTO tenant_meta (k, v) VALUES ('tenant', '99901')",
      );
      // Home 7's items are the oldest, and more than the look at the oldest items reaches.
      const item = JSON.stringify({ k: "view", login: "x", rid: 1, at: 1 });
      sql.exec(
        "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 2100) INSERT INTO outbox (home, item) SELECT 7, ? FROM c",
        item,
      );
      sql.exec("INSERT INTO outbox (home, item) VALUES (8, ?)", item);
      const real = envOf(inst).TENANT;
      patchEnv(inst, {
        TENANT: {
          idFromName: (n: string) => real.idFromName(n),
          get: (id: DurableObjectId) => ({
            receive: (to: number) => {
              calls.push(to);
              return to === 7
                ? Promise.reject(new Error("home 7 is down"))
                : Promise.resolve();
            },
            ...{ id },
          }),
        },
      });
      await state.storage.deleteAlarm();
      await inst.alarm();
      const left = (home: number) =>
        sql.exec("SELECT count(*) AS n FROM outbox WHERE home = ?", home).one()
          .n;
      expect(left(8), "home 8 delivered past home 7's backlog").toBe(0);
      expect(left(7)).toBe(2100);
      const r = sql
        .exec<{ due: number }>(
          "SELECT due FROM _retention WHERE pass = 'alarm:deliver 7'",
        )
        .one();
      // Its first failure: backing off a minute.
      expect(r.due).toBeGreaterThan(Date.now() + 30_000);
      expect(r.due).toBeLessThanOrEqual(Date.now() + ALARM_RETRY_MS);
      // Backing off: the next turn doesn't call it, and the alarm doesn't spin for it.
      calls.length = 0;
      await inst.alarm();
      expect(calls).not.toContain(7);
      const at = (await state.storage.getAlarm()) ?? 0;
      expect(at).toBeGreaterThan(Date.now() + 30_000);
      expect(at).toBeLessThanOrEqual(r.due);
    });
  });

  it("Account: a job that keeps failing holds back none of the jobs after it", async () => {
    await SELF.fetch("http://h/api/users", {
      method: "POST",
      headers: {
        authorization: "Bearer test-admin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ login: "iso-person" }),
    });
    const stub = accountStubByLogin(env, "iso-person");
    await runInDurableObject(stub, async (inst: Account, state) => {
      const sql = state.storage.sql;
      // Two jobs pending: a cascade (first in order) that fails, and a re-chain after it.
      sql.exec(
        "UPDATE account SET cascade = ?, rechain_after = ''",
        JSON.stringify({ by: { login: "x" }, started_at: 1, after: 0 }),
      );
      let rechained = 0;
      Reflect.set(inst, "cascadeWork", () =>
        Promise.reject(new Error("a child can't answer")),
      );
      Reflect.set(inst, "rechainWork", () => {
        rechained++;
        sql.exec("UPDATE account SET rechain_after = NULL");
        return Promise.resolve();
      });
      await inst.alarm();
      await inst.alarm();
      expect(rechained, "the re-chain ran while the cascade backed off").toBe(
        1,
      );
      // The cascade backs off from its first failure: a minute.
      const due = sql
        .exec<{ due: number }>(
          "SELECT due FROM _retention WHERE pass = 'alarm:cascade'",
        )
        .one().due;
      expect(due).toBeGreaterThan(Date.now() + 30_000);
      expect(due).toBeLessThanOrEqual(Date.now() + ALARM_RETRY_MS);
    });
  });
});
