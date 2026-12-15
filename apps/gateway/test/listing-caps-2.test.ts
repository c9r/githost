// Listings past their caps (issue limits-listings-cut-2): a filter reads in SQL instead of after a
// cut, a branch finds its pull request however old, and push-hook runs page past the first 100.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin, repoStub } from "../src/env";
import type { Account } from "../src/accounts/account";
import type { Repo } from "../src/repo";
import { listRuns } from "../src/pushhooks/store";

describe("org members by role", () => {
  it("finds owners past the first 1001 members, filtered in the read", async () => {
    const stub = await constructed(accountStubByLogin(env, "lc2-org"));
    expect(
      await stub.create({
        id: 990_601,
        login: "lc2-org",
        type: "Organization",
      }),
    ).toBe(true);
    await runInDurableObject(stub, async (a: Account) => {
      a["sql"].exec(
        `WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < 1199)
         INSERT INTO members (login_lc, login, role)
         SELECT printf('m%04d', i), printf('m%04d', i), CASE WHEN i >= 1195 THEN 'owner' ELSE 'member' END FROM c`,
      );
    });
    // Before, `role=admin` read the first 1001 members and filtered them: these five were missed.
    const owners = await stub.members("", 31, "owner");
    expect(owners.map((m) => m.login)).toEqual([
      "m1195",
      "m1196",
      "m1197",
      "m1198",
      "m1199",
    ]);
    expect(await stub.members("m1197", 10, "owner")).toHaveLength(2);
    expect(await stub.members("", 1001, "member")).toHaveLength(1001);
    expect(await stub.members("", 2000)).toHaveLength(1200);
  });
});

describe("a branch's open pull request", () => {
  it("is found by head however many newer pull requests there are", async () => {
    const stub = await constructed(repoStub(env, "lc2/branches"));
    await runInDurableObject(stub, async (r: Repo) => {
      r.state(); // schema
      const sql = r["sql"];
      const now = Date.now();
      // 150 open pull requests from b000..b149, b000 the least recently updated.
      sql.exec(
        `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 150)
         INSERT INTO issues (number, pull, title, author, author_kind, state, created_at, updated_at)
         SELECT i, 1, printf('change %d', i), 'w', 'agent', 'open', ?, ? + i FROM c`,
        now,
        now,
      );
      sql.exec(
        `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 150)
         INSERT INTO reviews (id, title, target, author, author_kind, state, head, revision, created_at, updated_at, head_ref)
         SELECT i, 'change', 'refs/heads/main', 'w', 'agent', 'open', printf('%040d', i), 1, ?, ? + i, printf('b%03d', i - 1) FROM c`,
        now,
        now,
      );
    });
    const q = {
      state: "open" as const,
      head: undefined,
      base: undefined,
      sort: "updated" as const,
      direction: "desc" as const,
      page: 1,
      perPage: 100,
    };
    // The newest 100 (what the branch list read before) leave b000 out.
    const newest = await stub.pulls(q);
    expect(newest.items.some((p) => p.pull.headRef === "b000")).toBe(false);
    const mine = await stub.pulls({ ...q, heads: ["b000", "b149", "nope"] });
    expect(new Set(mine.items.map((p) => p.pull.headRef))).toEqual(
      new Set(["b000", "b149"]),
    );
  });
});

describe("push-hook runs", () => {
  it("page past the newest 100 with `before`", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "lc2/hooks")),
      async (r: Repo) => {
        r.state(); // schema
        const sql = r["sql"];
        sql.exec(
          `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 250)
         INSERT INTO push_hook_runs (agent, ref, old, new, hook, event, outcome, message, ms, bundle, at)
         SELECT 'a', 'refs/heads/main', 'o', 'n', 'h', 'push', 'pass', NULL, 1, NULL, i FROM c`,
        );
        const seen: number[] = [];
        let before: number | undefined;
        for (;;) {
          const page = listRuns(sql, 101, before);
          seen.push(...page.slice(0, 100).map((x) => x.seq));
          if (page.length <= 100) break;
          before = page[99]?.seq;
        }
        expect(seen).toHaveLength(250);
        expect(new Set(seen).size).toBe(250);
      },
    );
  });
});
