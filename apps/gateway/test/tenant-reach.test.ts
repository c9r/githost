// The one rule for who reaches a repository (src/auth/reach.ts), checked three ways on random
// worlds: `reachRole` over the facts, `can()` over a Subject and RepoPolicy built from them, and
// the Tenant Domain's SQL (tenant/reach/reach-sql.ts) over rows written by its own write
// functions, in a random order of operations. The SQL reads no tombstones, so this is also the
// test of the writes' invariants: a removed member keeps no team, a removed team keeps no members
// or grants, and a grant arriving after its team was removed reaches no one.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { rank, ROLES, type Role } from "../src/auth/actions";
import { ownRole, type RepoPolicy, type Subject } from "../src/auth/can";
import { reachRole, type Reach } from "../src/auth/reach";
import * as DirectorySql from "../src/tenant/directory/directory-sql";
import * as ReachSql from "../src/tenant/reach/reach-sql";
import type * as Tenant from "../src/tenant/tenant";
import {
  initTenantContext,
  initTenantDomain,
  type TenantDomain,
} from "../src/tenant/tenant-domain";
import * as TenantSql from "../src/tenant/tenant-sql";

/** mulberry32: the same worlds on every run, so a failure names its case. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const READER = "reader";
const ORG = "acme";
const PERSON = "ada";
const BOT = "botty";
const REPO = 1;

/** One operation on an organization's facts, as its streams deliver them. */
type Op =
  | { readonly op: "member"; readonly role: "owner" | "member" }
  | { readonly op: "unmember" }
  | { readonly op: "base"; readonly base: Role | null }
  | { readonly op: "team"; readonly teamId: number }
  | { readonly op: "unteam"; readonly teamId: number }
  | { readonly op: "join"; readonly teamId: number }
  | { readonly op: "leave"; readonly teamId: number }
  | { readonly op: "grant"; readonly teamId: number; readonly role: Role }
  | { readonly op: "ungrant"; readonly teamId: number };

/** One reader and one repository, and the history that made the facts. */
interface World {
  readonly ownerKind: "org" | "user" | "bot";
  readonly visibility: "public" | "private";
  readonly siteAdmin: boolean;
  /** The reader owns the repository (user), or owns the Bot that does (bot). */
  readonly isOwner: boolean;
  readonly direct: Role | null;
  /** For an organization's repository: what its streams delivered, in order. */
  readonly ops: readonly Op[];
}

/** The organization's facts at the end of a history, as GitHub defines them. */
interface OrgFacts {
  readonly membership: "none" | "member" | "owner";
  readonly base: Role | null;
  /** The reader's teams' grants on the repository: teams that exist, that the reader is in. */
  readonly teamGrants: readonly Role[];
  /** The teams the reader is in, that exist. */
  readonly teams: readonly number[];
  /** Every existing team's grant on the repository. */
  readonly grants: ReadonlyMap<number, Role>;
}

function world(rnd: () => number): World {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const role = (pNone: number): Role | null =>
    rnd() < pNone ? null : pick(ROLES);
  const ownerKind = pick(["org", "org", "user", "bot"] as const);
  const ops: Op[] = [];
  if (ownerKind === "org") {
    // The org's own stream is ordered: a team is joined only once it exists. A repository's
    // grants come on its own stream, unordered against the org's: at any point.
    const exists = new Set<number>();
    for (let n = Math.floor(rnd() * 24); n > 0; n--) {
      // Two teams, so histories revisit them: join, leave the org, rejoin, remove, regrant.
      const teamId = 1 + Math.floor(rnd() * 2);
      const kind = pick([
        "member",
        "member",
        "unmember",
        "base",
        "team",
        "team",
        "unteam",
        "join",
        "join",
        "leave",
        "grant",
        "grant",
        "ungrant",
      ] as const);
      if (kind === "member")
        ops.push({ op: "member", role: rnd() < 0.2 ? "owner" : "member" });
      else if (kind === "unmember") ops.push({ op: "unmember" });
      else if (kind === "base") ops.push({ op: "base", base: role(0.3) });
      else if (kind === "team") {
        exists.add(teamId);
        ops.push({ op: "team", teamId });
      } else if (kind === "unteam") {
        exists.delete(teamId);
        ops.push({ op: "unteam", teamId });
      } else if (kind === "join") {
        if (exists.has(teamId)) ops.push({ op: "join", teamId });
      } else if (kind === "leave") ops.push({ op: "leave", teamId });
      else if (kind === "grant")
        ops.push({ op: "grant", teamId, role: pick(ROLES) });
      else ops.push({ op: "ungrant", teamId });
    }
  }
  return {
    ownerKind,
    visibility: rnd() < 0.3 ? "public" : "private",
    siteAdmin: rnd() < 0.05,
    isOwner: ownerKind !== "org" && rnd() < 0.2,
    direct: role(0.6),
    ops,
  };
}

/**
 * The organization's facts after its history, by the definitions: leaving the org leaves every
 * team (and joining again restores none); removing a team removes its memberships and grants;
 * team ids aren't reused; a non-member can't join a team; only teams that exist grant anything.
 */
function orgFacts(ops: readonly Op[]): OrgFacts {
  let membership: OrgFacts["membership"] = "none";
  let base: Role | null = null;
  const exists = new Set<number>();
  const joined = new Set<number>();
  const grants = new Map<number, Role>();
  for (const o of ops) {
    if (o.op === "member") membership = o.role;
    else if (o.op === "unmember") {
      membership = "none";
      joined.clear();
    } else if (o.op === "base") base = o.base;
    else if (o.op === "team") exists.add(o.teamId);
    else if (o.op === "unteam") {
      exists.delete(o.teamId);
      joined.delete(o.teamId);
      grants.delete(o.teamId);
    } else if (o.op === "join") {
      if (membership !== "none") joined.add(o.teamId);
    } else if (o.op === "leave") joined.delete(o.teamId);
    else if (o.op === "grant") grants.set(o.teamId, o.role);
    else grants.delete(o.teamId);
  }
  const live = new Map([...grants].filter(([t]) => exists.has(t)));
  const teams = [...joined].filter((t) => exists.has(t));
  return {
    membership,
    base,
    teams,
    grants: live,
    teamGrants: teams.flatMap((t) => {
      const g = live.get(t);
      return g === undefined ? [] : [g];
    }),
  };
}

/** The facts as the rule reads them. */
function factsOf(w: World): Reach {
  const org = w.ownerKind === "org";
  const f = orgFacts(w.ops);
  return {
    siteAdmin: w.siteAdmin,
    owner: !org && w.isOwner,
    member:
      org && f.membership !== "none"
        ? { owner: f.membership === "owner", base: f.base, teams: f.teamGrants }
        : null,
    direct: w.direct,
    public: w.visibility === "public",
  };
}

/** The reader's login in a world: the owner itself when it owns the repository. */
const loginOf = (w: World): string =>
  w.isOwner && w.ownerKind !== "org" ? PERSON : READER;

/** The same world as can() is handed it: the owner's view of the reader, the repository's policy. */
function canOf(w: World): { readonly s: Subject; readonly r: RepoPolicy } {
  const org = w.ownerKind === "org";
  const f = orgFacts(w.ops);
  const owner = org ? ORG : w.ownerKind === "bot" ? BOT : PERSON;
  const s: Subject = {
    id: 1,
    login: loginOf(w),
    type: "User",
    siteAdmin: w.siteAdmin,
    owner: null,
    orgs:
      org && f.membership !== "none"
        ? {
            [ORG]: {
              role: f.membership === "owner" ? "owner" : "member",
              teams: f.teams.map((t) => String(t)),
            },
          }
        : {},
    chain: [],
    token: null,
  };
  const r: RepoPolicy = {
    id: REPO,
    owner,
    ownerType: org ? "Organization" : "User",
    name: "widgets",
    visibility: w.visibility,
    baseRole: org ? f.base : null,
    collaborators: new Map(
      w.direct !== null
        ? [[s.login.toLowerCase(), { role: w.direct, refs: undefined }]]
        : [],
    ),
    teams: Object.fromEntries(
      [...f.grants].map(([t, g]) => [String(t), g] as const),
    ),
    protected: [],
    ...(w.ownerKind === "bot" ? { botOwner: PERSON } : {}),
  };
  return { s, r };
}

/** A world's rows, written through the aspects' own write functions, in its tenant. */
function writeWorld(sql: SqlStorage, tenantId: number, w: World): void {
  const owner =
    w.ownerKind === "org" ? ORG : w.ownerKind === "bot" ? BOT : PERSON;
  DirectorySql.putRepo(sql, {
    tenantId,
    repoId: REPO,
    name: "widgets",
    owner,
    visibility: w.visibility,
  });
  if (w.ownerKind === "org")
    DirectorySql.putAccount(sql, {
      tenantId,
      login: ORG,
      accountId: 10,
      kind: "Organization",
      botOwner: null,
    });
  if (w.ownerKind === "bot") {
    DirectorySql.putAccount(sql, {
      tenantId,
      login: BOT,
      accountId: 11,
      kind: "Bot",
      botOwner: PERSON,
    });
    DirectorySql.putAccount(sql, {
      tenantId,
      login: PERSON,
      accountId: 12,
      kind: "User",
      botOwner: null,
    });
  }
  const login = loginOf(w);
  if (w.direct !== null)
    ReachSql.putAccess(sql, {
      tenantId,
      repoId: REPO,
      login,
      role: w.direct,
    });
  if (w.siteAdmin) ReachSql.putSiteAdmin(sql, { tenantId, login });
  for (const o of w.ops) {
    if (o.op === "member")
      ReachSql.putMember(sql, { tenantId, login, role: o.role });
    else if (o.op === "unmember")
      ReachSql.removeMember(sql, { tenantId, login });
    else if (o.op === "base") ReachSql.putBase(sql, { tenantId, base: o.base });
    else if (o.op === "team")
      ReachSql.putTeam(sql, {
        tenantId,
        teamId: o.teamId,
        slug: "t" + o.teamId,
      });
    else if (o.op === "unteam")
      ReachSql.removeTeam(sql, { tenantId, teamId: o.teamId });
    else if (o.op === "join")
      ReachSql.putTeamMember(sql, { tenantId, teamId: o.teamId, login });
    else if (o.op === "leave")
      ReachSql.removeTeamMember(sql, { tenantId, teamId: o.teamId, login });
    else if (o.op === "grant")
      ReachSql.putTeamGrant(sql, {
        tenantId,
        repoId: REPO,
        teamId: o.teamId,
        role: o.role,
      });
    else
      ReachSql.removeTeamGrant(sql, {
        tenantId,
        repoId: REPO,
        teamId: o.teamId,
      });
  }
}

/** The SQL rank of a world's reader on its repository. */
type RankRow = { readonly rk: number } & Record<string, SqlStorageValue>;

function sqlRank(
  sql: SqlStorage,
  tenantId: number,
  login: string,
  options: ReachSql.RankOptions,
): number {
  const q = ReachSql.rank(options);
  return sql
    .exec<RankRow>(
      "SELECT " +
        q.sql +
        " AS rk FROM repos r WHERE r.tenantId = ? AND r.repoId = ?",
      ...q.args(login),
      tenantId,
      REPO,
    )
    .one().rk;
}

/** A constructed Tenant to write worlds into: each world in a tenant of its own. */
function constructed(domain: TenantDomain, entity: Tenant.Val): Tenant.Context {
  const context = initTenantContext(domain, entity);
  TenantSql.insert(context.sql, entity);
  return context;
}

const CASES = 400;

describe("the one rule: reachRole, can() and the Tenant Domain's SQL agree", () => {
  it(`on ${CASES} random worlds, written in random orders, with and without the public term`, async () => {
    const rnd = prng(20261214);
    const worlds = Array.from({ length: CASES }, () => world(rnd));
    for (const [i, w] of worlds.entries()) {
      const { s, r } = canOf(w);
      expect(ownRole(s, r), "case " + i + ": " + JSON.stringify(w)).toBe(
        reachRole(factsOf(w)),
      );
    }
    const stub = env.TenantDomain.getByName("t990001");
    await runInDurableObject(stub, (domain: TenantDomain) => {
      const { sql } = constructed(domain, {
        tenantId: 990_001,
        login: ORG,
        kind: "Organization",
        createdAt: 0,
      });
      for (const [i, w] of worlds.entries()) {
        // Fully qualified keys: each world's rows are its own, in one object.
        const tenantId = i + 1;
        writeWorld(sql, tenantId, w);
        const f = factsOf(w);
        for (const pub of [false, true])
          expect(
            sqlRank(sql, tenantId, loginOf(w), { public: pub }),
            "case " + i + " (public term " + pub + "): " + JSON.stringify(w),
          ).toBe(rank(reachRole({ ...f, public: pub && f.public })));
      }
    });
  });

  it("a team removed, then granted on its repository's stream, reaches no one", async () => {
    const w: World = {
      ownerKind: "org",
      visibility: "private",
      siteAdmin: false,
      isOwner: false,
      direct: null,
      ops: [
        { op: "member", role: "member" },
        { op: "team", teamId: 1 },
        { op: "join", teamId: 1 },
        { op: "unteam", teamId: 1 },
        { op: "grant", teamId: 1, role: "write" },
      ],
    };
    expect(reachRole(factsOf(w))).toBe(null);
    await runInDurableObject(
      env.TenantDomain.getByName("t990002"),
      (domain: TenantDomain) => {
        const { sql } = constructed(domain, {
          tenantId: 990_002,
          login: ORG,
          kind: "Organization",
          createdAt: 0,
        });
        writeWorld(sql, 1, w);
        expect(sqlRank(sql, 1, READER, { public: false })).toBe(0);
      },
    );
  });

  // Each invariant the SQL relies on, by itself: the history, and what the rule says of it.
  const invariants: readonly (readonly [string, readonly Op[], Role | null])[] =
    [
      [
        "leaving the org leaves every team",
        [
          { op: "team", teamId: 1 },
          { op: "grant", teamId: 1, role: "write" },
          { op: "member", role: "member" },
          { op: "join", teamId: 1 },
          { op: "unmember" },
        ],
        null,
      ],
      [
        "joining the org again restores no team",
        [
          { op: "team", teamId: 1 },
          { op: "grant", teamId: 1, role: "write" },
          { op: "member", role: "member" },
          { op: "join", teamId: 1 },
          { op: "unmember" },
          { op: "member", role: "member" },
        ],
        null,
      ],
      [
        "a non-member can't join a team",
        [
          { op: "team", teamId: 1 },
          { op: "grant", teamId: 1, role: "write" },
          { op: "join", teamId: 1 },
          { op: "member", role: "member" },
        ],
        null,
      ],
      [
        "removing a team removes its memberships",
        [
          { op: "member", role: "member" },
          { op: "team", teamId: 1 },
          { op: "join", teamId: 1 },
          { op: "grant", teamId: 1, role: "write" },
          { op: "unteam", teamId: 1 },
          { op: "team", teamId: 2 },
          { op: "grant", teamId: 1, role: "maintain" },
        ],
        null,
      ],
      [
        "removing a team removes its grants",
        [
          { op: "member", role: "member" },
          { op: "team", teamId: 1 },
          { op: "grant", teamId: 1, role: "write" },
          { op: "unteam", teamId: 1 },
          { op: "team", teamId: 1 },
          { op: "join", teamId: 1 },
        ],
        null,
      ],
      [
        "a member's team grants, and the base role",
        [
          { op: "base", base: "read" },
          { op: "member", role: "member" },
          { op: "team", teamId: 1 },
          { op: "join", teamId: 1 },
          { op: "grant", teamId: 1, role: "maintain" },
        ],
        "maintain",
      ],
    ];
  for (const [name, ops, expected] of invariants)
    it("invariant: " + name, async () => {
      const w: World = {
        ownerKind: "org",
        visibility: "private",
        siteAdmin: false,
        isOwner: false,
        direct: null,
        ops,
      };
      expect(reachRole(factsOf(w))).toBe(expected);
      const tenantId = 990_100 + invariants.findIndex(([n]) => n === name);
      await runInDurableObject(
        env.TenantDomain.getByName("t" + tenantId),
        (domain: TenantDomain) => {
          const { sql } = constructed(domain, {
            tenantId,
            login: ORG,
            kind: "Organization",
            createdAt: 0,
          });
          writeWorld(sql, tenantId, w);
          expect(sqlRank(sql, tenantId, READER, { public: false })).toBe(
            rank(expected),
          );
        },
      );
    });

  it("a Tenant never constructed has no context, and looking writes nothing", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName("t990003"),
      (domain: TenantDomain, state) => {
        const before = state.storage.sql.databaseSize;
        expect(initTenantDomain(domain)).toBe(undefined);
        expect(state.storage.sql.databaseSize).toBe(before);
      },
    );
  });
});
