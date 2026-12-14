// Rate limits (accounts/ratelimit.ts, auth/meter.ts; docs/api/rate-limits.md "Rate limits"): the counters,
// a job token's limit in the Repo DO's policy() call (which leaves version() and so collab's
// 304s alone), the admin exemption, verify() without a meter counting nothing (git), and
// GraphQL's cost in points. The HTTP side is tests/api/limits.ts.
import { constructed } from "./construct";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";
import { stringContaining } from "./matchers";
import { getOperationAST, parse } from "graphql";
import {
  charge,
  DEFAULTS,
  ensureRateTables,
  type Meter,
  validCaps,
} from "../src/accounts/ratelimit";
import { repoName } from "../src/accounts/names";
import { authorize } from "../src/auth/authorize";
import { mintJobToken } from "../src/auth/jobtoken";
import { metered, RateLimited } from "../src/auth/meter";
import { accountStubByLogin, repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import type { Account } from "../src/accounts/account";
import { planOf } from "../src/api/graphql/plan";
import { schema } from "../src/api/graphql/schema";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const core = (cost = 1, write = false): Meter => ({
  resource: "core",
  cost,
  write,
  conditional: cost === 0,
});
const req = (headers: Record<string, string>) =>
  new Request("http://h/x", { headers });

describe("charge()", () => {
  it("counts per window, refuses past the limit without counting, and resets", async () => {
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "rl-unit-1")),
      (_: Account, state) => {
        const sql = state.storage.sql;
        ensureRateTables(sql);
        const limits = { ...DEFAULTS, core: 3 };
        const t0 = 1_000_000_000_000;
        const at = (now: number, m = core()) =>
          charge(sql, { limits, caps: null, tokenId: "t1", meter: m, now });
        expect(at(t0).core).toMatchObject({
          used: 1,
          remaining: 2,
          reset: t0 / 1000 + 3600,
        });
        at(t0 + 1000);
        expect(at(t0 + 2000).core.remaining).toBe(0);
        const refused = at(t0 + 3000);
        expect([
          refused.refused,
          refused.core.used,
          refused.retryAfter,
        ]).toEqual(["primary", 3, 3597]);
        // A free (conditional) request is refused once nothing remains, too.
        expect(at(t0 + 3000, core(0)).refused).toBe("primary");
        // The window ends: a new one starts at the next request.
        expect(at(t0 + 3_600_000).core).toMatchObject({
          used: 1,
          reset: t0 / 1000 + 7200,
        });
        // Each token's own use is kept beside the account's.
        expect(
          sql
            .exec<{ used: number }>(
              "SELECT used FROM rate WHERE k = 'core:t:t1'",
            )
            .one().used,
        ).toBe(1);
        // Owners' caps lower the limit.
        expect(
          charge(sql, {
            limits,
            caps: { core: 1 },
            tokenId: null,
            meter: core(),
            now: t0 + 3_600_001,
          }).refused,
        ).toBe("primary");
      },
    );
  });

  it("the secondary limit: a sliding window over writes, refused with Retry-After", async () => {
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "rl-unit-2")),
      (_: Account, state) => {
        const sql = state.storage.sql;
        ensureRateTables(sql);
        const limits = { ...DEFAULTS, minute: 2, hour: 3 };
        const t0 = 2_000_000_000_000;
        const w = (now: number) =>
          charge(sql, {
            limits,
            caps: null,
            tokenId: null,
            meter: core(1, true),
            now,
          });
        expect(w(t0).refused).toBeUndefined();
        expect(w(t0 + 10_000).refused).toBeUndefined();
        const r = w(t0 + 20_000);
        expect([r.refused, r.retryAfter, r.core.used]).toEqual([
          "secondary",
          40,
          2,
        ]);
        expect(w(t0 + 60_001).refused).toBeUndefined();
        // 3 in the hour: the hour's window refuses until the first write is an hour old.
        expect(w(t0 + 130_000)).toMatchObject({
          refused: "secondary",
          retryAfter: 3470,
        });
        // Reads don't count toward it.
        expect(
          charge(sql, {
            limits,
            caps: null,
            tokenId: null,
            meter: core(),
            now: t0 + 130_000,
          }).refused,
        ).toBeUndefined();
      },
    );
  });

  it("caps: positive integers, at most the defaults unless a site administrator sets them", () => {
    expect(validCaps({ core: 100 }, DEFAULTS, false)).toEqual({ core: 100 });
    expect(validCaps(null, DEFAULTS, false)).toBeNull();
    expect(validCaps({ core: 6000 }, DEFAULTS, false)).toMatch(
      /can't exceed 5000/,
    );
    expect(validCaps({ core: 6000 }, DEFAULTS, true)).toEqual({ core: 6000 });
    expect(validCaps({ core: 0 }, DEFAULTS, true)).toMatch(/positive integer/);
    expect(validCaps({ search: 1 }, DEFAULTS, true)).toMatch(/no field search/);
  });
});

describe("verify() and authorize()", () => {
  async function agent(name: string): Promise<string> {
    const r = await SELF.fetch("http://h/acceptance/agents", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ name }),
    });
    return (await r.json<{ token: string }>()).token;
  }

  it("count only with a meter: git and the UI's routes call verify() without one", async () => {
    const t = await agent("rl-verify");
    const h = req({ authorization: `Bearer ${t}` });
    const rn = repoName("acceptance", "nothing-here");
    for (let i = 0; i < 3; i++) await authorize(env, h, rn);
    const m = await metered(
      core(),
      async (m) => (await authorize(env, h, rn), m),
    );
    expect(m.rate?.core.used).toBe(1);
    expect(m.who).toMatchObject({ kind: "account", login: "rl-verify" });
  });

  it("the admin token is exempt: never counted, never refused", async () => {
    const m = await metered(
      core(),
      async (m) => (
        await authorize(
          env,
          req({ authorization: "Bearer test-admin" }),
          repoName("acceptance", "x"),
        ),
        m
      ),
    );
    expect(m.rate?.core).toMatchObject({ used: 0, remaining: 5000 });
    expect(m.who).toEqual({ kind: "admin" });
  });

  it("a job token is counted per job in policy(), refused past its limit, and version() doesn't move", async () => {
    expect(
      (
        await SELF.fetch("http://h/api/users", {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ login: "rl-own" }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await SELF.fetch("http://h/api/repos", {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ owner: "rl-own", name: "app" }),
        })
      ).status,
    ).toBe(201);
    const rn = repoName("rl-own", "app");
    const stub = repoStub(env, rn.full);
    const j = await runInDurableObject(stub, (inst: Repo, state) => {
      const sql = state.storage.sql;
      inst.policy("x", { run: 1, job: 1, att: 1 });
      const now = Date.now();
      sql.exec(
        `INSERT INTO ci_runs (workflow_id, run_number, attempt, dispatch_id, dispatch, event, sha, ref, actor, triggering_actor, status, suite_id, created_at, updated_at, run_started_at, last_seen)
         VALUES (1, 1, 1, 'd', '{}', 'push', 'abc', 'refs/heads/main', 'x', 'x', 'in_progress', 1, ?, ?, ?, ?)`,
        now,
        now,
        now,
        now,
      );
      const run = sql
        .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
        .one().id;
      sql.exec(
        `INSERT INTO ci_checks (kind, run_id, attempt, suite_id, head_sha, name, status, created_at, updated_at, creator) VALUES ('job', ?, 1, 1, 'abc', 'build', 'in_progress', ?, ?, 'x')`,
        run,
        now,
        now,
      );
      const job = sql
        .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
        .one().id;
      return {
        key: sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'key'").one()
          .v,
        run,
        job,
      };
    });
    const t = (await mintJobToken(env, {
      r: j.key,
      repo: rn.full,
      run: j.run,
      job: j.job,
      att: 1,
      perms: { contents: "read" },
      exp: Date.now() + 600_000,
    }))!;
    const h = req({ authorization: `Bearer ${t}` });
    const v0 = await stub.version();
    const m = await metered(
      core(),
      async (m) => (await authorize(env, h, rn), m),
    );
    expect(m.rate?.core).toMatchObject({ used: 1, limit: 1000 });
    expect(m.who).toMatchObject({ kind: "job", repo: rn.full });
    await stub.chargeJobLate({ run: j.run, job: j.job, att: 1 }, "core", 1);
    expect(await stub.version()).toBe(v0);
    // At its limit: refused (403, "for installation").
    await runInDurableObject(stub, (_: Repo, state) => {
      state.storage.sql.exec(
        "UPDATE rate SET used = 1000 WHERE k = ?",
        `job:${j.run}:${j.job}:1:core`,
      );
    });
    const err: unknown = await metered(core(), () =>
      authorize(env, h, rn),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimited);
    assert(err instanceof RateLimited, "not rate limited");
    expect([err.status, err.message]).toEqual([
      403,
      stringContaining("API rate limit exceeded for installation"),
    ]);
    // Without a meter (git), the job still works.
    expect((await authorize(env, h, rn)).can("contents:read").ok).toBe(true);
  });
});

describe("GraphQL cost in points (GitHub's formula)", () => {
  const cost = (q: string) => {
    const doc = parse(q);
    return planOf(schema, doc, getOperationAST(doc)!, {}).cost;
  };
  it("at least 1; one request per connection per parent, /100, rounded", () => {
    expect(cost(`{ viewer { login } }`)).toBe(1);
    expect(
      cost(
        `{ repository(owner:"a", name:"b") { issues(first: 100) { nodes { number } } } }`,
      ),
    ).toBe(1);
    // 1 + 100 requests (labels on each of 100 issues): 101 / 100 → 1.
    expect(
      cost(
        `{ repository(owner:"a", name:"b") { issues(first: 100) { nodes { labels(first: 10) { nodes { name } } } } } }`,
      ),
    ).toBe(1);
  });
});
