// An agent's repository count, kept (views 0016), against the count read whole: after every step of
// a long run of grants, exceptions, "all of" rows and repositories made, deleted and restored, in an
// order chosen at random (seeded, so a failure repeats). And what each act costs the triggers, the
// same whether the Tenant holds 10 repositories or 1,000.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { applyAspectMigrations } from "@githost/lib/migrate";
import migration0016 from "../migrations/views/0016-agent-reach-kept.sql";
import { MIGRATIONS } from "../src/tenant/tenant-domain.ts";
import * as AgentReachSql from "../src/tenant/views/agent-reach-sql.ts";

const AGENT = 1_073_741_824;
const AGENTS = [AGENT + 1, AGENT + 2, AGENT + 3, AGENT + 4] as const;
const PERSON = 77;
const TENANT = 5;

/** A seeded generator (mulberry32): the same run each time. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A Tenant of its own, its migrations applied, and its tenant row. */
async function inTenant<T>(
  name: string,
  fn: (sql: SqlStorage, state: DurableObjectState) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(
    env.TenantDomain.getByName(name),
    async (_instance, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, MIGRATIONS);
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO tenant (tenant_id, kind, created_at) VALUES (?, 'User', 0)",
        TENANT,
      );
      const out = await fn(state.storage.sql, state);
      state.storage.sql.exec("DELETE FROM actor_queue");
      await state.storage.deleteAlarm();
      return out;
    },
  );
}

/** One act, as the Tenant's own writes are: in an audit act. */
function act(state: DurableObjectState, write: () => void): void {
  AuditSql.act(state.storage, { actor: Audit.NOBODY, now: Date.now() }, write);
}

/**
 * What `agent` has been given, read whole (access-set's rule, no withdrawal live): the repositories
 * here it reaches, and its rows at other owners' Tenants.
 */
function whole(sql: SqlStorage, agent: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT (SELECT COUNT(*) FROM repos r WHERE EXISTS (SELECT 1 FROM access a WHERE a.repo_id = r.repo_id AND a.account_id = ?1) " +
        "OR (EXISTS (SELECT 1 FROM agent_all WHERE account_id = ?1) " +
        "AND NOT EXISTS (SELECT 1 FROM shut_out s WHERE s.repo_id = r.repo_id AND s.account_id = ?1))) " +
        "+ (SELECT COUNT(*) FROM received_grants WHERE account_id = ?1) AS n",
      agent,
    )
    .one().n;
}

/** The count as the directory works it out from the kept parts and the owner's repositories. */
function kept(sql: SqlStorage, agent: number): number {
  const g = AgentReachSql.selectGiven(sql, [agent]).get(agent);
  if (g === undefined) return 0;
  const repos = sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM repos")
    .one().n;
  return (g.whole ? Math.max(0, repos - g.shut) : g.own) + g.received;
}

/** The kept parts as views 0016's backfill computes them from the rows, rolled back. */
function backfilled(state: DurableObjectState): unknown[] {
  // Its marks before it are gone with their table: the rest of what it reads is as it was.
  const fill = migration0016
    .slice(
      migration0016.indexOf("INSERT INTO agent_reach_counts"),
      migration0016.indexOf(
        ";",
        migration0016.indexOf("INSERT INTO agent_reach_counts"),
      ) + 1,
    )
    .replace("\n    UNION SELECT account_id FROM agent_reach_marks", "");
  const back = new Error("backfilled: rolled back");
  let rows: unknown[] = [];
  try {
    state.storage.transactionSync(() => {
      state.storage.sql.exec("DELETE FROM agent_reach_counts");
      state.storage.sql.exec(fill);
      rows = state.storage.sql
        .exec(
          "SELECT account_id, own, shut, whole, received FROM agent_reach_counts WHERE own <> 0 OR shut <> 0 OR whole <> 0 OR received <> 0 ORDER BY account_id",
        )
        .toArray();
      throw back;
    });
  } catch (error) {
    if (error !== back) throw error;
  }
  return rows;
}

const putRepo = (sql: SqlStorage, repo: number): void => {
  sql.exec(
    "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES (?, ?, ?, 'private', 0, 0) " +
      "ON CONFLICT (repo_id) DO UPDATE SET name = excluded.name",
    repo,
    "r" + String(repo),
    TENANT,
  );
};

describe("an agent's kept repository count", () => {
  it("is the count read whole after every step, in any order", async () => {
    await inTenant("agent-reach-kept-oracle", (sql, state) => {
      const next = random(20261219);
      const pick = <T>(xs: readonly T[]): T =>
        xs[Math.floor(next() * xs.length)] as T;
      const repos = Array.from({ length: 12 }, (_, i) => i + 1);
      const who = [...AGENTS, PERSON];
      act(state, () => {
        for (const r of repos.slice(0, 8)) putRepo(sql, r);
      });
      // Often the repository whose agents are moving, so it's listed or unlisted again midway.
      let turnedBack = 0;
      const againOrAny = (): number => {
        const m = AgentReachSql.selectMoving(sql);
        if (m !== undefined && next() < 0.6) {
          turnedBack++;
          return m.repoId;
        }
        return pick(repos);
      };
      const acts: Record<string, () => void> = {
        give: () => {
          const [a, r] = [pick(who), pick(repos)];
          sql.exec(
            "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, ?) ON CONFLICT (repo_id, account_id) DO UPDATE SET role = excluded.role",
            r,
            a,
            pick(["read", "write", "admin"]),
          );
          // A collaborator row given lifts an exception, as access-set does, but not always first.
          if (next() < 0.5)
            sql.exec(
              "DELETE FROM shut_out WHERE repo_id = ? AND account_id = ?",
              r,
              a,
            );
        },
        take: () => {
          sql.exec(
            "DELETE FROM access WHERE repo_id = ? AND account_id = ?",
            pick(repos),
            pick(who),
          );
        },
        shut: () => {
          sql.exec(
            "INSERT OR IGNORE INTO shut_out (repo_id, account_id) VALUES (?, ?)",
            pick(repos),
            pick(who),
          );
        },
        unshut: () => {
          sql.exec(
            "DELETE FROM shut_out WHERE repo_id = ? AND account_id = ?",
            pick(repos),
            pick(who),
          );
        },
        all: () => {
          sql.exec(
            "INSERT INTO agent_all (account_id, role, given_at) VALUES (?, ?, 0) ON CONFLICT (account_id) DO UPDATE SET role = excluded.role",
            pick(AGENTS),
            pick(["read", "write"]),
          );
        },
        none: () => {
          sql.exec("DELETE FROM agent_all WHERE account_id = ?", pick(AGENTS));
        },
        // Made, or restored from its window: listed again, its rows with it.
        list: () => {
          putRepo(sql, againOrAny());
        },
        // Deleted: off the list, its rows kept for a restore.
        unlist: () => {
          sql.exec("DELETE FROM repos WHERE repo_id = ?", againOrAny());
        },
        // Another owner's Tenant gives it a row there, or takes one back.
        receive: () => {
          sql.exec(
            "INSERT INTO received_grants (account_id, repo_id, tenant_id, role) VALUES (?, ?, 9, 'read') " +
              "ON CONFLICT (account_id, repo_id) DO UPDATE SET role = excluded.role",
            pick(who),
            100 + Math.floor(next() * 6),
          );
        },
        unreceive: () => {
          sql.exec(
            "DELETE FROM received_grants WHERE account_id = ? AND repo_id = ?",
            pick(who),
            100 + Math.floor(next() * 6),
          );
        },
        // Its window over: its rows go, then the repository.
        remove: () => {
          const r = pick(repos);
          sql.exec("DELETE FROM access WHERE repo_id = ?", r);
          sql.exec("DELETE FROM shut_out WHERE repo_id = ?", r);
          sql.exec("DELETE FROM repos WHERE repo_id = ?", r);
        },
      };
      const names = Object.keys(acts);
      const moving = (): AgentReachSql.Moving | undefined =>
        AgentReachSql.selectMoving(sql);
      // One agent a page, so an act often lands while a repository's agents are still moving.
      const step = (): boolean => {
        const m = moving();
        if (m === undefined) return false;
        state.storage.transactionSync(() =>
          AgentReachSql.moveAgents(sql, m, 1),
        );
        return true;
      };
      const compare = (at: string): void => {
        for (const a of AGENTS) {
          const want = whole(sql, a);
          const got = kept(sql, a);
          if (got !== want)
            throw new Error(
              `${at}: agent ${String(a)} kept ${String(got)}, whole ${String(want)}`,
            );
        }
      };
      let steps = 0;
      let compared = 0;
      let midway = 0;
      for (let i = 0; i < 3_000; i++) {
        const name = pick(names);
        const before = moving();
        if (before !== undefined) midway++;
        act(state, () => acts[name]?.());
        steps++;
        if (next() < 0.5) step();
        if (i % 25 === 24) while (step());
        if (moving() === undefined) {
          compare(`step ${String(i)} (${name})`);
          compared++;
        }
      }
      while (step());
      compare("drained");
      // Both cases happened: acts while agents were moving, and a repository listed or unlisted
      // again while its own were.
      expect(midway).toBeGreaterThan(100);
      expect(turnedBack).toBeGreaterThan(10);
      // A person's rows are never counted.
      expect(AgentReachSql.selectGiven(sql, [PERSON]).size).toBe(0);
      // Each agent moved is marked for the directory's copy.
      expect(
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM agent_reach_counts WHERE marked = 1",
          )
          .one().n,
      ).toBeGreaterThan(0);
      // The migration's backfill, run on what the steps left, gives what the triggers kept.
      const live = sql
        .exec(
          "SELECT account_id, own, shut, whole, received FROM agent_reach_counts WHERE own <> 0 OR shut <> 0 OR whole <> 0 OR received <> 0 ORDER BY account_id",
        )
        .toArray();
      expect(backfilled(state)).toEqual(live);
      console.log(
        `AR oracle: ${String(steps)} steps, ${String(AGENTS.length)} agents, ${String(compared)} compared with nothing moving and all equal, ${String(midway)} acts while agents moved (${String(turnedBack)} listing or unlisting again)`,
      );
    });
  });

  it("costs each act the same few rows at 10 repositories and at 1,000", async () => {
    const costs: Record<
      string,
      Record<number, { read: number; written: number }>
    > = {};
    for (const n of [10, 1_000]) {
      await inTenant("agent-reach-kept-cost-" + String(n), (sql, state) => {
        const agent = AGENTS[0];
        act(state, () => {
          for (let r = 1; r <= n; r++) putRepo(sql, r);
          // It holds "all of" them, is kept out of half, and has a row on a tenth.
          sql.exec(
            "INSERT INTO agent_all (account_id, role, given_at) VALUES (?, 'read', 0)",
            agent,
          );
          for (let r = 1; r <= n; r += 2)
            sql.exec(
              "INSERT INTO shut_out (repo_id, account_id) VALUES (?, ?)",
              r,
              agent,
            );
          for (let r = 1; r <= n; r += 10)
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write')",
              r,
              agent,
            );
        });
        sql.exec("UPDATE agent_reach_counts SET marked = 0");
        const statements: Record<string, [string, ...number[]]> = {
          "give a row": [
            "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'read')",
            3,
            agent,
          ],
          "take a row": [
            "DELETE FROM access WHERE repo_id = ? AND account_id = ?",
            3,
            agent,
          ],
          "shut it out": [
            "INSERT INTO shut_out (repo_id, account_id) VALUES (?, ?)",
            4,
            agent,
          ],
          "let it back": [
            "DELETE FROM shut_out WHERE repo_id = ? AND account_id = ?",
            4,
            agent,
          ],
          "take all": ["DELETE FROM agent_all WHERE account_id = ?", agent],
          "give all": [
            "INSERT INTO agent_all (account_id, role, given_at) VALUES (?, 'read', 0)",
            agent,
          ],
          "unlist a repository": ["DELETE FROM repos WHERE repo_id = ?", 1],
          "receive a row elsewhere": [
            "INSERT INTO received_grants (account_id, repo_id, tenant_id, role) VALUES (?, 5000, 9, 'read')",
            agent,
          ],
          "lose it": [
            "DELETE FROM received_grants WHERE account_id = ? AND repo_id = 5000",
            agent,
          ],
        };
        // Its rows with the triggers, less its rows without them (dropped in a transaction that's undone).
        const rowsOf = (
          drop: boolean,
        ): Record<string, { read: number; written: number }> => {
          const out: Record<string, { read: number; written: number }> = {};
          const back = new Error("rolled back");
          try {
            state.storage.transactionSync(() => {
              if (drop)
                for (const { name } of sql
                  .exec<{ name: string }>(
                    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'agent_reach_%'",
                  )
                  .toArray())
                  sql.exec("DROP TRIGGER " + name);
              for (const [what, [text, ...args]] of Object.entries(
                statements,
              )) {
                AuditSql.act(
                  state.storage,
                  { actor: Audit.NOBODY, now: Date.now() },
                  () => {
                    const c = sql.exec(text, ...args);
                    c.toArray();
                    out[what] = { read: c.rowsRead, written: c.rowsWritten };
                  },
                );
              }
              throw back;
            });
          } catch (error) {
            if (error !== back) throw error;
          }
          return out;
        };
        const withTriggers = rowsOf(false);
        const without = rowsOf(true);
        for (const what of Object.keys(statements)) {
          const w = withTriggers[what];
          const o = without[what];
          if (w === undefined || o === undefined)
            throw new Error("not measured: " + what);
          (costs[what] ??= {})[n] = {
            read: w.read - o.read,
            written: w.written - o.written,
          };
        }
      });
    }
    const table = Object.entries(costs)
      .map(
        ([what, byN]) =>
          `AR after ${what}: n=10 ${String(byN[10]?.read)} R ${String(byN[10]?.written)} W; n=1000 ${String(byN[1_000]?.read)} R ${String(byN[1_000]?.written)} W`,
      )
      .join("\n");
    console.log(table);
    for (const [what, byN] of Object.entries(costs)) {
      const [small, large] = [byN[10], byN[1_000]];
      if (small === undefined || large === undefined) throw new Error(table);
      // An act moves one row (an agent's counts, or a repository's pending row), the same however
      // many repositories there are.
      expect(large, table).toEqual(small);
      expect(small.read, what + "\n" + table).toBeLessThanOrEqual(5);
      expect(small.written, what + "\n" + table).toBeLessThanOrEqual(2);
    }
  });
  it("moves a page of a repository's agents for a fixed cost each, whatever the page", async () => {
    await inTenant("agent-reach-kept-page", (sql, state) => {
      const agents = Array.from({ length: 120 }, (_, i) => AGENT + 100 + i);
      act(state, () => {
        putRepo(sql, 1);
        // Two thirds hold a row on it, a third are only kept out of it: a page moves both counters.
        for (const [i, a] of agents.entries())
          sql.exec(
            i < 80
              ? "INSERT INTO access (repo_id, account_id, role) VALUES (1, ?, 'read')"
              : "INSERT INTO shut_out (repo_id, account_id) VALUES (1, ?)",
            a,
          );
      });
      act(state, () => sql.exec("DELETE FROM repos WHERE repo_id = 1"));
      // Every statement a page runs, counted.
      const cursors: { rowsRead: number; rowsWritten: number }[] = [];
      const counted = new Proxy(sql, {
        get(target, key) {
          if (key === "exec")
            return (query: string, ...args: unknown[]) => {
              const c = target.exec(query, ...(args as never[]));
              cursors.push(c);
              return c;
            };
          const v: unknown = Reflect.get(target, key, target);
          return typeof v === "function"
            ? (v as () => unknown).bind(target)
            : v;
        },
      });
      const pages: { moved: number; read: number; written: number }[] = [];
      for (;;) {
        const m = AgentReachSql.selectMoving(sql);
        if (m === undefined) break;
        cursors.length = 0;
        const moved = state.storage.transactionSync(() =>
          AgentReachSql.moveAgents(counted, m, 50),
        );
        pages.push({
          moved,
          read: cursors.reduce((n, c) => n + c.rowsRead, 0),
          written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
        });
      }
      console.log(
        "AR page: " +
          pages
            .map(
              (p) =>
                `${String(p.moved)} agents ${String(p.read)} R ${String(p.written)} W`,
            )
            .join("; "),
      );
      expect(pages.map((p) => p.moved)).toEqual([50, 50, 20]);
      for (const p of pages) {
        expect(p.read).toBeLessThanOrEqual(p.moved * 12 + 10);
        expect(p.written).toBeLessThanOrEqual(p.moved * 2 + 4);
      }
      // Each moved to "not counted": no row and no exception counts on an unlisted repository.
      for (const a of agents) {
        const g = AgentReachSql.selectGiven(sql, [a]).get(a);
        expect([g?.own, g?.shut]).toEqual([0, 0]);
      }
    });
  });
});
