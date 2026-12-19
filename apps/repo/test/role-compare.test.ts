// The comparison of today's role rule with the one that replaces it (role-compare-sql.ts) against the
// conversion itself (role-compare/access-set.sql), on Tenants made up at random: what the SELECT says
// each agent would hold has to be what its rows say once the conversion has run, or the counts from
// real Tenants mean nothing. A conversion that's wrong has to show.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { AGENT_IDS, LEGACY_AGENT_IDS } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import * as RoleCompareOps from "../src/tenant/reach/role-compare-ops.ts";
import * as RoleCompareSql from "../src/tenant/reach/role-compare-sql.ts";
import CONVERSION from "./role-compare/access-set.sql";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const ROLES = ["read", "triage", "write", "maintain", "admin"] as const;
const PEOPLE = [11, 12, 13];
const REPOS = [501, 502, 503, 504, 505];
/** Agents made before ids were kept under 2^31, and since. */
const AGENTS = [1, 2, 3, 4, 5, 6, 7].map(
  (n) => (n % 2 === 0 ? LEGACY_AGENT_IDS : AGENT_IDS) + n,
);

/** Numbers from a seed, the same each run. */
function random(seed: number) {
  let s = seed;
  const next = (): number => {
    s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x6d2b79f5) | 0;
    return ((s ^ (s >>> 13)) >>> 0) / 4294967296;
  };
  const chance = (p: number): boolean => next() < p;
  const pick = <T>(from: readonly T[]): T => {
    const x = from[Math.floor(next() * from.length)];
    if (x === undefined) throw new Error("nothing to pick from");
    return x;
  };
  return { chance, pick };
}

const service = async (purpose: string) => ({
  Authorization:
    "Bearer " +
    (await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose, anonymous: true },
    })),
  "Content-Type": "application/json",
});

/** A Tenant of `kind`, its tables empty, with nothing firing as they're filled. */
async function tenant(id: number, kind: "User" | "Organization") {
  const stub = env.TenantDomain.getByName("t" + String(id));
  const made = await stub.fetch("https://tenant/", {
    method: "POST",
    headers: await service("construct"),
    body: JSON.stringify({
      tenantId: id,
      kind,
      firstOwner: kind === "Organization" ? PEOPLE[0] : null,
    }),
  });
  expect(made.status, await made.text()).toBe(201);
  return stub;
}

const TABLES = [
  "accounts",
  "repos",
  "members",
  "base",
  "teams",
  "team_members",
  "team_grants",
  "access",
  "shut_out",
  "agent_grants",
  "made_agents",
  "agent_made_repos",
] as const;

/** `odd`: some repositories here owned by someone else, which no Tenant should hold and the SELECT still has to follow. */
function fill(
  sql: SqlStorage,
  id: number,
  kind: "User" | "Organization",
  seed: number,
  odd = false,
): void {
  const { chance, pick } = random(seed);
  const run = (query: string, ...binds: (string | number | null)[]): void => {
    sql.exec(query, ...binds);
  };
  for (const { name } of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (SELECT value FROM json_each(?))",
      JSON.stringify(TABLES),
    )
    .toArray())
    run("DROP TRIGGER " + name);
  for (const table of TABLES) run("DELETE FROM " + table);
  const account = (
    who: number,
    type: string,
    owner: number | null,
    chain: string | null,
  ): void => {
    run(
      "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, ?, '', ?, ?)",
      who,
      "a" + String(who),
      type,
      owner,
      chain,
    );
  };
  account(id, kind, null, null);
  for (const p of PEOPLE) if (p !== id) account(p, "User", null, null);
  run(
    "INSERT INTO base (id, role) VALUES (1, ?)",
    chance(0.3) ? null : pick(ROLES),
  );
  for (const team of [1, 2]) {
    run(
      "INSERT INTO teams (team_id, slug, name) VALUES (?, ?, ?)",
      team,
      "t" + String(team),
      "T",
    );
  }
  const chains = new Map<number, number[]>();
  AGENTS.forEach((agent, i) => {
    const maker = chance(0.6) && i > 0 ? pick(AGENTS.slice(0, i)) : undefined;
    const chain =
      maker === undefined
        ? [pick(PEOPLE)]
        : [maker, ...(chains.get(maker) ?? [])];
    chains.set(agent, chain);
    const here = chance(0.75);
    const owner = here ? id : pick(PEOPLE);
    const repos = chance(0.5)
      ? "all"
      : REPOS.filter(() => chance(0.5)).concat(999);
    const limits = JSON.stringify({
      scopes: pick([
        { contents: "read" },
        { contents: "write" },
        { administration: "write", contents: "write" },
      ]),
      repos,
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    });
    const known = chance(0.9);
    if (known)
      account(agent, "Bot", owner, chance(0.05) ? null : JSON.stringify(chain));
    if (here && chance(0.9))
      run(
        "INSERT INTO agent_grants (account_id, version, limits) VALUES (?, 1, ?)",
        agent,
        chance(0.2) ? null : limits,
      );
    if (!here || chance(0.1))
      run(
        "INSERT INTO made_agents (account_id, anchor_id, chain, repos, seen_at) VALUES (?, ?, ?, ?, ?)",
        agent,
        chain[0] ?? agent,
        JSON.stringify(chain),
        repos === "all" ? null : JSON.stringify(repos),
        chance(0.7) ? 5 : null,
      );
  });
  for (const repo of REPOS)
    run(
      "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (?, ?, ?, ?)",
      repo,
      "r" + String(repo),
      odd && chance(0.4) ? pick(AGENTS) : id,
      pick(["public", "private"]),
    );
  for (const who of [...PEOPLE, ...AGENTS]) {
    const agent = who >= AGENT_IDS;
    if (kind === "Organization" && chance(agent ? 0.15 : 0.7))
      run(
        "INSERT INTO members (account_id, role) VALUES (?, ?)",
        who,
        !agent && chance(0.4) ? "owner" : "member",
      );
    for (const team of [1, 2])
      if (kind === "Organization" && chance(agent ? 0.15 : 0.4))
        run(
          "INSERT INTO team_members (team_id, account_id) VALUES (?, ?)",
          team,
          who,
        );
    for (const repo of REPOS) {
      const given = chance(agent ? 0.35 : 0.5);
      if (given)
        run(
          "INSERT INTO access (repo_id, account_id, role, refs, paths, giver_root) VALUES (?, ?, ?, ?, ?, ?)",
          repo,
          who,
          pick(ROLES),
          chance(0.2) ? '["docs/*"]' : null,
          chance(0.1) ? '["docs/"]' : null,
          agent && chance(0.5) ? pick(AGENTS) : null,
        );
      else if (agent && chance(0.15))
        run(
          "INSERT INTO shut_out (repo_id, account_id) VALUES (?, ?)",
          repo,
          who,
        );
      if (agent && chance(0.07))
        run(
          "INSERT INTO agent_made_repos (agent_id, repo_id) VALUES (?, ?)",
          who,
          repo,
        );
    }
  }
  for (const team of [1, 2])
    for (const repo of REPOS)
      if (chance(0.4))
        run(
          "INSERT INTO team_grants (repo_id, team_id, role) VALUES (?, ?, ?)",
          repo,
          team,
          pick(ROLES),
        );
}

interface Seen extends RoleCompareSql.Converted {
  readonly agent: number;
}

/** Every agent here, as the comparison walks them. */
function agentsHere(sql: SqlStorage): RoleCompareSql.Compared[] {
  const all: RoleCompareSql.Compared[] = [];
  for (let after = 0; ; after = all.at(-1)?.id ?? 0) {
    const next = RoleCompareSql.nextAgent(sql, after);
    if (next === undefined) return all;
    all.push(next);
  }
}

/** What the converted rows say of each pair, as the new rule reads them. */
function rowsSay(
  sql: SqlStorage,
  agents: readonly RoleCompareSql.Compared[],
): Seen[] {
  return agents.flatMap(({ id, chain }) =>
    sql
      .exec<{
        repoId: number;
        owns: number;
        own: string | null;
        ownGiver: number | null;
        limited: number;
        out: number;
        everywhere: string | null;
        allGiver: number | null;
      }>(
        "SELECT r.repo_id AS repoId, r.owner_id = ?1 AS owns, a.role AS own, a.giver_root AS ownGiver," +
          " (a.refs IS NOT NULL OR a.paths IS NOT NULL) AS limited," +
          " EXISTS (SELECT 1 FROM shut_out so WHERE so.repo_id = r.repo_id AND so.account_id = ?1) AS out," +
          " al.role AS everywhere, al.giver_root AS allGiver FROM repos r" +
          " LEFT JOIN access a ON a.repo_id = r.repo_id AND a.account_id = ?1" +
          " LEFT JOIN agent_all al ON al.account_id = ?1 ORDER BY r.repo_id",
        id,
      )
      .toArray()
      .map((r) => {
        const tree = [id, ...chain];
        const role =
          r.own === null ? (r.out === 1 ? null : r.everywhere) : r.own;
        const giver = r.own === null ? r.allGiver : r.ownGiver;
        return {
          agent: id,
          repoId: r.repoId,
          rank:
            r.owns === 1 ? 5 : 1 + ROLES.findIndex((known) => known === role),
          itself:
            r.owns === 1 ||
            (role !== null && (giver === null || !tree.includes(giver))),
          limited: r.owns === 0 && r.limited === 1,
        };
      }),
  );
}

/** What the comparison's SELECT says of each pair, a few repositories at a time. */
function selectSays(
  sql: SqlStorage,
  agents: readonly RoleCompareSql.Compared[],
): Seen[] {
  return agents.flatMap((agent) => {
    const all: Seen[] = [];
    for (let after = 0; ;) {
      const page = RoleCompareSql.converted(sql, agent, after, 2);
      all.push(...page.map((x) => ({ agent: agent.id, ...x })));
      if (page.length < 2) return all;
      after = page.at(-1)?.repoId ?? 0;
    }
  });
}

/** The most rows a page read, and for each pair it compared, and every row the pages wrote. */
const most = { page: 0, perPair: 0, written: 0 };

/** Every page of the comparison, added up. */
function compared(sql: SqlStorage): Omit<Reach.RoleComparison, "next"> {
  const total = { pairs: 0, roles: 0, reviews: 0, limits: 0 };
  let from: Reach.ComparedTo | null = { agentId: 0, repoId: 0 };
  while (from !== null) {
    const cursors: { rowsRead: number; rowsWritten: number }[] = [];
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]) => {
        const cursor = exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      },
    });
    let page: Reach.RoleComparison;
    try {
      page = RoleCompareOps.comparePage({ sql }, from);
    } finally {
      Reflect.deleteProperty(sql, "exec");
    }
    const read = cursors.reduce((n, c) => n + c.rowsRead, 0);
    most.page = Math.max(most.page, read);
    if (page.pairs > 0)
      most.perPair = Math.max(most.perPair, read / page.pairs);
    most.written += cursors.reduce((n, c) => n + c.rowsWritten, 0);
    total.pairs += page.pairs;
    total.roles += page.roles;
    total.reviews += page.reviews;
    total.limits += page.limits;
    from = page.next;
  }
  return total;
}

describe("comparing today's roles with the ones agents' own rows would give", () => {
  it("works out what the conversion itself gives, on Tenants made up at random", async () => {
    const totals = { pairs: 0, roles: 0, reviews: 0, limits: 0 };
    let wrongShows = 0;
    const tenants = 60;
    let madeHome = false;
    for (let seed = 1; seed <= tenants; seed++) {
      const kind = seed % 3 === 0 ? "User" : "Organization";
      const id = kind === "User" ? 11 : 700 + seed;
      const stub =
        kind === "User" && madeHome
          ? env.TenantDomain.getByName("t11")
          : await tenant(id, kind);
      madeHome ||= kind === "User";
      await runInDurableObject(
        stub,
        (_: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const odd = seed % 5 === 0;
          fill(sql, id, kind, seed, odd);
          const agents = agentsHere(sql);
          const says = selectSays(sql, agents);
          const counts = compared(sql);
          expect(counts.pairs).toBe(agents.length * REPOS.length);
          for (const k of ["pairs", "roles", "reviews", "limits"] as const)
            if (!odd) totals[k] += counts[k];
          /** Converts, reads the rows, and puts everything back as it was. */
          const converted = (conversion: string): Seen[] => {
            let rows: Seen[] = [];
            try {
              state.storage.transactionSync(() => {
                sql.exec(conversion);
                rows = rowsSay(sql, agents);
                throw new Error("put back");
              });
            } catch (error) {
              if (!(error instanceof Error) || error.message !== "put back")
                throw error;
            }
            return rows;
          };
          expect(says, "seed " + String(seed)).toEqual(converted(CONVERSION));
          // One that forgets that an organization's own agent has its grant's role.
          const wrong = CONVERSION.replace(
            "WHEN l.n = 0 AND access_set_roles.rank IS NOT NULL THEN access_set_roles.rank",
            "",
          );
          expect(wrong).not.toBe(CONVERSION);
          if (JSON.stringify(converted(wrong)) !== JSON.stringify(says))
            wrongShows++;
        },
      );
    }
    console.log(
      "role compare, made-up Tenants: " +
        JSON.stringify({ ...totals, wrongShows, most }),
    );
    expect(wrongShows).toBeGreaterThan(20);
    // Nobody's role, review or limits change by the conversion.
    expect(totals.pairs).toBeGreaterThan(1000);
    expect(totals).toMatchObject({ roles: 0, reviews: 0, limits: 0 });
    // The route's declared rows (tenant-routes.ts) rest on these: 25 pairs a page, under 100 rows each
    // with the agents' own reads shared among them.
    expect(most.perPair).toBeLessThanOrEqual(100);
    expect(most.page).toBeLessThanOrEqual(2500);
    expect(most.written).toBe(0);
  }, 300_000);

  it("answers counts alone to auth's own purpose, a page at a time, and refuses anyone else", async () => {
    const stub = await tenant(690, "Organization");
    await runInDurableObject(
      stub,
      (_: TenantDomain, state: DurableObjectState) => {
        fill(state.storage.sql, 690, "Organization", 7);
      },
    );
    const ask = async (purpose: string, query = "") =>
      stub.fetch("https://tenant/reach/compare" + query, {
        headers: await service(purpose),
      });
    const counts = {
      roles: expect.any(Number) as unknown,
      reviews: expect.any(Number) as unknown,
      limits: expect.any(Number) as unknown,
    };
    // 35 pairs: a page of 25, and the rest from where it got to.
    const answered = await ask("role-compare");
    expect(answered.status).toBe(200);
    const first = await answered.json<Reach.RoleComparison>();
    expect(first).toEqual({
      pairs: 25,
      ...counts,
      next: expect.any(Object) as unknown,
    });
    const at = first.next ?? { agentId: 0, repoId: 0 };
    const rest = await ask(
      "role-compare",
      "?agentId=" + String(at.agentId) + "&repoId=" + String(at.repoId),
    );
    expect(await rest.json()).toEqual({
      pairs: AGENTS.length * REPOS.length - 25,
      ...counts,
      next: null,
    });
    const refused = await ask("members");
    expect(refused.status).toBe(401);
    await refused.text();
    const odd = await ask("role-compare", "?agentId=x");
    expect(odd.status).toBe(400);
    await odd.text();
  });
});
