// An owner's agents at MAX_AGENTS (10,000): the count is kept (no COUNT(*) per add), the list
// reads one page by its primary key, and the cap holds at 10,000 and refuses the 10,001st.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin } from "../src/env";
import {
  type Account,
  initAgentsCount,
  MAX_AGENTS,
} from "../src/accounts/account";

describe("an owner's agents at the cap", () => {
  it("adds up to MAX_AGENTS, refuses one past it, frees a place on drop, and pages by key", async () => {
    expect(MAX_AGENTS).toBe(10_000);
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "cap-owner")),
      (a: Account, state) => {
        const sql = state.storage.sql;
        // 9,999 agents already (seeded in one statement), the kept count with them.
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO agents (login_lc, login, created_at) SELECT printf('a%05d', i), printf('a%05d', i), 0 FROM n`,
          MAX_AGENTS - 1,
        );
        sql.exec(
          "UPDATE counters SET v = ? WHERE k = 'agents'",
          MAX_AGENTS - 1,
        );
        expect(a.addAgent("last-one")).toBe("ok");
        expect(a.agentCount()).toBe(MAX_AGENTS);
        expect(a.addAgent("one-past")).toBe("full");
        expect(a.addAgent("a00001")).toBe("exists");
        a.dropAgent("a00001");
        a.dropAgent("a00001"); // gone already: the count doesn't move twice
        expect(a.agentCount()).toBe(MAX_AGENTS - 1);
        expect(a.addAgent("one-past")).toBe("ok");
        // A page: at most 101 rows cross the call, by cursor or by offset.
        expect(a.agents("", 101).length).toBe(101);
        const deep = a.agents("", 31, 9_990);
        expect(deep.length).toBe(10);
        expect(a.agents("a09990", 31).map((x) => x.login)[0]).toBe("a09991");
        // The page query seeks the primary key; nothing scans the table.
        const plan = sql
          .exec<{ detail: string }>(
            "EXPLAIN QUERY PLAN SELECT login, id, name, created_at, revoked FROM agents WHERE login_lc > ? ORDER BY login_lc LIMIT ? OFFSET ?",
            "a",
            31,
            0,
          )
          .toArray()
          .map((r) => r.detail)
          .join("; ");
        expect(plan).toMatch(/SEARCH agents USING (INDEX|PRIMARY KEY)/);
        expect(plan).not.toMatch(/TEMP B-TREE/);
      },
    );
  });

  it("an owner from before the count was kept gets it from its list once", async () => {
    const stub = await constructed(accountStubByLogin(env, "cap-old"));
    await runInDurableObject(stub, (a: Account, state) => {
      a.addAgent("x1");
      a.addAgent("x2");
      // As before the counter existed: no row; the constructor's statement fills it from the list.
      state.storage.sql.exec("DELETE FROM counters WHERE k = 'agents'");
      initAgentsCount(state.storage.sql);
      expect(a.agentCount()).toBe(2);
      // Every later construction runs it again: a no-op, never a duplicate key.
      initAgentsCount(state.storage.sql);
      a.addAgent("x3");
      initAgentsCount(state.storage.sql);
      expect(a.agentCount()).toBe(3);
      // With the row present it reads the row and never counts the list again.
      state.storage.sql.exec("UPDATE counters SET v = 99 WHERE k = 'agents'");
      initAgentsCount(state.storage.sql);
      expect(a.agentCount()).toBe(99);
    });
  });
});
