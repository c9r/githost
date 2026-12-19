// The Tenant Domain itself: every contract fixture replayed against it (the callee's half of
// test/tenant-client.test.ts), the one rule cross-checked against a model written from its
// statement, and the invariants its writes keep (ingest order, membership, grant versions).
//
// Each test builds the fixtures' world through the Domain's own routes: construction, Account's
// and Repo's streams, the base role, and an invitation accepted. Nothing is written behind its back
// except in the cross-test, which writes the rule's rows directly to reach worlds no route builds
// in a few calls.
import * as ReachToldOps from "../src/tenant/reach/reach-told-ops.ts";
import * as RefusedReplayOps from "../src/tenant/ingest/refused-replay-ops.ts";
import * as IngestSql from "../src/tenant/ingest/ingest-sql.ts";
import * as Acts from "../src/acts/acts.ts";
import * as OwnersOps from "../src/tenant/reach/owners-ops.ts";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IssuerName, Principal } from "@githost/lib/claims";
import { AGENT_IDS, BLOCK_SIZE, blockOf } from "@githost/directory/read";
import * as Audit from "@githost/lib/audit";
import * as AuditActs from "../src/tenant/audit-acts.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import { addAccount, applyDirectory } from "./directory.ts";
import { POSTED_SQL } from "../src/events/excerpt.ts";
import * as DirectoryCursor from "../src/tenant/directory/directory-cursor.ts";
import * as SaidSql from "../src/said/said-sql.ts";
import * as WaitingSql from "../src/tenant/waiting/waiting-sql.ts";
import * as StatusSql from "../src/tenant/status/status-sql.ts";
import * as Status from "../src/tenant/status/status.ts";
import type * as Timeline from "../src/tenant/timeline/timeline.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import type * as Directory from "../src/tenant/directory/directory.ts";
import * as DirectoryOps from "../src/tenant/directory/directory-ops.ts";
import * as DirectorySql from "../src/tenant/directory/directory-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as Feed from "../src/tenant/feed/feed.ts";
import type * as DefaultChecks from "../src/default-checks/default-checks.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import * as ReachAskersOps from "../src/tenant/reach/reach-askers-ops.ts";
import * as ReachOps from "../src/tenant/reach/reach-ops.ts";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import MAKER_ONLY from "../migrations/reach/0019-maker-only.sql";
import CHAIN_ROLES from "../migrations/reach/0020-chain-roles.sql";
import TEAM_MAINTAINERS from "../migrations/reach/0022-team-maintainers.sql";
import FAILED_CAUSES from "../migrations/timeline-causes/0001-failed-causes.sql";
import * as Reach from "../src/tenant/reach/reach.ts";
import type * as Reviews from "../src/tenant/reviews/reviews.ts";
import type * as Usage from "../src/tenant/usage/usage.ts";
import * as ViewsSql from "../src/tenant/views/views-sql.ts";
import {
  ACCOUNTS,
  REPOS,
  type Account,
  type Caller,
  type Fixture,
} from "./fixtures/fixture.ts";
import {
  AGENT_GRANT,
  ORG_AGENT_GRANT,
  TENANT_FIXTURES,
} from "./fixtures/tenant.ts";
import roleGivers0001 from "../migrations/role-givers/0001-role-givers.sql";
import { expectFixtureAnswer } from "./domain-replay.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const A = ACCOUNTS;

const LOGINS: Readonly<Record<Account, string>> = {
  person: "mona",
  stranger: "hubot",
  org: "octo-org",
  member: "lisa",
  newOrg: "new-org",
  agent: "mona-bot",
  orgAgent: "octo-bot",
};

const KEYS: Partial<Readonly<Record<IssuerName, string>>> = {
  auth: TEST_KEYS.authPrivate,
  repo: TEST_KEYS.repoPrivate,
  api: TEST_KEYS.apiPrivate,
  mcp: TEST_KEYS.mcpPrivate,
  web: TEST_KEYS.webPrivate,
};

/** The grant versions auth seals in the world: person's agent was narrowed to 3. */
const WORLD_GRANT_VERSIONS: Partial<Readonly<Record<Account, number>>> = {
  agent: 3,
  orgAgent: 0,
};

/** The principal claims auth would seal for a fixture account (`grantVersion`: an agent's, as auth holds it). */
function principal(as: Account, grantVersion?: number | null): Principal {
  const id = A[as];
  const agentOwner =
    as === "agent" ? A.person : as === "orgAgent" ? A.org : null;
  return {
    kind: agentOwner === null ? "user" : "agent",
    id,
    login: LOGINS[as],
    owner: agentOwner,
    // An org's agent was made by a person who owns the org: its chain ends in them.
    chain: as === "orgAgent" ? [A.person] : [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion:
      agentOwner === null
        ? null
        : (grantVersion ?? WORLD_GRANT_VERSIONS[as] ?? 0),
  };
}

async function sealFor(caller: Caller): Promise<string | null> {
  switch (caller.kind) {
    case "anonymous":
      return null;
    case "seal":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: principal(caller.as),
      });
    case "runner":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "runner",
          runner: caller.runner,
          owner: A[caller.owner],
          queues: [],
        },
      });
    case "service": {
      const key = KEYS[caller.iss];
      if (key === undefined) throw new Error("no test key for " + caller.iss);
      return testSeal({
        iss: caller.iss,
        key,
        sub: {
          kind: "service",
          purpose: caller.purpose,
          ...(caller.on !== undefined
            ? {
                on: await testSeal({
                  iss: "auth",
                  key: TEST_KEYS.authPrivate,
                  sub: principal(caller.on),
                }),
              }
            : caller.for === null
              ? { anonymous: true as const }
              : { for: A[caller.for] }),
        },
      });
    }
  }
}

/** Rows written behind the routes: who has access can't change with no act in force. */
function seeded(state: DurableObjectState, write: () => void): void {
  AuditSql.act(state.storage, { actor: Audit.NOBODY, now: Date.now() }, write);
}

const tenantName = (as: Account): string => "t" + String(A[as]);

async function call(
  object: string,
  method: string,
  path: string,
  caller: Caller,
  body: unknown = null,
): Promise<Response> {
  const seal = await sealFor(caller);
  return env.TenantDomain.getByName(object).fetch(
    "https://tenant.local" + path,
    {
      method,
      headers: {
        ...(seal === null ? {} : { Authorization: "Bearer " + seal }),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    },
  );
}

/** A call that must succeed; its JSON answer, or null for 204. */
/** One field of a JSON answer, or undefined where it isn't an object. */
function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (Reflect.get(value, key) as unknown)
    : undefined;
}

async function ok(
  object: string,
  method: string,
  path: string,
  caller: Caller,
  body: unknown = null,
): Promise<unknown> {
  const res = await call(object, method, path, caller, body);
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + " → " + String(res.status) + " " + text,
    );
  return text === "" ? null : JSON.parse(text);
}

const auth = (purpose: string): Caller => ({
  kind: "service",
  iss: "auth",
  purpose,
  for: null,
});
const repoSvc = (purpose: string): Caller => ({
  kind: "service",
  iss: "repo",
  purpose,
  for: null,
});
const as = (who: Account): Caller => ({ kind: "seal", as: who });
/** api for a site administrator. */
const ADMIN: Caller = {
  kind: "service",
  iss: "api",
  purpose: "admin",
  for: "person",
};

/**
 * A person's first grant on a repository, the only way one comes: the person (who administers
 * person's and org's repositories) invites `who`, and `who` accepts.
 */
async function grantByInvitation(
  object: string,
  repoId: number,
  who: Account,
  grant: {
    readonly role: Reach.Role;
    readonly refs?: readonly string[];
    readonly paths?: readonly string[];
  },
): Promise<void> {
  const made = await ok(object, "POST", "/reach/invitations", as("person"), {
    kind: "repo",
    repoId,
    inviteeId: A[who],
    role: grant.role,
    refs: grant.refs ?? null,
    paths: grant.paths ?? null,
  });
  const id = String(Reflect.get(Object(made), "inviteId"));
  await ok(object, "POST", "/reach/invitations/" + id + "/accept", as(who));
}

const limits: Usage.Limits = {
  unlimited: false,
  plan: "free",
  label: "Free",
  account: "mona",
  page: "https://githost.test/settings/billing",
  grace: 1.1,
  storageBytes: 1_000_000_000,
  repoCount: 100,
  ciSeconds: 120_000,
};

/** auth's account/grant: the agent's grant, whole, at `version` (null: unrestricted). */
function grantEvent(
  seq: number,
  accountId: number,
  version: number,
  grant: Reach.AgentGrant | null,
  stopped: Reach.AgentStop | null = null,
): Ingest.StreamEvent {
  return {
    type: "account/grant",
    seq,
    at: 0,
    accountId,
    version,
    grant,
    stopped,
  };
}

function created(
  who: Account,
  kind: "User" | "Organization" | "Bot",
  ownerId: number | null,
): Ingest.StreamEvent {
  return {
    type: "account/created",
    seq: 1,
    at: 0,
    accountId: A[who],
    login: LOGINS[who],
    kind,
    ownerId,
    name: LOGINS[who],
  };
}

async function deliver(
  object: string,
  stream: Ingest.StreamRef,
  events: readonly Ingest.StreamEvent[],
): Promise<unknown> {
  const caller =
    stream.kind === "repo" ? repoSvc("replication") : auth("replication");
  return ok(object, "POST", "/replication/deliver", caller, { stream, events });
}

/** An agent's owner, as the directory's id blocks say it. */
async function ownedBy(agentId: number, ownerId: number): Promise<void> {
  await env.directory
    .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
    .bind(blockOf(agentId), ownerId)
    .run();
}

/** The fixtures' world (test/fixtures/tenant.ts), built through the routes. */
async function buildWorld(): Promise<void> {
  // The directory's tables: a team's slug is checked against the org's agents' names there.
  await applyDirectory(env.directory);
  // The org's first owner is a live account there, as everywhere: whether an owner can act is read
  // from it (OwnersOps). A revoke another test left is put back.
  await addAccount(env.directory, { id: A.person, login: "mona" });
  await env.directory.prepare("UPDATE accounts SET revoked = 0").run();
  for (const who of ["person", "stranger", "org", "newOrg"] as const)
    await ok(tenantName(who), "DELETE", "/", auth("delete"));
  const t101 = tenantName("person");
  const t104 = tenantName("org");
  await ok(t101, "POST", "/", auth("construct"), {
    tenantId: A.person,
    kind: "User",
    firstOwner: null,
  });
  await ok(t104, "POST", "/", auth("construct"), {
    tenantId: A.org,
    kind: "Organization",
    firstOwner: A.person,
  });
  // person's Tenant: person (created, then the plan), its agent at grant version 3 with
  // AGENT_GRANT, personRepo.
  await deliver(t101, { kind: "account", id: A.person }, [
    created("person", "User", null),
    { type: "account/plan", seq: 2, at: 0, accountId: A.person, limits },
  ]);
  await deliver(t101, { kind: "account", id: A.agent }, [
    created("agent", "Bot", A.person),
    grantEvent(2, A.agent, 3, AGENT_GRANT),
  ]);
  await deliver(t101, { kind: "repo", id: REPOS.personRepo }, [
    {
      type: "repo/created",
      seq: 1,
      at: 0,
      repoId: REPOS.personRepo,
      name: "kiosk",
      ownerId: A.person,
      visibility: "public",
    },
  ]);
  // org's Tenant: org, its agent (ORG_AGENT_GRANT, version 0, as auth delivers it at construction),
  // the people it knows, orgRepo; base read; member joined.
  await deliver(t104, { kind: "account", id: A.org }, [
    created("org", "Organization", null),
  ]);
  await deliver(t104, { kind: "account", id: A.orgAgent }, [
    created("orgAgent", "Bot", A.org),
    grantEvent(2, A.orgAgent, 0, ORG_AGENT_GRANT),
  ]);
  await deliver(t104, { kind: "repo", id: REPOS.orgRepo }, [
    {
      type: "repo/created",
      seq: 1,
      at: 0,
      repoId: REPOS.orgRepo,
      name: "vault",
      ownerId: A.org,
      visibility: "private",
    },
  ]);
  await ok(t104, "PUT", "/reach/base", as("person"), { base: "read" });
  const toStranger = await ok(
    t104,
    "POST",
    "/reach/invitations",
    as("person"),
    {
      kind: "org",
      repoId: null,
      inviteeId: A.stranger,
      role: "member",
    },
  );
  expect(toStranger).toMatchObject({ inviteId: 1 });
  const toMember = await ok(t104, "POST", "/reach/invitations", as("person"), {
    kind: "org",
    repoId: null,
    inviteeId: A.member,
    role: "member",
  });
  expect(toMember).toMatchObject({ inviteId: 2 });
  await ok(t104, "POST", "/reach/invitations/2/accept", as("member"));
  // The world's invitations go unannounced: their Inbox notices are one test's subject (which
  // queues its own), and the Tenant's alarm budget would otherwise spend a test's drain on them.
  await runInDurableObject(
    env.TenantDomain.getByName(t104),
    async (_i: TenantDomain, state: DurableObjectState) => {
      state.storage.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'reach/invited'",
      );
    },
  );
}

async function replayAgainstDomain(
  f: Fixture<unknown, unknown>,
): Promise<void> {
  if (f.object === null) throw new Error("a Tenant fixture names its object");
  await expectFixtureAnswer(
    f,
    await call(f.object.name, f.method, f.path, f.caller, f.body),
  );
}

describe("the Tenant against its contract fixtures", () => {
  beforeEach(buildWorld);
  for (const [key, f] of Object.entries(TENANT_FIXTURES))
    it(key + ": " + f.name, async () => {
      await replayAgainstDomain(f);
    });
});

// ---- the rule, cross-checked ----

const RANK: Readonly<Record<Reach.Role, number>> = {
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};
const ROLE_LIST: readonly Reach.Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];

interface ModelAccount {
  readonly id: number;
  readonly kind: "User" | "Organization" | "Bot";
  readonly ownerId: number | null;
}

interface Model {
  readonly accounts: readonly ModelAccount[];
  readonly repos: readonly {
    readonly repoId: number;
    readonly ownerId: number;
    readonly visibility: "public" | "private";
  }[];
  readonly members: ReadonlyMap<number, "owner" | "member">;
  readonly base: Reach.Role | null;
  /** team id → its members, and its grants by repo. */
  readonly teams: ReadonlyMap<
    number,
    {
      readonly members: ReadonlySet<number>;
      readonly grants: ReadonlyMap<number, Reach.Role>;
    }
  >;
  /** "repoId:accountId" → role. */
  readonly access: ReadonlyMap<string, Reach.Role>;
}

/** The rule as its statement reads (design/tenant.md, "The one rule"), written apart from its SQL. */
function modelRank(
  m: Model,
  repoId: number,
  accountId: number,
  withPublic: boolean,
): number {
  const repo = m.repos.find((r) => r.repoId === repoId);
  if (repo === undefined) return 0;
  const account = (id: number): ModelAccount | undefined =>
    m.accounts.find((a) => a.id === id);
  const ranks: number[] = [0];
  // Owner: the owner; the person whose agent owns it. An owner's agent gets nothing from ownership
  // (main's rule; rev-authority's A-339): only what it's granted.
  const owner = account(repo.ownerId);
  if (repo.ownerId === accountId) ranks.push(5);
  if (
    owner?.kind === "Bot" &&
    owner.ownerId === accountId &&
    account(accountId)?.kind === "User"
  )
    ranks.push(5);
  // Member: only on an organization's repository.
  if (owner?.kind === "Organization") {
    const role = m.members.get(accountId);
    if (role === "owner") ranks.push(5);
    if (role === "member" && m.base !== null) ranks.push(RANK[m.base]);
    for (const team of m.teams.values()) {
      const grant = team.grants.get(repoId);
      if (team.members.has(accountId) && grant !== undefined)
        ranks.push(RANK[grant]);
    }
  }
  const direct = m.access.get(String(repoId) + ":" + String(accountId));
  if (direct !== undefined) ranks.push(RANK[direct]);
  if (withPublic && repo.visibility === "public") ranks.push(1);
  return Math.max(...ranks);
}

/** A small deterministic generator, so a failure names the world that made it. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomModel(seed: number, orgId: number): Model {
  const rnd = prng(seed);
  const pick = <T>(xs: readonly T[]): T => {
    const x = xs[Math.floor(rnd() * xs.length)];
    if (x === undefined) throw new Error("empty pick");
    return x;
  };
  const people = [1, 2, 3, 4, 5].map((i) => orgId * 10 + i);
  const accounts: ModelAccount[] = [
    { id: orgId, kind: "Organization", ownerId: null },
    ...people.map((id): ModelAccount => ({ id, kind: "User", ownerId: null })),
    // A person's agent and the org's own agent, both able to own repositories.
    { id: orgId * 10 + 7, kind: "Bot", ownerId: pick(people) },
    { id: orgId * 10 + 8, kind: "Bot", ownerId: orgId },
  ];
  const owners = [orgId, orgId, orgId * 10 + 7, orgId * 10 + 8, pick(people)];
  const repos = [1, 2, 3, 4].map((i) => ({
    repoId: orgId * 100 + i,
    ownerId: pick(owners),
    visibility: rnd() < 0.3 ? ("public" as const) : ("private" as const),
  }));
  const members = new Map<number, "owner" | "member">();
  for (const p of people) {
    const r = rnd();
    if (r < 0.2) members.set(p, "owner");
    else if (r < 0.7) members.set(p, "member");
  }
  const memberIds = [...members.keys()];
  const teams = new Map<
    number,
    { members: Set<number>; grants: Map<number, Reach.Role> }
  >();
  for (const teamId of [1, 2]) {
    const tm = new Set(memberIds.filter(() => rnd() < 0.5));
    const grants = new Map<number, Reach.Role>();
    for (const r of repos)
      if (rnd() < 0.4) grants.set(r.repoId, pick(ROLE_LIST));
    teams.set(teamId, { members: tm, grants });
  }
  const access = new Map<string, Reach.Role>();
  for (const r of repos)
    for (const a of accounts)
      if (rnd() < 0.15)
        access.set(String(r.repoId) + ":" + String(a.id), pick(ROLE_LIST));
  return {
    accounts,
    repos,
    members,
    base: rnd() < 0.3 ? null : pick(ROLE_LIST),
    teams,
    access,
  };
}

describe("the one rule", () => {
  it("answers as its statement does, over 60 generated organizations", async () => {
    const name = "t" + String(9_000);
    await ok(name, "DELETE", "/", auth("delete"));
    await ok(name, "POST", "/", auth("construct"), {
      tenantId: 9_000,
      kind: "Organization",
      firstOwner: 1,
    });
    const stub = env.TenantDomain.getByName(name);
    const mismatches: string[] = [];
    await runInDurableObject(
      stub,
      (_instance: unknown, state: DurableObjectState) => {
        const sql = state.storage.sql;
        for (let seed = 1; seed <= 60; seed++) {
          const orgId = 9_000 + seed;
          const m = randomModel(seed, orgId);
          seeded(state, () => {
            for (const t of [
              "accounts",
              "repos",
              "members",
              "team_members",
              "team_grants",
              "teams",
              "access",
            ])
              sql.exec("DELETE FROM " + t);
            for (const a of m.accounts)
              DirectorySql.putAccount(sql, {
                accountId: a.id,
                login: "a" + String(a.id),
                kind: a.kind,
                name: "",
                ownerId: a.ownerId,
              });
            for (const r of m.repos)
              DirectorySql.putRepo(sql, {
                ...r,
                name: "r" + String(r.repoId),
                createdAt: 0,
              });
            for (const [id, role] of m.members)
              ReachSql.putMember(sql, id, role);
            ReachSql.putBase(sql, m.base);
            for (const [teamId, team] of m.teams) {
              // Organization 0's range starts at 1, the model's own numbers.
              ReachSql.insertTeam(
                sql,
                0,
                "team-" + String(teamId),
                "Team " + String(teamId),
              );
              for (const id of team.members)
                ReachSql.putTeamMember(sql, teamId, id, null);
              for (const [repoId, role] of team.grants)
                ReachSql.putTeamGrant(sql, repoId, teamId, role);
            }
            for (const [k, role] of m.access) {
              const [repoId, accountId] = k.split(":").map(Number);
              if (repoId === undefined || accountId === undefined) continue;
              ReachSql.putAccess(sql, repoId, accountId, {
                role,
                refs: null,
                paths: null,
              });
            }
          });
          const everyone = [...m.accounts.map((a) => a.id), 424_242];
          for (const r of m.repos)
            for (const id of everyone)
              for (const withPublic of [true, false]) {
                const got = ReachSql.rankOn(sql, r.repoId, id, {
                  public: withPublic,
                  direct: true,
                });
                const want = modelRank(m, r.repoId, id, withPublic);
                if (got !== want)
                  mismatches.push(
                    `seed ${String(seed)} repo ${String(r.repoId)} (owner ${String(r.ownerId)}) ` +
                      `account ${String(id)} public=${String(withPublic)}: sql ${String(got)}, model ${String(want)}`,
                  );
              }
        }
      },
    );
    expect(mismatches).toEqual([]);
  });

  it("gives an owner's agents no role from ownership, only the floor or what they're granted, a person's and an org's alike", async () => {
    await buildWorld();
    const role = async (
      object: string,
      repoId: number,
      accountId: number,
      chain: readonly number[],
      homeId: number,
    ) =>
      ok(
        object,
        "GET",
        "/reach/role?repoId=" +
          String(repoId) +
          "&accountId=" +
          String(accountId) +
          "&chain=" +
          chain.join(",") +
          "&homeId=" +
          String(homeId),
        repoSvc("authorize"),
      );
    // person's agent on person's public repository, ungranted: nothing, alone and acting for
    // person. That it's public is the repository's own to say (can.ts).
    expect(
      await role(tenantName("person"), REPOS.personRepo, A.agent, [], A.person),
    ).toMatchObject({
      role: null,
      inside: false,
      grantVersion: 3,
    });
    expect(
      await role(
        tenantName("person"),
        REPOS.personRepo,
        A.agent,
        [A.person],
        A.person,
      ),
    ).toMatchObject({ role: null, inside: false });
    // org's agent on org's private repository: its grant is its role there, and an unrestricted
    // one may do all the organization may, capped by whoever is in its chain (an owner: admin; a
    // member: the base's read). With no person in its chain, nothing.
    expect(
      await role(tenantName("org"), REPOS.orgRepo, A.orgAgent, [], A.org),
    ).toMatchObject({
      role: null,
      grantVersion: 0,
    });
    expect(
      await role(
        tenantName("org"),
        REPOS.orgRepo,
        A.orgAgent,
        [A.person],
        A.org,
      ),
    ).toMatchObject({ role: "admin" });
    expect(
      await role(
        tenantName("org"),
        REPOS.orgRepo,
        A.orgAgent,
        [A.member],
        A.org,
      ),
    ).toMatchObject({ role: "read" });
    // Granted admin by its owner, each agent holds exactly that grant.
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    expect(
      await role(tenantName("person"), REPOS.personRepo, A.agent, [], A.person),
    ).toMatchObject({
      role: "admin",
      inside: true,
      grantVersion: 3,
    });
    expect(
      await role(
        tenantName("person"),
        REPOS.personRepo,
        A.agent,
        [A.person],
        A.person,
      ),
    ).toMatchObject({ role: "admin", inside: true });
    // Someone with no role on the public repository has none here, and neither does the granted agent
    // acting for them: that they read it is the repository's own to say.
    expect(
      await ok(
        tenantName("person"),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.personRepo) +
          "&accountId=" +
          String(A.stranger) +
          "&chain=",
        repoSvc("authorize"),
      ),
    ).toMatchObject({ role: null, inside: false });
    expect(
      await role(
        tenantName("person"),
        REPOS.personRepo,
        A.agent,
        [A.stranger],
        A.person,
      ),
    ).toMatchObject({ role: null, inside: false });
    expect(
      await role(
        tenantName("org"),
        REPOS.orgRepo,
        A.orgAgent,
        [A.person],
        A.org,
      ),
    ).toMatchObject({
      role: "admin",
      grantVersion: 0,
    });
    // With an org member in its chain, it's capped at the member's base read.
    expect(
      await role(
        tenantName("org"),
        REPOS.orgRepo,
        A.orgAgent,
        [A.member],
        A.org,
      ),
    ).toMatchObject({ role: "read", inside: true });
    // person's agent has nothing on org's repository by being person's.
    expect(
      await role(tenantName("org"), REPOS.orgRepo, A.agent, [], A.person),
    ).toMatchObject({
      role: null,
      grantVersion: 3,
    });
  });

  it("lets an agent whose grant names no metadata read the people of a repository it holds a role on", async () => {
    // Any grant that reaches a repository sees its metadata, as repo's can() and GitHub hold;
    // AGENT_GRANT names contents and issues only. The Overview reads this list for everyone
    // inside, so a refusal here was a 404 page (program#392).
    await buildWorld();
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    const listed = await ok(
      tenantName("person"),
      "GET",
      "/reach/people?affiliation=direct&repoId=" + String(REPOS.personRepo),
      as("agent"),
    );
    expect(Reflect.get(Object(listed), "people")).toEqual(
      expect.arrayContaining([expect.objectContaining({ accountId: A.agent })]),
    );
  });

  it("gives an org's agent its grant as its role in the org's repositories, whatever the base or a direct role says", async () => {
    await buildWorld();
    const t = tenantName("org");
    const roleNow = async (chain: readonly number[] = [A.person]) =>
      ok(
        t,
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.orgAgent) +
          "&chain=" +
          chain.join(",") +
          "&homeId=" +
          String(A.org),
        repoSvc("authorize"),
      );
    const grant = (
      scopes: Reach.AgentGrant["scopes"],
      repos: Reach.AgentGrant["repos"],
    ): Reach.AgentGrant => ({
      scopes,
      repos,
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    });
    let seq = 3;
    const give = async (g: Reach.AgentGrant) => {
      await deliver(t, { kind: "account", id: A.orgAgent }, [
        grantEvent(seq, A.orgAgent, seq, g),
      ]);
      seq += 1;
    };
    // Base read, but its grant says write here: write.
    await give(grant({ contents: "write" }, [REPOS.orgRepo]));
    expect(await roleNow()).toMatchObject({ role: "write", inside: true });
    // Every repository, administration: admin.
    await give(grant({ contents: "write", administration: "write" }, "all"));
    expect(await roleNow()).toMatchObject({ role: "admin" });
    // Read only: read, though a direct role says admin.
    await ok(
      t,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    await give(grant({ contents: "read" }, [REPOS.orgRepo]));
    expect(await roleNow()).toMatchObject({ role: "read" });
    // A grant that doesn't name the repository: none, whatever the base gives a member.
    await give(grant({ contents: "write" }, [REPOS.orgRepo + 1]));
    expect(await roleNow()).toMatchObject({ role: null, inside: false });
    // Whoever is in its chain still caps it, and is named: a member at the base's read.
    await give(grant({ contents: "write" }, [REPOS.orgRepo]));
    expect(await roleNow([A.member])).toMatchObject({
      role: "read",
      cappedBy: { accountId: A.member, role: "read" },
    });
    expect(await roleNow()).toMatchObject({ role: "write", cappedBy: null });
    // No grant: what the org's members read under its base role, and no more. Never admin, though
    // a direct role says so, and nothing once the base gives members nothing.
    await deliver(t, { kind: "account", id: A.orgAgent }, [
      grantEvent(seq, A.orgAgent, seq, null),
    ]);
    seq += 1;
    expect(await roleNow()).toMatchObject({ role: "read" });
    await ok(t, "PUT", "/reach/base", as("person"), { base: null });
    expect(await roleNow()).toMatchObject({ role: null, inside: false });
    await ok(t, "PUT", "/reach/base", as("person"), { base: "write" });
    expect(await roleNow()).toMatchObject({ role: "read" });
    await ok(t, "PUT", "/reach/base", as("person"), { base: "read" });
    await give(grant({ contents: "write" }, [REPOS.orgRepo]));
    // The repository's people list it by its grant, with the role it acts with, and then the direct
    // role the grant overrides, so its row can say what the grant limited.
    const listed = await ok(
      t,
      "GET",
      "/reach/people?repoId=" + String(REPOS.orgRepo),
      as("person"),
    );
    const people: unknown = Reflect.get(Object(listed), "people");
    expect(
      Array.isArray(people)
        ? people.find((p) => Reflect.get(Object(p), "accountId") === A.orgAgent)
        : undefined,
    ).toEqual({
      accountId: A.orgAgent,
      role: "write",
      sources: [
        { kind: "grant", role: "write" },
        { kind: "direct", role: "admin" },
      ],
      refs: null,
      paths: null,
      limitedBy: null,
    });
    // In a team whose role is above its grant's, the team is named apart: it doesn't reach agents.
    await ok(t, "PUT", "/reach/members/" + String(A.orgAgent), as("person"), {
      role: "member",
    });
    const ops = await ok(t, "POST", "/reach/teams", as("person"), {
      slug: "ops",
      name: "Ops",
    });
    await ok(
      t,
      "PUT",
      "/reach/teams/" +
        String(Reflect.get(Object(ops), "teamId")) +
        "/members/" +
        String(A.orgAgent),
      as("person"),
    );
    await ok(
      t,
      "PUT",
      "/reach/team-slugs/ops/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "maintain" },
    );
    const inTeam = await ok(
      t,
      "GET",
      "/reach/people?repoId=" + String(REPOS.orgRepo),
      as("person"),
    );
    const teamed: unknown = Reflect.get(Object(inTeam), "people");
    expect(
      Array.isArray(teamed)
        ? teamed.find((p) => Reflect.get(Object(p), "accountId") === A.orgAgent)
        : undefined,
    ).toMatchObject({
      role: "write",
      sources: [
        { kind: "grant", role: "write" },
        { kind: "direct", role: "admin" },
      ],
      teamAbove: { team: "ops", role: "maintain" },
    });
    // Its grant is its role here, so it isn't among the direct grants, whatever else names it: a
    // page of such agents once read as "more to follow" over an empty list.
    const direct = await ok(
      t,
      "GET",
      "/reach/people?affiliation=direct&repoId=" + String(REPOS.orgRepo),
      as("person"),
    );
    const directPeople: unknown = Reflect.get(Object(direct), "people");
    expect(
      Array.isArray(directPeople) &&
        directPeople.some(
          (p) => Reflect.get(Object(p), "accountId") === A.orgAgent,
        ),
    ).toBe(false);
  });
});

// ---- ingest ----

describe("ingest", () => {
  beforeEach(buildWorld);

  it("acks a resend again without applying it, and applies past a gap", async () => {
    const t = tenantName("person");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    const renamed = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/renamed",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      name,
    });
    expect(
      await deliver(t, stream, [renamed(1, "ignored"), renamed(2, "kiosk-2")]),
    ).toEqual({
      acked: 2,
      refused: [],
    });
    // A Repo numbers its items by its log, so its seqs increase with gaps.
    expect(await deliver(t, stream, [renamed(4, "kiosk-4")])).toEqual({
      acked: 4,
      refused: [],
    });
    expect(await deliver(t, stream, [renamed(3, "too-late")])).toEqual({
      acked: 4,
      refused: [],
    });
    const list = await ok(
      t,
      "GET",
      "/directory/repos?after=0&limit=100",
      auth("list"),
    );
    expect(list).toMatchObject({ repos: [{ name: "kiosk-4" }] });
  });

  it("refuses an event that isn't its stream's, and acks past it", async () => {
    const t = tenantName("person");
    expect(
      await deliver(t, { kind: "repo", id: REPOS.personRepo }, [
        { type: "repo/renamed", seq: 2, at: 0, repoId: 999, name: "elsewhere" },
      ]),
    ).toEqual({ acked: 2, refused: [2] });
  });

  it("refuses an event that throws in apply, rolled back alone, and applies the ones behind it", async () => {
    const t = tenantName("person");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    const renamed = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/renamed",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      name,
    });
    // A name the directory's rows won't take, as a CHECK refuses a row: the write throws.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "CREATE TRIGGER refuse_bad BEFORE UPDATE OF name ON repos WHEN NEW.name = 'bad' " +
            "BEGIN SELECT RAISE(ABORT, 'no bad names'); END",
        );
      },
    );
    expect(
      await deliver(t, stream, [
        renamed(1, "first"),
        renamed(2, "bad"),
        renamed(3, "kiosk-3"),
      ]),
    ).toEqual({ acked: 3, refused: [2] });
    const list = await ok(
      t,
      "GET",
      "/directory/repos?after=0&limit=100",
      auth("list"),
    );
    expect(list).toMatchObject({ repos: [{ name: "kiosk-3" }] });
    // Kept whole for a site administrator, and applied again once a deploy has fixed the cause.
    const ANY_TEXT: unknown = expect.any(String);
    const SAYS_NO_BAD_NAMES: unknown = expect.stringContaining("no bad names");
    expect(await ok(t, "GET", "/ingest/refused", ADMIN)).toEqual({
      refused: [
        {
          stream,
          seq: 2,
          type: "repo/renamed",
          refused_at: ANY_TEXT,
          event: renamed(2, "bad"),
        },
      ],
      next: null,
    });
    // A newer name has applied since: replaying the old one would set it back, so it's refused.
    const stale = await call(t, "POST", "/ingest/replay", ADMIN, {
      stream,
      seq: 2,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ type: "superseded" });
    // The newest name refused: replayed while its cause stands, it's kept; once it's gone, it applies.
    expect(await deliver(t, stream, [renamed(4, "bad")])).toEqual({
      acked: 4,
      refused: [4],
    });
    const again = await ok(t, "POST", "/ingest/replay", ADMIN, {
      stream,
      seq: 4,
    });
    expect(again).toMatchObject({
      applied: false,
      why: SAYS_NO_BAD_NAMES,
    });
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("DROP TRIGGER refuse_bad");
      },
    );
    expect(
      await ok(t, "POST", "/ingest/replay", ADMIN, { stream, seq: 4 }),
    ).toEqual({
      applied: true,
      stream,
      seq: 4,
    });
    expect(await ok(t, "GET", "/ingest/refused", ADMIN)).toMatchObject({
      refused: [{ seq: 2 }],
      next: null,
    });
    expect(
      await ok(t, "GET", "/directory/repos?after=0&limit=100", auth("list")),
    ).toMatchObject({ repos: [{ name: "bad" }] });
    const none = await call(t, "POST", "/ingest/replay", ADMIN, {
      stream,
      seq: 4,
    });
    expect(none.status).toBe(404);
    await none.text();
    // Only a site administrator, through api, reads or replays them.
    const other = await call(t, "GET", "/ingest/refused", as("person"));
    expect(other.status).toBeGreaterThanOrEqual(400);
    await other.text();
  });

  it("replays what it refused once its code changes: only what can't widen reach, and never over a newer one", async () => {
    const t = tenantName("person");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    const agent = { kind: "account" as const, id: A.agent };
    const checks = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/checks",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      checks: {
        state: "failing",
        since: seq,
        commit: "a".repeat(40),
        check: { name, url: null, run: seq },
        newer: null,
        on: null,
      },
    });
    const inTenant = <T>(
      fn: (d: TenantDomain, sql: SqlStorage) => T,
    ): Promise<T> =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (d: TenantDomain, state: DurableObjectState) =>
          fn(d, state.storage.sql),
      );
    await inTenant((_d, sql) =>
      sql.exec(
        "CREATE TRIGGER refuse_bad BEFORE UPDATE OF checks ON repos WHEN NEW.checks LIKE '%bad%' " +
          "BEGIN SELECT RAISE(ABORT, 'no bad checks'); END",
      ),
    );
    // 2 is refused and then outdated by 3; 4 is refused and stays the newest.
    expect(
      await deliver(t, stream, [
        checks(2, "bad-2"),
        checks(3, "ok-3"),
        checks(4, "bad-4"),
      ]),
    ).toEqual({ acked: 4, refused: [2, 4] });
    // Kept just now: older ones the alarm forgets (pruneRejected).
    const keptAt = Date.now();
    await inTenant((_d, sql) => {
      sql.exec("DROP TRIGGER refuse_bad");
      // Kept as an older code would have kept them: a feed entry, which may apply unattended, and
      // a visibility and a grant, which wait for an administrator whatever the code.
      IngestSql.insertRejected(sql, stream, 51, keptAt, {
        type: "feed/event",
        seq: 51,
        at: 0,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "push",
        payload: {},
        involved: [],
        subject: null,
        title: null,
      });
      IngestSql.insertRejected(sql, stream, 52, keptAt, {
        type: "repo/visibility",
        seq: 52,
        at: 0,
        repoId: REPOS.personRepo,
        visibility: "public",
      });
      IngestSql.insertRejected(
        sql,
        agent,
        53,
        keptAt,
        grantEvent(53, A.agent, 9, null),
      );
    });
    const queued = (sql: SqlStorage): number =>
      sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM actor_queue WHERE type = 'ingest/replay'",
        )
        .one().n;
    // New code queues a replay, once; the same code again queues nothing.
    const first = await inTenant((d, sql) => {
      const context = d.initContext();
      if (context === undefined) throw new Error("not constructed");
      sql.exec("DELETE FROM actor_queue WHERE type = 'ingest/replay'");
      RefusedReplayOps.woke(context, "v2");
      const once = queued(sql);
      RefusedReplayOps.woke(context, "v2");
      return [once, queued(sql)];
    });
    expect(first).toEqual([1, 1]);
    const before = await inTenant((_d, sql) => ({
      grant: ReachSql.selectGrant(sql, A.agent)?.version,
      visibility: sql
        .exec<{ v: string }>(
          "SELECT visibility AS v FROM repos WHERE repo_id = ?",
          REPOS.personRepo,
        )
        .one().v,
    }));
    await inTenant(async (d, sql) => {
      sql.exec("UPDATE actor_queue SET scheduled = 0");
      await d.alarm();
    });
    // 4 applied and is forgotten, as is the feed entry. 3 has applied since 2, so 2 stays kept for
    // whoever looks into it; the visibility and the grant stay kept and changed nothing.
    const after = await inTenant((_d, sql) => ({
      checks: sql
        .exec<{ c: string }>(
          "SELECT checks AS c FROM repos WHERE repo_id = ?",
          REPOS.personRepo,
        )
        .one().c,
      grant: ReachSql.selectGrant(sql, A.agent)?.version,
      visibility: sql
        .exec<{ v: string }>(
          "SELECT visibility AS v FROM repos WHERE repo_id = ?",
          REPOS.personRepo,
        )
        .one().v,
    }));
    expect(after.checks).toContain("bad-4");
    expect({ grant: after.grant, visibility: after.visibility }).toEqual(
      before,
    );
    const kept = (await ok(t, "GET", "/ingest/refused", ADMIN)) as {
      refused: readonly { stream: Ingest.StreamRef; seq: number }[];
    };
    expect(
      kept.refused.map((r) => r.stream.kind + " " + String(r.seq)).sort(),
    ).toEqual(["account 53", "repo 2", "repo 52"]);
  });

  it("refuses a batch whose seqs don't increase", async () => {
    const res = await call(
      tenantName("person"),
      "POST",
      "/replication/deliver",
      repoSvc("replication"),
      {
        stream: { kind: "repo", id: REPOS.personRepo },
        events: [
          {
            type: "repo/renamed",
            seq: 4,
            at: 0,
            repoId: REPOS.personRepo,
            name: "a",
          },
          {
            type: "repo/renamed",
            seq: 2,
            at: 0,
            repoId: REPOS.personRepo,
            name: "b",
          },
        ],
      },
    );
    expect(res.status).toBe(400);
  });

  it("restarts a repository's stream at a newer epoch, and refuses an older one with 410", async () => {
    const t = tenantName("person");
    const renamed = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/renamed",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      name,
    });
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    await deliver(t, stream, [renamed(1, "a"), renamed(2, "b")]);
    expect(
      await deliver(t, { ...stream, epoch: 1 }, [renamed(1, "after")]),
    ).toEqual({ acked: 1, refused: [] });
    const old = await call(
      t,
      "POST",
      "/replication/deliver",
      repoSvc("replication"),
      { stream, events: [renamed(3, "late")] },
    );
    expect(old.status).toBe(410);
    const list = await ok(
      t,
      "GET",
      "/directory/repos?after=0&limit=100",
      auth("list"),
    );
    expect(list).toMatchObject({ repos: [{ name: "after" }] });
  });

  it("bumps the epoch when a repository's visibility changes", async () => {
    const t = tenantName("person");
    const before = await ok(
      t,
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.personRepo) +
        "&accountId=" +
        String(A.stranger) +
        "&chain=",
      repoSvc("authorize"),
    );
    await deliver(t, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "repo/visibility",
        seq: 2,
        at: 0,
        repoId: REPOS.personRepo,
        visibility: "private",
      },
    ]);
    const after = await ok(
      t,
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.personRepo) +
        "&accountId=" +
        String(A.stranger) +
        "&chain=",
      repoSvc("authorize"),
    );
    // Public or not, a stranger has no role here: the repository's own row says who may read it.
    expect(before).toMatchObject({ role: null });
    expect(after).toMatchObject({ role: null });
    expect(Reflect.get(Object(after), "epoch")).toBeGreaterThan(
      Number(Reflect.get(Object(before), "epoch")),
    );
  });
});

// ---- membership ----

describe("an object nobody constructed", () => {
  beforeEach(buildWorld);

  it("answers not found, and keeps no tables there", async () => {
    const object = "t987654";
    for (const [method, path] of [
      ["POST", "/reach/invitations/2/accept"],
      ["DELETE", "/reach/invitations/2"],
    ] as const) {
      const res = await call(object, method, path, as("member"));
      expect(res.status, `${method} ${path}`).toBe(404);
      await res.text();
    }
    await runInDurableObject(
      env.TenantDomain.getByName(object),
      (_: TenantDomain, state: DurableObjectState) => {
        const tables = state.storage.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
          )
          .toArray();
        expect(tables).toEqual([]);
      },
    );
  });
});

describe("issue types", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");

  it("starts an org with GitHub's three, and only its owners make, replace and delete them", async () => {
    const seeded = (await ok(t(), "GET", "/issue-types", as("member"))) as {
      readonly name: string;
    }[];
    expect(seeded.map((x) => x.name)).toEqual(["Task", "Bug", "Feature"]);
    const byMember = await call(t(), "POST", "/issue-types", as("member"), {
      name: "Epic",
      is_enabled: true,
    });
    expect(byMember.status).toBe(403);
    await byMember.text();
    const made = (await ok(t(), "POST", "/issue-types", as("person"), {
      name: "Epic",
      is_enabled: true,
      color: "purple",
    })) as { readonly typeId: number; readonly color: string };
    expect(made.color).toBe("purple");
    const taken = await call(t(), "POST", "/issue-types", as("person"), {
      name: "epic",
      is_enabled: true,
    });
    expect(taken.status).toBe(422);
    await taken.text();
    const badColor = await call(t(), "POST", "/issue-types", as("person"), {
      name: "Spike",
      is_enabled: true,
      color: "teal",
    });
    expect(badColor.status).toBeGreaterThanOrEqual(400);
    await badColor.text();
    expect(
      await ok(
        t(),
        "PUT",
        "/issue-types/" + String(made.typeId),
        as("person"),
        { name: "Initiative", is_enabled: false },
      ),
    ).toMatchObject({ name: "Initiative", isEnabled: false, color: null });
    await ok(
      t(),
      "DELETE",
      "/issue-types/" + String(made.typeId),
      as("person"),
    );
    const after = (await ok(t(), "GET", "/issue-types", as("member"))) as {
      readonly name: string;
    }[];
    expect(after.map((x) => x.name)).toEqual(["Task", "Bug", "Feature"]);
    // A person's Tenant has none, and keeps none.
    expect(
      await ok(tenantName("person"), "GET", "/issue-types", as("person")),
    ).toEqual([]);
  });
});

describe("membership", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");

  it("judges an agent an org's owner by its people and its grant as well as its row", async () => {
    const at = (id: number) => "/reach/members/" + String(id);
    // The org's agent holds an owner's row, as none of the routes writes now but older rows may.
    await ok(t(), "PUT", at(A.orgAgent), as("person"), { role: "member" });
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: TenantDomain, state: DurableObjectState) => {
        AuditActs.following({ storage: state.storage }, 0, "restored", () =>
          state.storage.sql.exec(
            "UPDATE members SET role = 'owner' WHERE account_id = ?",
            A.orgAgent,
          ),
        );
      },
    );
    let version = 3;
    const give = async (scopes: Reach.AgentGrant["scopes"]) => {
      await deliver(t(), { kind: "account", id: A.orgAgent }, [
        grantEvent(version, A.orgAgent, version, {
          scopes,
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          makesRepos: false,
        }),
      ]);
      version += 1;
    };
    const changeRole = async (chain: readonly number[]): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("orgAgent", version - 1), chain },
      });
      const res = await env.TenantDomain.getByName(t()).fetch(
        "https://tenant.local" + at(A.member),
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ role: "member" }),
        },
      );
      await res.text();
      return res.status;
    };
    await give({ metadata: "read", administration: "write" });
    // Made by one who is only a member: no owner, whatever its row says.
    expect(await changeRole([A.member])).toBe(403);
    // Made by an owner, with administration: write on every repository, as the leads are: an owner.
    expect(await changeRole([A.person])).toBe(200);
    // The same agent, its grant without administration: no owner.
    await give({ metadata: "read", contents: "write" });
    expect(await changeRole([A.person])).toBe(403);
    // Administration read only: no owner's write either.
    await give({ metadata: "read", administration: "read" });
    expect(await changeRole([A.person])).toBe(403);
    // Without its row it's no owner, though its grant and people would allow it.
    await give({ metadata: "read", administration: "write" });
    await ok(t(), "DELETE", at(A.orgAgent), as("person"));
    expect(await changeRole([A.person])).toBe(403);
  });

  it("grants, reads and withdraws a team's access by its slug, as GitHub's paths name it", async () => {
    await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    await ok(t(), "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "member",
    });
    const at = "/reach/team-slugs/docs/grants/" + String(REPOS.orgRepo);
    const none = await call(t(), "GET", at, as("person"));
    expect(none.status).toBe(404);
    await none.text();
    // Only an owner grants; a member is refused.
    const byMember = await call(t(), "PUT", at, as("member"), {
      role: "write",
    });
    expect(byMember.status).toBe(403);
    await byMember.text();
    await ok(t(), "PUT", at, as("person"), { role: "maintain" });
    // Anyone inside the org reads it; a stranger doesn't.
    expect(await ok(t(), "GET", at, as("member"))).toMatchObject({
      team: { slug: "docs", name: "Docs" },
      role: "maintain",
    });
    const stranger = await call(t(), "GET", at, as("stranger"));
    expect(stranger.status).toBeGreaterThanOrEqual(403);
    await stranger.text();
    const noTeam = await call(
      t(),
      "PUT",
      "/reach/team-slugs/nope/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    expect(noTeam.status).toBe(404);
    await noTeam.text();
    await ok(t(), "DELETE", at, as("person"));
    const gone = await call(t(), "GET", at, as("person"));
    expect(gone.status).toBe(404);
    await gone.text();
  });

  it("ends what someone reads of the agents they made there when they leave, though they stay in the chain", async () => {
    await deliver(t(), { kind: "account", id: A.orgAgent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.orgAgent,
        chain: [A.member],
      },
    ]);
    const reads = async (who: Account): Promise<number[]> =>
      Promise.all(
        ["/views/activity", "/views/repos"].map(async (path) => {
          const answer = await call(
            t(),
            "GET",
            path + "?accountId=" + String(A.orgAgent),
            as(who),
          );
          await answer.text();
          return answer.status;
        }),
      );
    expect(await reads("member")).toEqual([200, 200]);
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("person"));
    expect(await reads("member")).toEqual([404, 404]);
    // The organization's owner and the agent itself still do.
    expect(await reads("person")).toEqual([200, 200]);
    expect(await reads("orgAgent")).toEqual([200, 200]);
  });

  it("lists a team's repositories by id with its role, to the org's members only", async () => {
    await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    await ok(t(), "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "member",
    });
    const repos = "/reach/team-slugs/docs/repos";
    expect(await ok(t(), "GET", repos, as("member"))).toEqual({
      repos: [],
      next: null,
    });
    await ok(
      t(),
      "PUT",
      "/reach/team-slugs/docs/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "maintain" },
    );
    expect(
      await ok(t(), "GET", repos + "?limit=1", as("member")),
    ).toMatchObject({
      repos: [{ repoId: REPOS.orgRepo, role: "maintain" }],
      next: REPOS.orgRepo,
    });
    expect(
      await ok(
        t(),
        "GET",
        repos + "?after=" + String(REPOS.orgRepo),
        as("member"),
      ),
    ).toEqual({ repos: [], next: null });
    for (const [who, path] of [
      ["stranger", repos],
      ["member", "/reach/team-slugs/nope/repos"],
    ] as const) {
      const r = await call(t(), "GET", path, as(who));
      expect(r.status).toBe(404);
      await r.text();
    }
  });

  it("numbers its teams in its own range, so no other org's team has one's id", async () => {
    const made = async (slug: string): Promise<unknown> =>
      Reflect.get(
        Object(
          await ok(t(), "POST", "/reach/teams", as("person"), {
            slug,
            name: slug,
          }),
        ),
        "teamId",
      );
    const first = A.org * 1_000_000 + 1;
    expect([await made("one"), await made("two")]).toEqual([first, first + 1]);
  });

  it("keeps a team's members to the org's members, and drops them with the membership", async () => {
    const team = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = Number(Reflect.get(Object(team), "teamId"));
    const strangerIn = await call(
      t(),
      "PUT",
      "/reach/teams/" + String(teamId) + "/members/" + String(A.stranger),
      as("person"),
    );
    expect(strangerIn.status).toBe(422);
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + String(teamId) + "/members/" + String(A.member),
      as("person"),
    );
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + String(teamId) + "/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    const role = () =>
      ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.member) +
          "&chain=",
        repoSvc("authorize"),
      );
    expect(await role()).toMatchObject({ role: "write", teams: [teamId] });
    // A team is the owners' to arrange: a member doesn't leave one alone, but may leave the org.
    const leaveTeam = await call(
      t(),
      "DELETE",
      "/reach/teams/" + String(teamId) + "/members/" + String(A.member),
      as("member"),
    );
    expect(leaveTeam.status).toBe(403);
    await leaveTeam.text();
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await role()).toMatchObject({ role: null, teams: [] });
    expect(
      await ok(
        t(),
        "GET",
        "/reach/teams/" + String(teamId) + "/members",
        as("person"),
      ),
    ).toEqual({ accountIds: [], members: [], next: null });
  });

  it("tells auth a member left, so the tokens the member made for the org's agents end", async () => {
    const leftQueued = () =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ payload: string }>(
              "SELECT payload FROM actor_queue WHERE type = 'reach/member-left'",
            )
            .toArray()
            .map((row): unknown => JSON.parse(row.payload)),
      );
    expect(await leftQueued()).toEqual([]);
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await leftQueued()).toMatchObject([{ memberId: A.member }]);
    for (let i = 0; i < 4; i++)
      await runDurableObjectAlarm(env.TenantDomain.getByName(t()));
    expect(await leftQueued()).toEqual([]);
  });

  it("refuses removing or demoting the last owner, and allows it once another owner exists", async () => {
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    const demote = await call(
      t(),
      "PUT",
      "/reach/members/" + String(A.person),
      as("person"),
      { role: "member" },
    );
    expect(demote.status).toBe(409);
    await ok(t(), "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "owner",
    });
    await ok(t(), "DELETE", "/reach/members/" + String(A.person), as("person"));
    expect(
      await ok(t(), "POST", "/reach/members/which", auth("members"), {
        ids: [A.person, A.member],
      }),
    ).toEqual({
      members: [A.member],
      owners: [A.member],
      caller: null,
    });
  });

  it("lets only an owner change the base role, and a member's reach follows it", async () => {
    const asMember = await call(t(), "PUT", "/reach/base", as("member"), {
      base: "admin",
    });
    expect(asMember.status).toBe(403);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    expect(
      await ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.member) +
          "&chain=",
        repoSvc("authorize"),
      ),
    ).toMatchObject({ role: null });
  });

  it("lets only the org's owners create (or fork) repositories in it, as main does", async () => {
    const reserve = (creator: number): Promise<Response> =>
      call(t(), "POST", "/usage/reserve", repoSvc("admit"), {
        repoId: 999_901,
        bytes: 0,
        use: "push",
        repo: true,
        creator,
      });
    // A member, and the org's own agent: main's members_can_create_repositories is false.
    for (const who of [A.member, A.orgAgent]) {
      const refused = await reserve(who);
      expect(refused.status).toBe(403);
      await refused.text();
    }
    const owner = await reserve(A.person);
    expect(owner.status).toBe(200);
    await owner.text();
  });

  it("takes an agent the org or its owner owns as a member at once, never as an owner; it goes with its person", async () => {
    const member = (id: number) => "/reach/members/" + String(id);
    const roleOf = async (id: number, home: number, chain: number[]) =>
      ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(id) +
          "&chain=" +
          chain.join(",") +
          "&homeId=" +
          String(home),
        repoSvc("authorize"),
      );
    await ownedBy(A.agent, A.person);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: "read" });
    // The org's own agent holds its grant (unrestricted: all its owner, who started it, may), a
    // member or not; another's agent holds what membership gives it.
    for (const [id, home, granted] of [
      [A.orgAgent, A.org, "admin"],
      [A.agent, A.person, null],
    ] as const) {
      expect(await roleOf(id, home, [A.person])).toMatchObject({
        role: granted,
      });
      const owner = await call(t(), "PUT", member(id), as("person"), {
        role: "owner",
      });
      expect(owner.status).toBe(422);
      await owner.text();
      expect(
        await ok(t(), "PUT", member(id), as("person"), { role: "member" }),
      ).toMatchObject({ role: "member", state: "active" });
      // The base role, as any member's, and no more than its chain holds.
      expect(await roleOf(id, home, [A.person])).toMatchObject({
        role: granted ?? "read",
      });
      expect(await roleOf(id, home, [A.stranger])).toMatchObject({
        role: null,
      });
    }
    // A team takes it, and gives it the team's role.
    const team: unknown = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "builders",
      name: "Builders",
    });
    const at = "/reach/teams/" + String(field(team, "teamId"));
    await ok(t(), "PUT", at + "/members/" + String(A.agent), as("person"));
    await ok(
      t(),
      "PUT",
      at + "/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    expect(await roleOf(A.agent, A.person, [A.person])).toMatchObject({
      role: "write",
    });
    // Renamed, it keeps its members and its grants.
    expect(
      await ok(t(), "PUT", at, as("person"), {
        slug: "makers",
        name: "Makers",
      }),
    ).toMatchObject({ slug: "makers", members: 1 });
    expect(await roleOf(A.agent, A.person, [A.person])).toMatchObject({
      role: "write",
    });
    // A member isn't an owner: their own agent isn't theirs to add.
    const asMember = await call(t(), "PUT", member(A.agent), as("member"), {
      role: "member",
    });
    expect(asMember.status).toBe(403);
    await asMember.text();
    // An owner leaving takes their own agent along, and leaves the org's.
    await ok(t(), "PUT", member(A.member), as("person"), { role: "owner" });
    await ok(t(), "DELETE", member(A.person), as("member"));
    const which = await ok(
      t(),
      "POST",
      "/reach/members/which",
      repoSvc("members"),
      { ids: [A.person, A.agent, A.orgAgent] },
    );
    expect(which).toMatchObject({ members: [A.orgAgent] });
    // Restored from a backup, the agent comes back after its person, not before.
    const admin: Caller = {
      kind: "service",
      iss: "api",
      purpose: "admin",
      for: "person",
    };
    const early = await call(t(), "PUT", member(A.agent) + "/restore", admin, {
      role: "member",
    });
    expect(early.status).toBe(422);
    await early.text();
    await ok(t(), "PUT", member(A.person) + "/restore", admin, {
      role: "owner",
    });
    await ok(t(), "PUT", member(A.agent) + "/restore", admin, {
      role: "member",
    });
    // As the world was.
    await env.directory.prepare("DELETE FROM id_blocks").run();
    await ok(t(), "DELETE", member(A.agent), as("person"));
    await ok(t(), "DELETE", member(A.orgAgent), as("person"));
    await ok(t(), "DELETE", at, as("person"));
    await ok(t(), "PUT", member(A.member), as("person"), { role: "member" });
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
  });

  it("refuses another person's agent as a member", async () => {
    const theirs = 2 ** 41 + 1;
    await ownedBy(theirs, A.stranger);
    const res = await call(
      t(),
      "PUT",
      "/reach/members/" + String(theirs),
      as("person"),
      { role: "member" },
    );
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("not another person's");
  });

  it("refuses to invite an agent to the org, since only a person's seal could accept", async () => {
    const res = await call(t(), "POST", "/reach/invitations", as("person"), {
      kind: "org",
      repoId: null,
      inviteeId: A.agent,
      role: "member",
    });
    expect(res.status).toBe(422);
    await res.text();
  });

  it("lets the person who owns an invited agent accept for it, as the directory names its owner", async () => {
    // The agent as the directory has it: person's.
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await env.directory
      .prepare(
        "INSERT OR IGNORE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
      )
      .bind(A.agent, A.person)
      .run();
    const made: unknown = await ok(
      t(),
      "POST",
      "/reach/invitations",
      as("person"),
      {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId: A.agent,
        role: "write",
      },
    );
    const id = Number(Reflect.get(Object(made), "inviteId"));
    const path = "/reach/invitations/" + String(id);
    const stranger = await call(t(), "POST", path + "/accept", as("stranger"));
    expect(stranger.status).toBe(403);
    await stranger.text();
    // Declining is for the invitee, its owner or an admin: to a stranger the private repository's
    // invitation isn't there.
    const declined = await call(t(), "DELETE", path, as("stranger"));
    expect(declined.status).toBe(404);
    await declined.text();
    const accepted = await call(t(), "POST", path + "/accept", as("person"));
    expect(accepted.status).toBe(204);
    // The grant is the agent's, not the person's who answered.
    expect(
      await ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.agent) +
          "&chain=",
        repoSvc("authorize"),
      ),
    ).toMatchObject({ role: "write" });
  });

  it("checks the route's callers before anything else", async () => {
    const anon = await call(t(), "GET", "/reach/members", {
      kind: "anonymous",
    });
    expect(anon.status).toBe(401);
    const wrongPurpose = await call(
      t(),
      "GET",
      "/reach/role?repoId=1&accountId=1&chain=",
      repoSvc("list"),
    );
    expect(wrongPurpose.status).toBe(401);
    const wrongMethod = await call(
      t(),
      "PATCH",
      "/reach/members",
      as("person"),
    );
    expect(wrongMethod.status).toBe(405);
    const unknown = await call(t(), "GET", "/nowhere", as("person"));
    expect(unknown.status).toBe(404);
  });
});

// ---- agents' grants ----

describe("usage notices", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("person");
  const noticesQueued = () =>
    runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'usage/notice'",
          )
          .toArray()
          .map((row): unknown => JSON.parse(row.payload)),
    );
  const charge = (key: string, seconds: number) =>
    ok(t(), "POST", "/usage/ci/charge", repoSvc("usage"), {
      chargeKey: key,
      period: new Date().toISOString().slice(0, 7),
      seconds,
    });

  it("tells auth once when CI minutes cross 80% of the plan, so the payer's people hear it", async () => {
    // The plan's 120,000 seconds: 50% is no notice, 85% is the 80% one, once.
    await charge("run:1", 60_000);
    expect(await noticesQueued()).toEqual([]);
    await charge("run:2", 42_000);
    expect(await noticesQueued()).toMatchObject([{ level: 80 }]);
    await charge("run:3", 1_000);
    expect(await noticesQueued()).toHaveLength(1);
    // The drain sends it on githost-usage-notice.
    for (let i = 0; i < 4; i++)
      await runDurableObjectAlarm(env.TenantDomain.getByName(t()));
    expect(await noticesQueued()).toEqual([]);
  });

  it("lets a push that only deletes through past the storage limit, and no other", async () => {
    await ok(t(), "POST", "/usage/settle", repoSvc("usage"), {
      repoId: REPOS.personRepo,
      id: "push:full",
      bytes: 1_200_000_000,
    });
    const reserve = (more: Record<string, unknown>): Promise<Response> =>
      call(t(), "POST", "/usage/reserve", repoSvc("admit"), {
        repoId: REPOS.personRepo,
        bytes: 0,
        use: "push",
        ...more,
      });
    const refused = await reserve({});
    expect(refused.status).toBe(403);
    await refused.text();
    const deletes = await reserve({ deletes: true });
    expect(deletes.status).toBe(200);
    await deletes.text();
    const wrong = await reserve({ deletes: "yes" });
    expect(wrong.status).toBe(400);
    await wrong.text();
  });

  it("tells auth when stored bytes cross 80% of the plan", async () => {
    await ok(t(), "POST", "/usage/settle", repoSvc("usage"), {
      repoId: REPOS.personRepo,
      id: "push:1",
      bytes: 850_000_000,
    });
    expect(await noticesQueued()).toMatchObject([
      {
        metric: "storage",
        level: 80,
        included: 1_000_000_000,
        plan: "Free",
      },
    ]);
  });
});

describe("the instance's repository cap", () => {
  beforeEach(buildWorld);

  it("refuses a repository past it whatever the plan, none here, and lets one through once it's raised", async () => {
    const t = tenantName("org");
    const caps = (seq: number, repositories: number): Ingest.StreamEvent => ({
      type: "account/caps",
      seq,
      at: 0,
      accountId: A.org,
      repositories,
    });
    await deliver(t, { kind: "account", id: A.org }, [caps(2, 2)]);
    for (const id of ["make:1", "make:2"])
      await ok(t, "POST", "/usage/settle", repoSvc("usage"), {
        repoId: REPOS.orgRepo,
        id,
        bytes: 0,
        repos: 1,
      });
    const reserve = (): Promise<Response> =>
      call(t, "POST", "/usage/reserve", repoSvc("admit"), {
        repoId: REPOS.orgRepo,
        bytes: 0,
        use: "push",
        repo: true,
      });
    const refused = await reserve();
    expect(refused.status).toBe(422);
    const body: unknown = await refused.json();
    expect(body).toMatchObject({
      type: "too_many_repositories",
      code: "instance_limit",
    });
    expect(JSON.stringify(body)).toContain(
      "ask a site administrator to raise the limit",
    );
    // A push to a repository it has takes no slot, so the cap doesn't refuse it.
    const push = await call(t, "POST", "/usage/reserve", repoSvc("admit"), {
      repoId: REPOS.orgRepo,
      bytes: 10,
      use: "push",
    });
    expect(push.status).toBe(200);
    await push.text();
    await deliver(t, { kind: "account", id: A.org }, [caps(3, 3)]);
    const raised = await reserve();
    expect(raised.status).toBe(200);
    await raised.text();
  });
});

describe("agents' grants", () => {
  beforeEach(buildWorld);

  const grants = async (object: string, id: number): Promise<unknown> =>
    ok(object, "GET", "/reach/grants/" + String(id), repoSvc("authorize"));

  it("denies an agent whose narrower grant throws as it applies, never leaving it the old one, and applies it replayed", async () => {
    const t = tenantName("person");
    const stream = { kind: "account" as const, id: A.agent };
    const narrower: Reach.AgentGrant = {
      ...AGENT_GRANT,
      repos: [REPOS.personRepo],
    };
    const sql = (q: string) =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (_d: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec(q);
        },
      );
    await sql(
      "CREATE TRIGGER refuse_v9 BEFORE UPDATE ON agent_grants WHEN NEW.version = 9 " +
        "BEGIN SELECT RAISE(ABORT, 'no version 9'); END",
    );
    expect(
      await deliver(t, stream, [grantEvent(3, A.agent, 9, narrower)]),
    ).toEqual({
      acked: 3,
      refused: [3],
    });
    // Refused everything here (no-grant), as an unreadable grant is, never left the wider one.
    const role = await call(
      t,
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.personRepo) +
        "&accountId=" +
        String(A.agent) +
        "&chain=&homeId=" +
        String(A.person),
      repoSvc("authorize"),
    );
    expect(role.status).toBe(403);
    expect(await role.json()).toMatchObject({ type: "no-grant" });
    // Replayed once the cause is gone, it applies, and the agent works within it.
    await sql("DROP TRIGGER refuse_v9");
    expect(
      await ok(t, "POST", "/ingest/replay", ADMIN, { stream, seq: 3 }),
    ).toEqual({
      applied: true,
      stream,
      seq: 3,
    });
    expect(await grants(t, A.agent)).toMatchObject({
      version: 9,
      grant: narrower,
    });
  });

  it("stalls the stream on an agent's chain that throws, rather than ack past it", async () => {
    const t = tenantName("person");
    const stream = { kind: "account" as const, id: A.agent };
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "CREATE TRIGGER refuse_chain BEFORE UPDATE OF chain ON accounts " +
            "BEGIN SELECT RAISE(ABORT, 'no chains'); END",
        );
      },
    );
    const chain: Ingest.StreamEvent = {
      type: "account/chain",
      seq: 3,
      at: 0,
      accountId: A.agent,
      chain: [A.person],
    };
    const res = await call(
      t,
      "POST",
      "/replication/deliver",
      auth("replication"),
      {
        stream,
        events: [chain],
      },
    );
    expect(res.status).toBeGreaterThanOrEqual(500);
    await res.text();
    // Nothing was acked: the sender sends it again, and it applies once it can.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("DROP TRIGGER refuse_chain");
      },
    );
    expect(await deliver(t, stream, [chain])).toEqual({
      acked: 3,
      refused: [],
    });
  });

  it("keeps the newest grant an agent's home was told, never an older one", async () => {
    const t = tenantName("person");
    const narrower: Reach.AgentGrant = {
      ...AGENT_GRANT,
      repos: [REPOS.personRepo],
    };
    await deliver(t, { kind: "account", id: A.agent }, [
      grantEvent(3, A.agent, 7, narrower),
      grantEvent(4, A.agent, 5, null),
    ]);
    expect(await grants(t, A.agent)).toEqual({
      accountId: A.agent,
      version: 7,
      grant: narrower,
      stopped: null,
      stoppedBy: null,
      resumedAt: null,
      retiredAt: null,
    });
  });

  const ANY_NUMBER: unknown = expect.any(Number);

  it("keeps an agent's stop with its grant until it's started again; one it can't read refuses the agent", async () => {
    const t = tenantName("person");
    const stopped = { at: 5, by: "mona" };
    const stream = { kind: "account" as const, id: A.agent };
    await deliver(t, stream, [grantEvent(3, A.agent, 7, null, stopped)]);
    const held = { accountId: A.agent, grant: null };
    expect(await grants(t, A.agent)).toEqual({
      ...held,
      version: 7,
      stopped,
      stoppedBy: "mona",
      resumedAt: null,
      retiredAt: null,
    });
    const before = Date.now();
    await deliver(t, stream, [grantEvent(4, A.agent, 8, null)]);
    const again: unknown = await grants(t, A.agent);
    expect(again).toEqual({
      ...held,
      version: 8,
      stopped: null,
      // Whose stop it was is kept: what it had arranged before then ended with it.
      stoppedBy: "mona",
      resumedAt: ANY_NUMBER,
      retiredAt: null,
    });
    // When it began again, which stays as it is while the grant changes otherwise.
    const resumedAt: unknown =
      typeof again === "object" && again !== null
        ? Reflect.get(again, "resumedAt")
        : undefined;
    expect(resumedAt).toBeGreaterThanOrEqual(before);
    const raw = (event: object): Promise<unknown> =>
      ok(t, "POST", "/replication/deliver", auth("replication"), {
        stream,
        events: [event],
      });
    // Recorded before agents could be stopped, and delivered since: it wasn't.
    expect(
      await raw({ ...grantEvent(5, A.agent, 9, null), stopped: undefined }),
    ).toEqual({ acked: 5, refused: [] });
    expect(await grants(t, A.agent)).toEqual({
      ...held,
      version: 9,
      stopped: null,
      stoppedBy: "mona",
      resumedAt,
      retiredAt: null,
    });
    expect(
      await raw({
        ...grantEvent(6, A.agent, 10, null),
        stopped: { at: "now" },
      }),
    ).toEqual({ acked: 6, refused: [6] });
    expect(
      (
        await call(
          t,
          "GET",
          "/reach/grants/" + String(A.agent),
          repoSvc("authorize"),
        )
      ).status,
    ).toBe(404);
  });

  it("keeps when an agent was retired, unless it was cut off already", async () => {
    const t = tenantName("person");
    const stream = { kind: "account" as const, id: A.agent };
    const retired = (seq: number) => ({
      type: "account/retired" as const,
      seq,
      at: 0,
      accountId: A.agent,
    });
    const none = { ...AGENT_GRANT, repos: [] };
    const before = Date.now();
    // Its session runs on to save its work: stopped, then with a grant that allows nothing.
    await deliver(t, stream, [
      grantEvent(3, A.agent, 7, null),
      retired(4),
      grantEvent(5, A.agent, 8, null, { at: 5, by: "mona" }),
      grantEvent(6, A.agent, 9, none),
    ]);
    const held: unknown = await grants(t, A.agent);
    expect(held).toMatchObject({ version: 9, retiredAt: ANY_NUMBER });
    expect(
      typeof held === "object" && held !== null
        ? Reflect.get(held, "retiredAt")
        : undefined,
    ).toBeGreaterThanOrEqual(before);
    // Revoked after: what it was left to finish is cut off.
    await deliver(t, stream, [
      { type: "account/revoked", seq: 7, at: 0, accountId: A.agent },
      grantEvent(8, A.agent, 10, none),
    ]);
    expect(await grants(t, A.agent)).toMatchObject({
      version: 10,
      retiredAt: null,
    });
  });

  it("keeps a stopped agent's runs cut off when it's retired", async () => {
    const t = tenantName("person");
    await deliver(t, { kind: "account", id: A.agent }, [
      grantEvent(3, A.agent, 7, null, { at: 5, by: "mona" }),
      { type: "account/retired", seq: 4, at: 0, accountId: A.agent },
      grantEvent(5, A.agent, 8, { ...AGENT_GRANT, repos: [] }),
    ]);
    expect(await grants(t, A.agent)).toMatchObject({
      version: 8,
      retiredAt: null,
    });
  });

  it("changes access from what its page showed: what was left alone stays, what someone else changed is refused", async () => {
    await buildWorld();
    const t = tenantName("person");
    const at =
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent);
    const open = { role: "write", refs: null, paths: null };
    const put = (body: unknown) => call(t, "PUT", at, as("person"), body);
    await ok(t, "PUT", at, as("person"), open);
    // Someone limits it after the page opened.
    const tight = { role: "write", refs: ["refs/heads/agent/*"], paths: null };
    await ok(t, "PUT", at, as("person"), tight);
    // The old page changes only the role: the new limit stays.
    const role = await put({ ...open, role: "maintain", was: open });
    expect(await role.json()).toEqual({ ...tight, role: "maintain" });
    // The old page changes the same limit: refused, and nothing is written.
    const clash = await put({ ...open, refs: ["refs/heads/x"], was: open });
    expect(clash.status).toBe(409);
    expect(await clash.text()).toContain("access-changed");
    const now = { ...tight, role: "maintain" };
    const again = await put({ ...now, was: now });
    expect(await again.json()).toEqual(now);
    // Adding someone who is here already doesn't lift their limits.
    expect((await put({ ...open, was: null })).status).toBe(409);
    // Access taken away since isn't given back.
    await ok(t, "DELETE", at, as("person"));
    expect((await put({ ...now, was: now })).status).toBe(409);
    expect((await put({ ...now, was: null })).status).toBe(200);
  });

  it("holds an agent to its own grant on a repository it administers", async () => {
    const t = tenantName("person");
    const path = "/reach/repos/" + String(REPOS.personRepo) + "/grants";
    await ok(
      t,
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "admin" },
    );
    // The grant as the home holds it, at the version the agent's seal says.
    const asked = async (grant: Partial<Reach.AgentGrant>): Promise<number> => {
      await runInDurableObject(
        env.TenantDomain.getByName(t),
        (_i: TenantDomain, state: DurableObjectState) => {
          state.storage.sql
            .exec(
              "UPDATE agent_grants SET limits = ? WHERE account_id = ? RETURNING account_id",
              JSON.stringify({ ...AGENT_GRANT, ...grant }),
              A.agent,
            )
            .toArray();
        },
      );
      return (await call(t, "GET", path, as("agent"))).status;
    };
    const administration = { administration: "write" } as const;
    expect({
      lacking: await asked({}),
      allowed: await asked({ scopes: administration }),
      elsewhere: await asked({ scopes: administration, repos: [1] }),
      expired: await asked({ scopes: administration, expiresAt: 1 }),
    }).toEqual({ lacking: 403, allowed: 200, elsewhere: 404, expired: 401 });
  });

  it("answers 404 for an account that isn't an agent homed there", async () => {
    const res = await call(
      tenantName("person"),
      "GET",
      "/reach/grants/" + String(A.person),
      repoSvc("authorize"),
    );
    expect(res.status).toBe(404);
  });

  it("refuses an agent whose home holds no grant, at home and elsewhere (fail closed)", async () => {
    const home = tenantName("person");
    const lost = 2 ** 40 + 9;
    await deliver(home, { kind: "account", id: lost }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: lost,
        login: "mona/lost",
        kind: "Bot",
        name: "lost",
        ownerId: A.person,
      },
    ]);
    const res = await call(
      home,
      "GET",
      "/reach/grants/" + String(lost),
      repoSvc("authorize"),
    );
    expect(res.status).toBe(404);
    await res.text();
    const roleRes = await call(
      tenantName("org"),
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.orgRepo) +
        "&accountId=" +
        String(lost) +
        "&chain=&homeId=" +
        String(A.person),
      repoSvc("authorize"),
    );
    expect(roleRes.status).toBe(403);
    expect(await roleRes.json()).toMatchObject({ type: "no-grant" });
  });

  it("refuses the agent, not the narrowing, when a grant is past a token's caps or off its shape", async () => {
    const t = tenantName("person");
    let seq = 3;
    for (const bad of [
      { ...AGENT_GRANT, repos: Array.from({ length: 101 }, (_, i) => i + 1) },
      { ...AGENT_GRANT, scopes: { root: "write" } },
      { ...AGENT_GRANT, refs: [""] },
      "everything",
    ]) {
      const answer = await ok(
        t,
        "POST",
        "/replication/deliver",
        auth("replication"),
        {
          stream: { kind: "account", id: A.agent },
          events: [{ ...grantEvent(seq, A.agent, seq + 10, null), grant: bad }],
        },
      );
      expect(answer).toEqual({ acked: seq, refused: [seq] });
      const res = await call(
        t,
        "GET",
        "/reach/grants/" + String(A.agent),
        repoSvc("authorize"),
      );
      expect(res.status, JSON.stringify(bad).slice(0, 60)).toBe(404);
      await res.text();
      seq++;
    }
    await deliver(t, { kind: "account", id: A.agent }, [
      grantEvent(seq, A.agent, seq + 10, AGENT_GRANT),
    ]);
    expect(await grants(t, A.agent)).toEqual({
      accountId: A.agent,
      version: seq + 10,
      grant: AGENT_GRANT,
      stopped: null,
      stoppedBy: null,
      // It could do nothing until this one arrived.
      resumedAt: ANY_NUMBER,
      retiredAt: null,
    });
  });

  it("refuses a revoked unrestricted agent's old seal and accepts its fresh one, at home and elsewhere", async () => {
    // auth bumps the version on revoke (account/grant on the agent's stream to its home); the
    // fresh seal it mints carries the new version.
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      { type: "account/revoked", seq: 3, at: 0, accountId: A.agent },
      grantEvent(4, A.agent, 4, AGENT_GRANT),
    ]);
    const getAs = async (
      object: string,
      version: number | null,
    ): Promise<Response> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: principal("agent", version),
      });
      return env.TenantDomain.getByName(object).fetch("https://tenant.local/", {
        headers: { Authorization: "Bearer " + seal },
      });
    };
    for (const object of [home, tenantName("org")]) {
      const old = await getAs(object, 3);
      expect(old.status, object + " old seal").toBe(401);
      expect(await old.json()).toMatchObject({ type: "grant-stale" });
      const none = await getAs(object, null);
      expect(none.status, object + " no version").toBe(401);
      const fresh = await getAs(object, 4);
      expect(fresh.status, object + " fresh seal").toBe(200);
    }
    // And Repo's can() reads the same version through /reach/role.
    const answer = await ok(
      tenantName("org"),
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.orgRepo) +
        "&accountId=" +
        String(A.agent) +
        "&chain=&homeId=" +
        String(A.person),
      repoSvc("authorize"),
    );
    expect(answer).toMatchObject({
      grantVersion: 4,
      grant: { ...AGENT_GRANT, version: 4 },
    });
  });

  it("refuses the agent at once while a narrowing auth sealed hasn't reached its home, and waits it out", async () => {
    const home = tenantName("person");
    // auth narrowed the agent to version 4 and seals it; the home still holds version 3, the
    // wider grant. A seal newer than the home's is refused (503, retry after), never served by
    // the wider grant, at home and elsewhere alike.
    const getAs = async (object: string): Promise<Response> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: principal("agent", 4),
      });
      return env.TenantDomain.getByName(object).fetch("https://tenant.local/", {
        headers: { Authorization: "Bearer " + seal },
      });
    };
    for (const object of [home, tenantName("org")]) {
      const pending = await getAs(object);
      expect(pending.status, object + " before the delivery").toBe(503);
      expect(Number(pending.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await pending.json()).toMatchObject({ type: "grant-pending" });
    }
    await deliver(home, { kind: "account", id: A.agent }, [
      grantEvent(3, A.agent, 4, { ...AGENT_GRANT, repos: [REPOS.personRepo] }),
    ]);
    for (const object of [home, tenantName("org")]) {
      const res = await getAs(object);
      expect(res.status, object + " after the delivery").toBe(200);
      await res.text();
    }
  });

  it("accepts an unrestricted agent never narrowed, at version 0", async () => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: principal("orgAgent", 0),
    });
    const res = await env.TenantDomain.getByName(tenantName("org")).fetch(
      "https://tenant.local/",
      {
        headers: { Authorization: "Bearer " + seal },
      },
    );
    expect(res.status).toBe(200);
  });
});

// ---- lists ----

describe("lists", () => {
  beforeEach(async () => {
    await buildWorld();
    // person's Tenant gains three more: two of person's, one of its agent's, created out of
    // name order so the two sorts differ.
    const more = [
      { repoId: 601, name: "Bravo", ownerId: A.person, at: 3000, v: "private" },
      { repoId: 602, name: "alpha", ownerId: A.person, at: 1000, v: "public" },
      {
        repoId: 603,
        name: "charlie",
        ownerId: A.agent,
        at: 2000,
        v: "private",
      },
    ] as const;
    for (const r of more)
      await deliver(tenantName("person"), { kind: "repo", id: r.repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: r.at,
          repoId: r.repoId,
          name: r.name,
          ownerId: r.ownerId,
          visibility: r.v,
        },
      ]);
  });

  type Listed = {
    readonly repos: readonly Record<string, unknown>[];
    readonly next: string | null;
  };

  const isListed = (v: unknown): v is Listed =>
    typeof v === "object" && v !== null && "repos" in v && "next" in v;

  async function list(caller: Caller, query: string): Promise<Listed> {
    const answer = await ok(
      tenantName("person"),
      "GET",
      "/directory/repos?" + query,
      caller,
    );
    if (!isListed(answer)) throw new Error("not a list: " + String(answer));
    return answer;
  }

  /** A list read with a seal of our own making (a chain, a grant version auth has moved to). */
  async function listSealed(sub: Principal, query: string): Promise<Response> {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub,
    });
    return env.TenantDomain.getByName(tenantName("person")).fetch(
      "https://tenant.local/directory/repos?" + query,
      { headers: { Authorization: "Bearer " + seal } },
    );
  }

  const names = (l: Listed): unknown[] => l.repos.map((r) => r["name"]);

  it("drops a deleted repository from the lists, and a restore lists it again as itself", async () => {
    await deliver(tenantName("person"), { kind: "repo", id: 601 }, [
      { type: "repo/deleted", seq: 2, at: 5000, repoId: 601 },
    ]);
    expect(names(await list(as("person"), "limit=100"))).toEqual([
      "alpha",
      "charlie",
      "kiosk",
    ]);
    await deliver(tenantName("person"), { kind: "repo", id: 601 }, [
      {
        type: "repo/created",
        seq: 3,
        at: 9000,
        repoId: 601,
        name: "Bravo",
        ownerId: A.person,
        visibility: "private",
        createdAt: 3000,
      },
    ]);
    const byCreated = await list(as("person"), "sort=created&limit=100");
    const bravo = byCreated.repos.find((r) => r["name"] === "Bravo");
    expect(bravo?.["createdAt"]).toBe(3000);
  });

  it("reads a filtered page in as many rows however many repositories the owner has", async () => {
    const out = await runInDurableObject(
      env.TenantDomain.getByName(tenantName("person")),
      async (tenant: TenantDomain) => {
        const context = tenant.initContext();
        if (context === undefined) throw new Error("no Tenant");
        const add = (from: number, to: number): void => {
          for (let i = from; i < to; i++)
            DirectorySql.putRepo(context.sql, {
              repoId: 10_000 + i,
              name: "r" + String(i).padStart(5, "0"),
              ownerId: A.person,
              visibility: i % 2 === 0 ? "private" : "public",
              createdAt: 10_000 + i,
            });
        };
        const exec = context.sql.exec.bind(context.sql);
        const page = async (
          narrow: Pick<Directory.ListReposQuery, "privacy" | "fork">,
        ) => {
          const cursors: ReturnType<SqlStorage["exec"]>[] = [];
          Object.defineProperty(context.sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            },
          });
          const answer = await DirectoryOps.listRepos(
            context,
            { kind: "all" },
            {
              ownerId: A.person,
              sort: "name",
              direction: null,
              cursor: null,
              limit: 30,
              ...narrow,
            },
            Date.now(),
          );
          Reflect.deleteProperty(context.sql, "exec");
          return {
            found: answer.repos.length,
            more: answer.next !== null,
            read: cursors.reduce((n, c) => n + c.rowsRead, 0),
          };
        };
        const both = async () => ({
          // Half of them match; none does, so the scan runs to its most (MAX_SCAN) and says there's more.
          privately: await page({ privacy: "private" }),
          forks: await page({ fork: true }),
        });
        add(0, 2_100);
        const few = await both();
        add(2_100, 2_600);
        return { few, many: await both() };
      },
    );
    expect(out.few.privately).toMatchObject({ found: 30, more: true });
    expect(out.few.forks).toMatchObject({ found: 0, more: true });
    expect(out.many).toEqual(out.few);
  });

  it("orders by name case-insensitively by default, newest first by created, and one owner's alone", async () => {
    expect(names(await list(as("person"), "limit=100"))).toEqual([
      "alpha",
      "Bravo",
      "charlie",
      "kiosk",
    ]);
    expect(names(await list(as("person"), "sort=created&limit=100"))).toEqual([
      "Bravo",
      "charlie",
      "alpha",
      "kiosk",
    ]);
    expect(
      names(await list(as("person"), "sort=created&direction=asc&limit=100")),
    ).toEqual(["kiosk", "alpha", "charlie", "Bravo"]);
    expect(
      names(
        await list(as("person"), "ownerId=" + String(A.person) + "&limit=100"),
      ),
    ).toEqual(["alpha", "Bravo", "kiosk"]);
    const first = await list(as("person"), "sort=created&limit=1");
    expect(first.repos[0]).toMatchObject({ name: "Bravo", createdAt: 3000 });
  });

  it("pages by its cursor without repeating or skipping, and refuses a cursor from another list", async () => {
    const seen: unknown[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i++) {
      const page: Listed = await list(
        as("person"),
        "limit=2" +
          (cursor === null ? "" : "&cursor=" + encodeURIComponent(cursor)),
      );
      seen.push(...names(page));
      cursor = page.next;
      if (cursor === null) break;
    }
    expect(seen).toEqual(["alpha", "Bravo", "charlie", "kiosk"]);
    expect(cursor).toBeNull();
    const byName = await list(as("person"), "limit=1");
    expect(byName.next).not.toBeNull();
    const res = await call(
      tenantName("person"),
      "GET",
      "/directory/repos?sort=created&cursor=" +
        encodeURIComponent(byName.next ?? ""),
      as("person"),
    );
    expect(res.status).toBe(400);
    await res.text();
  });

  it("seals a cursor that stops on a row the reader can't see: it resumes, for this list and reader only", async () => {
    // 2,100 private repositories a stranger can't see, after kiosk by name: the scan stops among them.
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("person")),
      (_instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100) " +
            "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) " +
            "SELECT 10000 + i, 'secret-' || printf('%0' || (i % 40 + 1) || 'd', i), ?, 'private', 0, 0 FROM n",
          A.person,
        );
      },
    );
    const first = await list(as("stranger"), "limit=100");
    expect(names(first)).toEqual(["alpha", "kiosk"]);
    const sealed = first.next ?? "";
    expect(sealed).toMatch(/^s1\./);
    // No name or id in the clear: what follows "s1." is ciphertext, where an unanchored id pattern
    // would match by chance about one run in 2,000.
    expect(sealed).not.toMatch(/secret|\.1[01]\d{3}\./);
    const rest = await list(
      as("stranger"),
      "limit=100&cursor=" + encodeURIComponent(sealed),
    );
    expect(rest).toEqual({ repos: [], next: null, count: null });
    // Not another reader's, nor another list's, nor changed.
    const replays: readonly (readonly [Caller, string])[] = [
      [as("person"), "limit=100"],
      [as("stranger"), "limit=100&direction=desc"],
      [as("stranger"), "limit=100&sort=created"],
    ];
    for (const [caller, query] of replays) {
      const res = await call(
        tenantName("person"),
        "GET",
        "/directory/repos?" + query + "&cursor=" + encodeURIComponent(sealed),
        caller,
      );
      expect(res.status).toBe(400);
      await res.text();
    }
    // One character changed, always: the swap reads the character it replaces (reading the last
    // one instead left the cursor unchanged about one run in 64).
    const at = sealed.length - 2;
    const changed =
      sealed.slice(0, at) +
      (sealed.charAt(at) === "A" ? "B" : "A") +
      sealed.slice(at + 1);
    expect(changed).not.toBe(sealed);
    const res = await call(
      tenantName("person"),
      "GET",
      "/directory/repos?limit=100&cursor=" + encodeURIComponent(changed),
      as("stranger"),
    );
    expect(res.status).toBe(400);
    await res.text();
    // One length whatever the hidden name's: a stop on a short name and on a long one.
    const binding: DirectoryCursor.CursorBinding = {
      tenantId: A.person,
      ownerId: null,
      sort: "name",
      direction: "asc",
      reader: "public",
    };
    const short = await DirectoryCursor.sealCursor(
      env.DATA_KEYS,
      binding,
      "name.asc.1.a",
    );
    const long = await DirectoryCursor.sealCursor(
      env.DATA_KEYS,
      binding,
      "name.asc.1." + "a".repeat(100),
    );
    expect(short.length).toBe(long.length);
    expect(sealed.length).toBe(short.length);
  });

  it("gives each entry the reader's role, and a signed-out reader the public ones", async () => {
    const mine = await list(as("person"), "limit=100");
    expect(mine.repos.map((r) => r["role"])).toEqual([
      "admin",
      "admin",
      "admin",
      "admin",
    ]);
    const theirs = await list(as("stranger"), "limit=100");
    expect(theirs.repos).toMatchObject([
      { name: "alpha", role: "read" },
      { name: "kiosk", role: "read" },
    ]);
    const anyone = await list({ kind: "anonymous" }, "limit=100");
    expect(anyone.repos).toMatchObject([
      { name: "alpha", role: null },
      { name: "kiosk", role: null },
    ]);
  });

  it("bounds an agent by each link of its chain, by its grant, and by an expired grant to nothing", async () => {
    // Agents hold their owner's repositories by explicit grants (A-339).
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/601/" + String(A.agent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    const chained = await listSealed(
      { ...principal("agent"), chain: [A.stranger] },
      "limit=100",
    );
    const chainedAnswer: unknown = await chained.json();
    if (!isListed(chainedAnswer)) throw new Error("not a list");
    expect(chainedAnswer.repos).toMatchObject([
      { name: "alpha", role: "read" },
      { name: "kiosk", role: "read" },
    ]);
    const t = tenantName("person");
    await deliver(t, { kind: "account", id: A.agent }, [
      grantEvent(3, A.agent, 4, { ...AGENT_GRANT, repos: [601, 603] }),
    ]);
    const narrowed = await listSealed(principal("agent", 4), "limit=100");
    const narrowedAnswer: unknown = await narrowed.json();
    if (!isListed(narrowedAnswer)) throw new Error("not a list");
    expect(names(narrowedAnswer)).toEqual(["Bravo", "charlie"]);
    await deliver(t, { kind: "account", id: A.agent }, [
      grantEvent(4, A.agent, 5, { ...AGENT_GRANT, expiresAt: 1 }),
    ]);
    const expired = await listSealed(principal("agent", 5), "limit=100");
    expect(await expired.json()).toEqual({
      repos: [],
      next: null,
      count: null,
    });
  });

  it("shows a token or grant that leaves a public repository out at least what a visitor sees on an owner's page, and its own list only what it names", async () => {
    const token = (repos: readonly number[]): Principal => ({
      ...principal("person"),
      token: {
        id: "t-narrow",
        scopes: { metadata: "read" },
        repos,
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    });
    const listed = async (sub: Principal, query: string): Promise<Listed> => {
      const answer: unknown = await (await listSealed(sub, query)).json();
      if (!isListed(answer)) throw new Error("not a list");
      return answer;
    };
    const page = "ownerId=" + String(A.person) + "&limit=100";
    const visitor = await list({ kind: "anonymous" }, page);
    expect(names(visitor)).toEqual(["alpha", "kiosk"]);
    // Bravo is private and named: its own role. The rest are the visitor's entries, no role on them.
    const owners = await listed(token([601]), page);
    expect(names(owners)).toEqual(["alpha", "Bravo", "kiosk"]);
    expect(owners.repos.filter((r) => r["name"] !== "Bravo")).toEqual(
      visitor.repos,
    );
    expect(owners.repos[1]).toMatchObject({ name: "Bravo", role: "admin" });
    // A private one it doesn't name stays out, and its own list is only what it names.
    expect(names(await listed(token([602]), page))).toEqual(["alpha", "kiosk"]);
    expect(names(await listed(token([602]), "limit=100"))).toEqual(["alpha"]);
    // Paged one at a time, the same list.
    const seen: unknown[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i++) {
      const one: Listed = await listed(
        token([601]),
        "ownerId=" +
          String(A.person) +
          "&limit=1" +
          (cursor === null ? "" : "&cursor=" + encodeURIComponent(cursor)),
      );
      seen.push(...names(one));
      cursor = one.next;
      if (cursor === null) break;
    }
    expect(seen).toEqual(["alpha", "Bravo", "kiosk"]);

    const t = tenantName("person");
    await deliver(t, { kind: "account", id: A.agent }, [
      grantEvent(3, A.agent, 4, { ...AGENT_GRANT, repos: [603] }),
    ]);
    expect((await listed(principal("agent", 4), page)).repos).toEqual(
      visitor.repos,
    );
    // An expired grant reaches nothing, as before.
    await deliver(t, { kind: "account", id: A.agent }, [
      grantEvent(4, A.agent, 5, { ...AGENT_GRANT, expiresAt: 1 }),
    ]);
    expect((await listed(principal("agent", 5), page)).repos).toEqual([]);
  });

  it("answers an org's base role with its entity, and null for a person's", async () => {
    expect(await ok(tenantName("org"), "GET", "/", as("person"))).toMatchObject(
      { kind: "Organization", base: "read" },
    );
    expect(
      await ok(tenantName("person"), "GET", "/", as("person")),
    ).toMatchObject({ kind: "User", base: null });
  });

  it("counts a team's members as they join and leave", async () => {
    const o = tenantName("org");
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    expect(team).toMatchObject({ members: 0 });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    for (const id of [A.member, A.person])
      await ok(
        o,
        "PUT",
        "/reach/teams/" + teamId + "/members/" + String(id),
        as("person"),
      );
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    expect(await ok(o, "GET", "/reach/teams", as("member"))).toMatchObject({
      teams: [{ slug: "core", members: 2 }],
    });
    await ok(o, "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await ok(o, "GET", "/reach/teams", as("person"))).toMatchObject({
      teams: [{ slug: "core", members: 1 }],
    });
  });

  it("shows a repository's teams to its maintainers and admins, and to no one below", async () => {
    const o = tenantName("org");
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    const repo = String(REPOS.orgRepo);
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/grants/" + repo,
      as("person"),
      {
        role: "write",
      },
    );
    const teams = "/reach/repos/" + repo + "/teams";
    const status = async (who: Account): Promise<number> => {
      const r = await call(o, "GET", teams, as(who));
      await r.text();
      return r.status;
    };
    // The member reads it by the base role, then writes: neither manages its people.
    expect(await status("member")).toBe(403);
    const access = "/reach/access/" + repo + "/" + String(A.member);
    await ok(o, "PUT", access, as("person"), { role: "write" });
    expect(await status("member")).toBe(403);
    await ok(o, "PUT", access, as("person"), { role: "maintain" });
    expect(await ok(o, "GET", teams, as("member"))).toMatchObject({
      teams: [{ slug: "core", name: "Core", role: "write" }],
    });
    expect(await status("person")).toBe(200);
    expect(await status("stranger")).toBe(404);
    // Paged by team id: a second team follows the first's page.
    const second = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    const secondId = String(Reflect.get(Object(second), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + secondId + "/grants/" + repo,
      as("person"),
      { role: "read" },
    );
    const first = await ok(o, "GET", teams + "?limit=1", as("person"));
    expect(first).toMatchObject({
      teams: [{ slug: "core" }],
      next: Number(teamId),
    });
    expect(
      await ok(o, "GET", teams + "?limit=1&after=" + teamId, as("person")),
    ).toMatchObject({ teams: [{ slug: "docs", role: "read" }] });
  });

  it("filters members by role in the read", async () => {
    const o = tenantName("org");
    expect(
      await ok(o, "GET", "/reach/members?role=owner", as("member")),
    ).toMatchObject({ members: [{ accountId: A.person, role: "owner" }] });
    expect(
      await ok(o, "GET", "/reach/members?role=member", as("member")),
    ).toMatchObject({ members: [{ accountId: A.member, role: "member" }] });
    const bad = await call(o, "GET", "/reach/members?role=admin", as("member"));
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("pages members by login across the whole list, with a login cursor, from logins the directory gives", async () => {
    const o = tenantName("org");
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    // reach/logins fills each member's login in a queued step: run what's queued.
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    const page = async (
      q: string,
    ): Promise<{ ids: number[]; cursor: unknown }> => {
      const v: unknown = await ok(
        o,
        "GET",
        "/reach/members?sort=login&" + q,
        as("member"),
      );
      const members: unknown = Reflect.get(Object(v), "members");
      if (!Array.isArray(members)) throw new Error("not a members answer");
      return {
        ids: members.map((m): number =>
          Number(Reflect.get(Object(m), "accountId")),
        ),
        cursor: Reflect.get(Object(v), "cursor"),
      };
    };
    // Lisa before mona, whatever their ids or case.
    expect((await page("limit=10")).ids).toEqual([A.member, A.person]);
    const first = await page("limit=1");
    expect(first.ids).toEqual([A.member]);
    expect(typeof first.cursor).toBe("string");
    const second = await page(
      "limit=1&cursor=" + encodeURIComponent(String(first.cursor)),
    );
    // The last page names no next.
    expect(second).toEqual({ ids: [A.person], cursor: null });
    expect((await page("role=owner")).ids).toEqual([A.person]);
    // The step left the next sweep a day on, not a busy loop.
    const due = await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'reach/logins' AND scheduled > ?",
            Date.now() + 3600_000,
          )
          .one().n,
    );
    expect(due).toBe(1);
    const bad = await call(
      o,
      "GET",
      "/reach/members?sort=login&cursor=nope",
      as("member"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("lists a repository's people by login, each with its sources, trimmed for a reader outside the org", async () => {
    const o = tenantName("org");
    const repo = String(REPOS.orgRepo);
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/grants/" + repo,
      as("person"),
      {
        role: "write",
      },
    );
    // A direct grant: the stranger is outside the org.
    await grantByInvitation(o, REPOS.orgRepo, "stranger", {
      role: "read",
      refs: ["refs/heads/docs/*"],
    });
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    const people = (who: Account, q = ""): Promise<unknown> =>
      ok(o, "GET", "/reach/people?repoId=" + repo + q, as(who));
    // hubot, lisa, mona: by login, whatever the ids or case.
    expect(await people("member")).toEqual({
      people: [
        {
          accountId: A.stranger,
          role: "read",
          sources: [{ kind: "direct", role: "read" }],
          refs: ["refs/heads/docs/*"],
          paths: null,
          limitedBy: null,
        },
        {
          accountId: A.member,
          role: "write",
          sources: [
            { kind: "team", team: "core", role: "write" },
            { kind: "org", role: "read" },
          ],
          refs: null,
          paths: null,
          limitedBy: null,
        },
        {
          accountId: A.person,
          role: "admin",
          sources: [{ kind: "org", role: "admin" }],
          refs: null,
          paths: null,
          limitedBy: null,
        },
        // The org's agent, unrestricted: its grant is its role, all the org may.
        {
          accountId: A.orgAgent,
          role: "admin",
          sources: [{ kind: "grant", role: "admin" }],
          refs: null,
          paths: null,
          limitedBy: null,
        },
      ],
      shutOut: [],
      next: null,
      trimmed: false,
    });
    // A page at a time, by the cursor.
    const first = await people("member", "&limit=2");
    const next: unknown = Reflect.get(Object(first), "next");
    expect(typeof next).toBe("string");
    expect(
      await people(
        "member",
        "&limit=2&after=" + encodeURIComponent(String(next)),
      ),
    ).toMatchObject({
      people: [{ accountId: A.person }, { accountId: A.orgAgent }],
      next: null,
    });
    // Only direct grants, and only to people outside the org.
    expect(await people("member", "&affiliation=outside")).toMatchObject({
      people: [{ accountId: A.stranger }],
    });
    // Outside the org and only reading: direct grants alone, and no outside list.
    expect(await people("stranger")).toMatchObject({
      people: [{ accountId: A.stranger }],
      trimmed: true,
    });
    const outside = await call(
      o,
      "GET",
      "/reach/people?repoId=" + repo + "&affiliation=outside",
      as("stranger"),
    );
    expect(outside.status).toBe(403);
    await outside.text();
    const bad = await call(
      o,
      "GET",
      "/reach/people?repoId=" + repo + "&after=nope",
      as("member"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("lists the Users by login: where each stands, and the repositories a grant gives more on, filtered for a non-owner", async () => {
    const o = tenantName("org");
    // A second private repository, 503.
    await deliver(o, { kind: "repo", id: 503 }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId: 503,
        name: "annex",
        ownerId: A.org,
        visibility: "private",
      },
    ]);
    // The member writes orgRepo through a team, with no direct grant (design-head's case).
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    await grantByInvitation(o, REPOS.orgRepo, "stranger", { role: "read" });
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      async (instance: TenantDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const grant = (repoId: number, who: number, role: Reach.Role): void => {
          seeded(state, () => {
            ReachSql.putAccess(sql, repoId, who, {
              role,
              refs: null,
              paths: null,
            });
          });
        };
        // The stranger maintains 503, and reads four more (ids this Tenant has no row for).
        grant(503, A.stranger, "maintain");
        for (const repoId of [504, 505, 506, 507])
          grant(repoId, A.stranger, "read");
        // person's agent writes 503 only.
        grant(503, A.agent, "write");
        sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    const agentRow = {
      accountId: A.agent,
      standing: null,
      all: null,
      repos: [{ repoId: 503, role: "write" }],
      more: false,
    };
    const strangerRow = {
      accountId: A.stranger,
      standing: null,
      all: null,
      repos: [
        { repoId: 503, role: "maintain" },
        { repoId: REPOS.orgRepo, role: "read" },
        { repoId: 504, role: "read" },
        { repoId: 505, role: "read" },
        { repoId: 506, role: "read" },
      ],
      more: true,
    };
    const memberRow = {
      accountId: A.member,
      standing: "member",
      all: "read",
      repos: [{ repoId: REPOS.orgRepo, role: "write" }],
      more: false,
    };
    const ownerRow = {
      accountId: A.person,
      standing: "owner",
      all: "admin",
      repos: [],
      more: false,
    };
    const orgAgentRow = {
      accountId: A.orgAgent,
      standing: "agent",
      all: "admin",
      repos: [],
      more: false,
    };
    // By login: the foreign agent's isn't known (it sorts first), then hubot, lisa, mona and the
    // org's own agent, whose login is the Tenant's own copy.
    const whole = [agentRow, strangerRow, memberRow, ownerRow, orgAgentRow];
    expect(await ok(o, "GET", "/reach/users", as("person"))).toEqual({
      users: whole,
      next: null,
    });
    // A page at a time.
    const seen: unknown[] = [];
    let after = "";
    for (let i = 0; i < 10; i++) {
      const page = await ok(
        o,
        "GET",
        "/reach/users?limit=1" +
          (after === "" ? "" : "&after=" + encodeURIComponent(after)),
        as("person"),
      );
      const users: unknown = Reflect.get(Object(page), "users");
      const count = Array.isArray(users) ? users.length : 0;
      for (let k = 0; k < count; k++) seen.push(Reflect.get(Object(users), k));
      const next: unknown = Reflect.get(Object(page), "next");
      if (typeof next !== "string") break;
      after = next;
    }
    expect(seen).toEqual(whole);
    // A member, not an owner, sees only the repositories they can. With no base role, that's
    // orgRepo through the team: 503 and those with no row here go, and so does the agent, whose
    // only one is 503. The member stands with no role on every repository now, and the team's
    // write shows.
    await ok(o, "PUT", "/reach/base", as("person"), { base: null });
    expect(await ok(o, "GET", "/reach/users", as("member"))).toEqual({
      users: [
        {
          ...strangerRow,
          repos: [{ repoId: REPOS.orgRepo, role: "read" }],
          more: false,
        },
        { ...memberRow, all: null },
        ownerRow,
        orgAgentRow,
      ],
      next: null,
    });
    // The org's own agent is inside too; someone outside isn't, and the list isn't there.
    const byAgent = await call(o, "GET", "/reach/users", as("orgAgent"));
    expect(byAgent.status).toBe(200);
    await byAgent.text();
    const refused = await call(o, "GET", "/reach/users", as("stranger"));
    expect(refused.status).toBe(404);
    await refused.text();
    // A member's own agent, whose grant reaches every repository, is inside as its person is
    // (#64), though the grant names no metadata scope.
    const membersAgent = await call(o, "GET", "/reach/users", as("agent"));
    expect(membersAgent.status).toBe(200);
    await membersAgent.text();
    // Narrowed to one repository, it reads only that one, and isn't inside.
    await deliver(tenantName("person"), { kind: "account", id: A.agent }, [
      grantEvent(3, A.agent, 4, { ...AGENT_GRANT, repos: [REPOS.orgRepo] }),
    ]);
    const narrowed = await env.TenantDomain.getByName(o).fetch(
      "https://tenant.local/reach/users",
      {
        headers: {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: principal("agent", 4),
            })),
        },
      },
    );
    expect(narrowed.status).toBe(404);
    await narrowed.text();
  });

  it("shows a person's repository's people to who reads it, and not to someone reading it only because it's public", async () => {
    const t = tenantName("person");
    const repo = String(REPOS.personRepo);
    expect(
      await ok(t, "GET", "/reach/people?repoId=" + repo, as("person")),
    ).toMatchObject({
      people: [
        { accountId: A.person, role: "admin", sources: [{ kind: "owner" }] },
      ],
      trimmed: false,
    });
    const publicOnly = await call(
      t,
      "GET",
      "/reach/people?repoId=" + repo,
      as("stranger"),
    );
    expect(publicOnly.status).toBe(403);
    await publicOnly.text();
  });

  it("grants a person only by invitation; an existing grant, an org member and the caller's own agent go direct", async () => {
    const o = tenantName("org");
    const access = (id: number) =>
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(id);
    const refused = await call(o, "PUT", access(A.stranger), as("person"), {
      role: "read",
    });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ type: "invite-them" });
    await grantByInvitation(o, REPOS.orgRepo, "stranger", { role: "read" });
    // Theirs now: a change is direct.
    await ok(o, "PUT", access(A.stranger), as("person"), { role: "write" });
    await ok(o, "PUT", access(A.member), as("person"), { role: "maintain" });
    // An agent goes direct only when it's the caller's or the repository owner's: until the
    // directory names person as its owner, it's invited.
    await applyDirectory(env.directory);
    const unknown = await call(o, "PUT", access(A.agent), as("person"), {
      role: "write",
    });
    expect(unknown.status).toBe(422);
    expect(await unknown.json()).toMatchObject({ type: "invite-them" });
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    await ok(o, "PUT", access(A.agent), as("person"), { role: "write" });
    // Withdrawn, the next grant is a new one again.
    await ok(o, "DELETE", access(A.stranger), as("person"));
    const again = await call(o, "PUT", access(A.stranger), as("person"), {
      role: "read",
    });
    expect(again.status).toBe(422);
    await again.text();
  });

  it("carries a repository invitation's ref and path limits to the invitee's home and to the grant", async () => {
    const o = tenantName("org");
    const home = tenantName("stranger");
    const repo = REPOS.orgRepo;
    await ok(home, "POST", "/", auth("construct"), {
      tenantId: A.stranger,
      kind: "User",
      firstOwner: null,
    });
    const invite = (limits: object) =>
      call(o, "POST", "/reach/invitations", as("person"), {
        kind: "repo",
        repoId: repo,
        inviteeId: A.stranger,
        role: "write",
        ...limits,
      });
    // main's limits: a non-empty list of ref patterns; folders or files, no wildcards.
    for (const bad of [
      { refs: [] },
      { refs: ["has space"] },
      { paths: ["docs/*"] },
    ]) {
      const refused = await invite(bad);
      expect(refused.status).toBe(400);
      await refused.text();
    }
    const made = await invite({ refs: ["docs/*"], paths: ["docs/"] });
    expect(made.status).toBe(201);
    const invitation: unknown = await made.json();
    expect(invitation).toMatchObject({
      refs: ["refs/heads/docs/*"],
      paths: ["docs/"],
    });
    const drain = async (name: string): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName(name),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        },
      );
    };
    await drain(o);
    // The invitee's home holds the limits as sent.
    const held: unknown = Reflect.get(
      Object(await ok(home, "GET", "/views/invitations", as("stranger"))),
      "invitations",
    );
    expect(
      Array.isArray(held)
        ? held.find((i) => Reflect.get(Object(i), "kind") === "repo")
        : undefined,
    ).toMatchObject({
      repoId: repo,
      refs: ["refs/heads/docs/*"],
      paths: ["docs/"],
    });
    // Accepted, the grant takes them on.
    const id = String(Reflect.get(Object(invitation), "inviteId"));
    await ok(o, "POST", "/reach/invitations/" + id + "/accept", as("stranger"));
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await drain(o);
    const people: unknown = Reflect.get(
      Object(
        await ok(
          o,
          "GET",
          "/reach/people?repoId=" + String(repo),
          as("person"),
        ),
      ),
      "people",
    );
    expect(
      Array.isArray(people)
        ? people.find((p) => Reflect.get(Object(p), "accountId") === A.stranger)
        : undefined,
    ).toMatchObject({
      role: "write",
      refs: ["refs/heads/docs/*"],
      paths: ["docs/"],
      limitedBy: null,
    });
  });

  it("says what an agent's owner takes away, as GET /reach/role caps it, with the owner from the directory", async () => {
    const o = tenantName("org");
    const repo = String(REPOS.orgRepo);
    // person's agent, as the directory has it, but owned by the stranger here: outside the org,
    // so this Tenant holds no row for it and asks the directory's id blocks.
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await env.directory.batch([
      env.directory
        .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
        .bind(blockOf(A.agent), A.stranger),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
        )
        .bind(A.agent, A.stranger),
    ]);
    // Another owner's agent: person invites it, and its owner answers for it.
    const direct = await call(
      o,
      "PUT",
      "/reach/access/" + repo + "/" + String(A.agent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    expect(direct.status).toBe(422);
    expect(await direct.json()).toMatchObject({ type: "invite-them" });
    const made = await ok(o, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.agent,
      role: "write",
    });
    await ok(
      o,
      "POST",
      "/reach/invitations/" +
        String(Reflect.get(Object(made), "inviteId")) +
        "/accept",
      as("stranger"),
    );
    const agentRow = async (): Promise<unknown> => {
      await runInDurableObject(
        env.TenantDomain.getByName(o),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        },
      );
      const answer = await ok(
        o,
        "GET",
        "/reach/people?repoId=" + repo,
        as("person"),
      );
      const people: unknown = Reflect.get(Object(answer), "people");
      return Array.isArray(people)
        ? people.find((p) => Reflect.get(Object(p), "accountId") === A.agent)
        : undefined;
    };
    // Its owner holds nothing on the private repository: the agent acts with nothing, and the
    // list says so as GET /reach/role and a write do, with who takes it away.
    expect(await agentRow()).toMatchObject({
      role: null,
      sources: [{ kind: "direct", role: "write" }],
      limitedBy: { accountId: A.stranger, role: null },
    });
    await grantByInvitation(o, REPOS.orgRepo, "stranger", { role: "read" });
    expect(await agentRow()).toMatchObject({
      role: "read",
      limitedBy: { accountId: A.stranger, role: "read" },
    });
    // Its owner as high as its grant: nothing taken away.
    await ok(
      o,
      "PUT",
      "/reach/access/" + repo + "/" + String(A.stranger),
      as("person"),
      {
        role: "maintain",
        refs: null,
        paths: null,
      },
    );
    expect(await agentRow()).toMatchObject({ limitedBy: null });
  });

  it("tells the repository of each direct grant given, changed and withdrawn, and not of a limit alone or a restore", async () => {
    const o = tenantName("org");
    const path =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent);
    const told = () =>
      runInDurableObject(
        env.TenantDomain.getByName(o),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ payload: string }>(
              "DELETE FROM actor_queue WHERE type = 'reach/told' RETURNING payload",
            )
            .toArray()
            .map((r): unknown => JSON.parse(r.payload)),
      );
    // Nothing runs the queue here, so each message waits to be read.
    const held = vi
      .spyOn(ReachToldOps, "tell")
      .mockRejectedValue(new Error("held"));
    try {
      await told();
      const change = async (method: string, body?: unknown) => {
        await ok(o, method, path, as("person"), body);
        return told();
      };
      const by = { accountId: A.person, ownerId: null };
      const one = (from: string | null, to: string | null) => [
        {
          type: "reach/told",
          repoId: REPOS.orgRepo,
          change: {
            accountId: A.orgAgent,
            from,
            to,
            by,
            at: expect.any(Number) as number,
          },
        },
      ];
      expect(await change("PUT", { role: "read" })).toEqual(one(null, "read"));
      expect(await change("PUT", { role: "write" })).toEqual(
        one("read", "write"),
      );
      expect(await change("PUT", { role: "write", paths: ["docs/"] })).toEqual(
        [],
      );
      expect(await change("DELETE")).toEqual(one("write", null));
      // Nothing held: nothing withdrawn.
      expect(await change("DELETE")).toEqual([]);
      await grantByInvitation(o, REPOS.orgRepo, "stranger", { role: "read" });
      expect(await told()).toMatchObject([
        {
          change: {
            accountId: A.stranger,
            from: null,
            to: "read",
            by: { accountId: A.stranger },
          },
        },
      ]);
      // A restore puts back who had a role already: nobody is added.
      await ok(
        o,
        "PUT",
        "/reach/restore/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
        { kind: "service", iss: "api", purpose: "admin", for: "person" },
        { role: "write", refs: null, paths: null },
      );
      expect(await told()).toEqual([]);
    } finally {
      held.mockRestore();
    }
  });

  it("keeps a limit a change leaves out, on a grant, a pending invitation and a grant replaced by one; null lifts it", async () => {
    const o = tenantName("org");
    const access =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent);
    const limits = { refs: ["refs/heads/bot/**"], paths: ["docs/"] };
    expect(await ok(o, "PUT", access, as("person"), { role: "write" })).toEqual(
      { role: "write", refs: null, paths: null },
    );
    await ok(o, "PUT", access, as("person"), { role: "write", ...limits });
    // The role alone, as a GitHub client sends it.
    expect(
      await ok(o, "PUT", access, as("person"), { role: "maintain" }),
    ).toEqual({ role: "maintain", ...limits });
    // One limit said, the other kept.
    expect(
      await ok(o, "PUT", access, as("person"), { role: "write", refs: null }),
    ).toEqual({ role: "write", refs: null, paths: limits.paths });
    expect(
      await ok(o, "PUT", access, as("person"), { role: "write", paths: null }),
    ).toEqual({ role: "write", refs: null, paths: null });

    const invite = (body: object) =>
      ok(o, "POST", "/reach/invitations", as("person"), {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId: A.stranger,
        ...body,
      });
    await invite({ role: "read", ...limits });
    // Asked again while it's pending: the same limits, the new role.
    expect(await invite({ role: "write" })).toMatchObject({
      role: "write",
      ...limits,
    });
    const made = await invite({ role: "write", paths: null });
    expect(made).toMatchObject({ refs: limits.refs, paths: null });
    await ok(
      o,
      "POST",
      "/reach/invitations/" +
        String(Reflect.get(Object(made), "inviteId")) +
        "/accept",
      as("stranger"),
    );
    // Invited over a grant they hold: it starts from the grant's limits, which accepting would
    // otherwise lift.
    expect(await invite({ role: "maintain" })).toMatchObject({
      role: "maintain",
      refs: limits.refs,
      paths: null,
    });
  });

  it("a direct grant replaces a pending invitation, whose limits it starts from; a removal withdraws one", async () => {
    const o = tenantName("org");
    const limits = { refs: ["refs/heads/bot/**"], paths: ["docs/"] };
    const access =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.stranger);
    const invite = async (body: object): Promise<string> =>
      "/reach/invitations/" +
      String(
        Reflect.get(
          Object(
            await ok(o, "POST", "/reach/invitations", as("person"), {
              kind: "repo",
              repoId: REPOS.orgRepo,
              inviteeId: A.stranger,
              ...body,
            }),
          ),
          "inviteId",
        ),
      ) +
      "/accept";
    const grant = (): Promise<unknown> =>
      ok(
        o,
        "GET",
        "/reach/people?repoId=" + String(REPOS.orgRepo) + "&affiliation=direct",
        as("person"),
      ).then((v) => {
        const people: unknown = Reflect.get(Object(v), "people");
        if (!Array.isArray(people)) throw new Error("not a people answer");
        return (people as readonly unknown[]).find(
          (p): boolean => Reflect.get(Object(p), "accountId") === A.stranger,
        );
      });

    // Removed while invited, with no grant yet: the invitation can't be accepted afterwards.
    const first = await invite({ role: "write" });
    await ok(o, "DELETE", access, as("person"));
    expect((await call(o, "POST", first, as("stranger"))).status).toBe(404);

    // Invited with limits, then a member of the org: a grant is direct, and starts from them.
    const second = await invite({ role: "read", ...limits });
    await ok(o, "POST", "/reach/invitations/1/accept", as("stranger"));
    expect(await ok(o, "PUT", access, as("person"), { role: "write" })).toEqual(
      { role: "write", ...limits },
    );
    expect((await call(o, "POST", second, as("stranger"))).status).toBe(404);

    // Invited to more, then narrowed: accepting the older offer can't undo it.
    const third = await invite({ role: "maintain", refs: null, paths: null });
    await ok(o, "PUT", access, as("person"), { role: "read", ...limits });
    expect((await call(o, "POST", third, as("stranger"))).status).toBe(404);
    expect(await grant()).toMatchObject({ ...limits });

    // Removed while holding a grant and an offer: both go.
    const fourth = await invite({ role: "write" });
    await ok(o, "DELETE", access, as("person"));
    expect((await call(o, "POST", fourth, as("stranger"))).status).toBe(404);
    expect(await grant()).toBeUndefined();
  });

  it("filters invitations by kind and by repository", async () => {
    const o = tenantName("org");
    await ok(o, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.stranger,
      role: "write",
    });
    const kinds = async (q: string): Promise<unknown[]> => {
      const v: unknown = await ok(
        o,
        "GET",
        "/reach/invitations" + q,
        as("person"),
      );
      const list: unknown = Reflect.get(Object(v), "invitations");
      if (!Array.isArray(list)) throw new Error("not an invitations answer");
      return list.map((i): unknown => Reflect.get(Object(i), "kind"));
    };
    expect(await kinds("?kind=org")).toEqual(["org"]);
    expect(await kinds("?kind=repo")).toEqual(["repo"]);
    expect(await kinds("?repoId=" + String(REPOS.orgRepo))).toEqual(["repo"]);
    expect((await kinds("")).length).toBe(2);
  });

  it("answers the org's totals from counts its writes keep, through a role change and a team's removal", async () => {
    const o = tenantName("org");
    const totals = async (): Promise<number[]> =>
      Promise.all(
        [
          "/reach/members?limit=1",
          "/reach/members?role=owner&limit=1",
          "/reach/members?role=member&limit=1",
          "/reach/teams?limit=1",
        ].map(async (path) =>
          Number(
            Reflect.get(
              Object(await ok(o, "GET", path, as("person"))),
              "total",
            ),
          ),
        ),
      );
    expect(await totals()).toEqual([2, 1, 1, 0]);
    await ok(o, "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "owner",
    });
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    expect(await totals()).toEqual([2, 2, 0, 2]);
    await ok(
      o,
      "DELETE",
      "/reach/teams/" + String(Reflect.get(Object(team), "teamId")),
      as("person"),
    );
    await ok(o, "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await totals()).toEqual([1, 1, 0, 1]);
  });
});

describe("team slugs", () => {
  beforeEach(buildWorld);

  it("lets an owner rename a team, and no other member", async () => {
    const o = tenantName("org");
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const path = "/reach/teams/" + String(Reflect.get(Object(team), "teamId"));
    const renamed = { slug: "core", name: "Mine now" };
    expect((await call(o, "PUT", path, as("member"), renamed)).status).toBe(
      403,
    );
    expect((await call(o, "PUT", path, as("person"), renamed)).status).toBe(
      200,
    );
  });

  it("resolves slugs to the org's team ids, leaves out unknown ones, and refuses past 100", async () => {
    const o = tenantName("org");
    const core = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    expect(
      await ok(o, "POST", "/reach/teams/which", repoSvc("teams"), {
        slugs: ["core", "ghosts"],
      }),
    ).toEqual({
      teams: [
        {
          slug: "core",
          teamId: Number(Reflect.get(Object(core), "teamId")),
          name: "Core",
        },
      ],
    });
    // By id too: a pull request's requested teams, named for its readers; an unknown id left out.
    expect(
      await ok(o, "POST", "/reach/teams/which", as("person"), {
        ids: [Number(Reflect.get(Object(core), "teamId")), 999_999],
      }),
    ).toMatchObject({ teams: [{ slug: "core", name: "Core" }] });
    const many = await call(o, "POST", "/reach/teams/which", repoSvc("teams"), {
      slugs: Array.from({ length: 101 }, (_, i) => "t" + String(i)),
    });
    expect(many.status).toBe(422);
    expect(await many.json()).toMatchObject({ type: "too-many-slugs" });
    // A principal inside the org may ask too (api's org routes name teams by slug); outside, 404.
    expect(
      await ok(o, "POST", "/reach/teams/which", as("person"), {
        slugs: ["core"],
      }),
    ).toMatchObject({ teams: [{ slug: "core" }] });
    const outside = await call(
      o,
      "POST",
      "/reach/teams/which",
      as("stranger"),
      {
        slugs: ["core"],
      },
    );
    expect(outside.status).toBe(404);
    await outside.text();
  });

  it("reads one team by slug to its members, with whether an account is on it, and 404s anyone else", async () => {
    const o = tenantName("org");
    const core = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(core), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    expect(
      await ok(o, "GET", "/reach/teams/by-slug/core", as("member")),
    ).toEqual({
      team: { teamId: Number(teamId), slug: "core", name: "Core", members: 1 },
      onTeam: null,
      role: null,
    });
    expect(
      await ok(
        o,
        "GET",
        "/reach/teams/by-slug/core?account=" + String(A.member),
        as("person"),
      ),
    ).toMatchObject({ onTeam: true, role: "member" });
    expect(
      await ok(
        o,
        "GET",
        "/reach/teams/by-slug/core?account=" + String(A.person),
        as("member"),
      ),
    ).toMatchObject({ onTeam: false, role: null });
    for (const [path, who] of [
      ["/reach/teams/by-slug/ghosts", as("member")],
      ["/reach/teams/by-slug/core", as("stranger")],
    ] as const) {
      const r = await call(o, "GET", path, who);
      expect(r.status).toBe(404);
      await r.text();
    }
  });
});

describe("team maintainers", () => {
  beforeEach(buildWorld);
  const o = (): string => tenantName("org");
  /** A team of the org's, made by its owner: its path. */
  const team = async (slug: string): Promise<string> =>
    "/reach/teams/" +
    String(
      field(
        await ok(o(), "POST", "/reach/teams", as("person"), {
          slug,
          name: slug,
        }),
        "teamId",
      ),
    );
  const on = (at: string, id: number): string => at + "/members/" + String(id);
  const status = async (
    method: string,
    path: string,
    who: Caller,
    body: unknown = null,
  ): Promise<number> => {
    const r = await call(o(), method, path, who, body);
    await r.text();
    return r.status;
  };
  /** The world's stranger, a member now: the invitation it holds, accepted. */
  const strangerJoins = async (): Promise<void> => {
    await ok(o(), "POST", "/reach/invitations/1/accept", as("stranger"));
  };

  it("lets a team's maintainer add and remove its members, set their roles and rename it", async () => {
    await strangerJoins();
    const core = await team("core");
    expect(
      await ok(o(), "PUT", on(core, A.member), as("person"), {
        role: "maintainer",
      }),
    ).toEqual({ role: "maintainer" });
    expect(
      await ok(
        o(),
        "GET",
        "/reach/teams/by-slug/core?account=" + String(A.member),
        as("stranger"),
      ),
    ).toMatchObject({ onTeam: true, role: "maintainer" });
    // The maintainer adds someone, as a member by default; a repeat sets the role, and one without
    // a role leaves it.
    expect(await ok(o(), "PUT", on(core, A.stranger), as("member"))).toEqual({
      role: "member",
    });
    expect(
      await ok(o(), "PUT", on(core, A.stranger), as("member"), {
        role: "maintainer",
      }),
    ).toEqual({ role: "maintainer" });
    expect(await ok(o(), "PUT", on(core, A.stranger), as("member"))).toEqual({
      role: "maintainer",
    });
    // The filter: GitHub's ?role=.
    const listed = async (role: string): Promise<unknown> =>
      ok(o(), "GET", core + "/members" + role, as("person"));
    expect(await listed("")).toMatchObject({
      accountIds: [A.member, A.stranger].sort((a, b) => a - b),
    });
    expect(await listed("?role=all")).toMatchObject({
      accountIds: [A.member, A.stranger].sort((a, b) => a - b),
    });
    await ok(o(), "PUT", on(core, A.stranger), as("member"), {
      role: "member",
    });
    expect(await listed("?role=maintainer")).toEqual({
      accountIds: [A.member],
      members: [{ accountId: A.member, role: "maintainer" }],
      next: null,
    });
    expect(await listed("?role=member")).toEqual({
      accountIds: [A.stranger],
      members: [{ accountId: A.stranger, role: "member" }],
      next: null,
    });
    expect(
      await status("GET", core + "/members?role=owner", as("person")),
    ).toBe(400);
    expect(
      await status("PUT", on(core, A.stranger), as("member"), {
        role: "owner",
      }),
    ).toBe(400);
    // Someone not the org's member still can't join, whoever adds them.
    expect(await status("PUT", on(core, A.agent), as("member"))).toBe(422);
    // The maintainer takes them off, and renames the team.
    expect(await status("DELETE", on(core, A.stranger), as("member"))).toBe(
      204,
    );
    expect(
      await ok(
        o(),
        "GET",
        "/reach/teams/by-slug/core?account=" + String(A.stranger),
        as("member"),
      ),
    ).toMatchObject({ onTeam: false, role: null });
    expect(
      await ok(o(), "PUT", core, as("member"), {
        slug: "core-team",
        name: "Core team",
      }),
    ).toMatchObject({ slug: "core-team", name: "Core team", members: 1 });
    // A maintainer who makes themselves a member has nothing over the team after.
    await ok(o(), "PUT", on(core, A.member), as("member"), { role: "member" });
    expect(await status("PUT", on(core, A.person), as("member"))).toBe(403);
  });

  it("gives a maintainer nothing over another team, nor its deletion or grants, and a member nothing", async () => {
    await strangerJoins();
    const core = await team("core");
    const docs = await team("docs");
    await ok(o(), "PUT", on(core, A.member), as("person"), {
      role: "maintainer",
    });
    await ok(o(), "PUT", on(core, A.stranger), as("person"));
    await ok(o(), "PUT", on(docs, A.stranger), as("person"));
    const rename = { slug: "mine", name: "Mine" };
    const grant = "/grants/" + String(REPOS.orgRepo);
    // Another team: its members, their roles, its name, and their own place on it.
    expect(await status("PUT", on(docs, A.person), as("member"))).toBe(403);
    expect(await status("DELETE", on(docs, A.stranger), as("member"))).toBe(
      403,
    );
    expect(
      await status("PUT", on(docs, A.member), as("member"), {
        role: "maintainer",
      }),
    ).toBe(403);
    expect(await status("PUT", docs, as("member"), rename)).toBe(403);
    // Their own team: never its deletion or its repository grants, by id or by slug.
    expect(await status("DELETE", core, as("member"))).toBe(403);
    expect(
      await status("PUT", core + grant, as("member"), { role: "admin" }),
    ).toBe(403);
    expect(
      await status("PUT", "/reach/team-slugs/core" + grant, as("member"), {
        role: "admin",
      }),
    ).toBe(403);
    await ok(o(), "PUT", core + grant, as("person"), { role: "read" });
    expect(await status("DELETE", core + grant, as("member"))).toBe(403);
    expect(
      await status("DELETE", "/reach/team-slugs/core" + grant, as("member")),
    ).toBe(403);
    // A plain member of the team: none of it, nor making themselves a maintainer.
    for (const [method, path, body] of [
      ["PUT", on(core, A.person), null],
      ["PUT", on(core, A.stranger), { role: "maintainer" }],
      ["PUT", on(core, A.member), { role: "member" }],
      ["DELETE", on(core, A.member), null],
      ["PUT", core, rename],
      ["DELETE", core, null],
    ] as const)
      expect(await status(method, path, as("stranger"), body)).toBe(403);
    // Outside the org: 404, as for anything else here.
    const outsider = await status("PUT", on(core, A.member), as("newOrg"));
    expect(outsider).toBe(404);
    // A maintainer's fine-grained token is no maintainer's own act.
    const tokened = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("member"),
        token: {
          id: "t1",
          scopes: { administration: "write", metadata: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    const byToken = await env.TenantDomain.getByName(o()).fetch(
      "https://tenant.local" + on(core, A.person),
      { method: "PUT", headers: { Authorization: "Bearer " + tokened } },
    );
    expect(byToken.status).toBe(403);
    await byToken.text();
    // Nothing changed through any of it.
    expect(await ok(o(), "GET", docs + "/members", as("person"))).toMatchObject(
      {
        members: [{ accountId: A.stranger, role: "member" }],
      },
    );
    expect(await ok(o(), "GET", core + "/members", as("person"))).toMatchObject(
      {
        accountIds: [A.member, A.stranger].sort((a, b) => a - b),
      },
    );
  });

  it("keeps a maintainer off a slug another team has had, which CODEOWNERS may still name", async () => {
    const core = await team("atlas");
    const docs = await team("guide");
    await ok(o(), "PUT", on(core, A.member), as("person"), {
      role: "maintainer",
    });
    // guide is renamed away by its owner: its old slug is free, and still another team's name.
    await ok(o(), "PUT", docs, as("person"), {
      slug: "manual",
      name: "Manual",
    });
    const r = await call(o(), "PUT", core, as("member"), {
      slug: "guide",
      name: "Guide",
    });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ type: "slug-taken" });
    expect(
      await status("PUT", core, as("member"), {
        slug: "manual",
        name: "Manual",
      }),
    ).toBe(409);
    // Its own name back, or a new one, is theirs to give; an owner may give the old one.
    expect(
      await status("PUT", core, as("member"), {
        slug: "atlas",
        name: "Atlas!",
      }),
    ).toBe(200);
    expect(
      await status("PUT", core, as("person"), { slug: "guide", name: "Guide" }),
    ).toBe(200);
  });

  it("makes an agent a maintainer only as far as the people it answers to are", async () => {
    const core = await team("core");
    // The org's agent joins the org; it can't be made core's maintainer, which no row of its own decides.
    await ok(o(), "PUT", "/reach/members/" + String(A.orgAgent), as("person"), {
      role: "member",
    });
    expect(
      await status("PUT", on(core, A.orgAgent), as("person"), {
        role: "maintainer",
      }),
    ).toBe(422);
    // Its chain's person owns the org: it acts as a maintainer, without a place on the team.
    expect(await status("PUT", on(core, A.member), as("orgAgent"))).toBe(200);
    // Answering to someone who doesn't maintain core, its row does nothing.
    const under = async (chain: readonly number[]): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("orgAgent"), chain },
      });
      const r = await env.TenantDomain.getByName(o()).fetch(
        "https://tenant.local" + on(core, A.member),
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ role: "member" }),
        },
      );
      await r.text();
      return r.status;
    };
    expect(await under([A.member])).toBe(403);
    // Once that person maintains core, so may the agent.
    await ok(o(), "PUT", on(core, A.member), as("person"), {
      role: "maintainer",
    });
    expect(await under([A.member])).toBe(200);
    // A grant without administration: write on every repository makes it no maintainer.
    await deliver(o(), { kind: "account", id: A.orgAgent }, [
      grantEvent(3, A.orgAgent, 1, {
        ...ORG_AGENT_GRANT,
        scopes: { contents: "write", metadata: "read" },
      }),
    ]);
    const narrowed = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: principal("orgAgent", 1),
    });
    const r = await env.TenantDomain.getByName(o()).fetch(
      "https://tenant.local" + on(core, A.member),
      { method: "PUT", headers: { Authorization: "Bearer " + narrowed } },
    );
    expect(r.status).toBe(403);
    await r.text();
  });

  it("reads a team member from before roles as a member (0022)", async () => {
    const core = await team("core");
    const teamId = Number(core.split("/").at(-1));
    await runInDurableObject(
      env.TenantDomain.getByName(o()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        // team_members as it stood before 0022: no role, 0016's triggers on it.
        for (const name of ["ai", "ad", "au"])
          sql.exec("DROP TRIGGER audit_team_members_" + name);
        sql.exec("ALTER TABLE team_members DROP COLUMN role");
        sql.exec(
          "CREATE TRIGGER audit_team_members_ai AFTER INSERT ON team_members BEGIN " +
            "INSERT INTO audit_entry VALUES ('team-member', 'account', new.account_id, 'team', new.team_id, NULL, " +
            "json_object('member', json('true'))); END",
        );
        sql.exec(
          "CREATE TRIGGER audit_team_members_ad AFTER DELETE ON team_members BEGIN " +
            "INSERT INTO audit_entry VALUES ('team-member', 'account', old.account_id, 'team', old.team_id, " +
            "json_object('member', json('true')), NULL); END",
        );
        seeded(state, () => {
          sql.exec(
            "INSERT INTO team_members (team_id, account_id) VALUES (?, ?)",
            teamId,
            A.member,
          );
        });
        sql.exec(TEAM_MAINTAINERS);
      },
    );
    expect(await ok(o(), "GET", core + "/members", as("person"))).toEqual({
      accountIds: [A.member],
      members: [{ accountId: A.member, role: "member" }],
      next: null,
    });
    // A member, so not one who manages the team; made a maintainer, they are.
    expect(await status("PUT", on(core, A.person), as("member"))).toBe(403);
    await ok(o(), "PUT", on(core, A.member), as("person"), {
      role: "maintainer",
    });
    expect(await status("PUT", on(core, A.person), as("member"))).toBe(200);
  });
});

describe("whom a run held for approval tells", () => {
  beforeEach(buildWorld);

  const approvers = (o: string, query: string): Promise<unknown> =>
    ok(o, "GET", "/reach/approvers?" + query, repoSvc("authorize"));
  /** A role here as an accepted invitation leaves it. */
  const give = (
    accountId: number,
    role: Reach.Role,
    paths: readonly string[] | null,
  ) =>
    runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (_: TenantDomain, state) => {
        seeded(state, () => {
          ReachSql.putAccess(state.storage.sql, REPOS.orgRepo, accountId, {
            role,
            refs: null,
            paths,
          });
        });
      },
    );

  it("a person's repository: its owner", async () => {
    const repo = "repoId=" + String(REPOS.personRepo);
    expect(await approvers(tenantName("person"), repo)).toEqual({
      ids: [A.person],
    });
    expect(
      await approvers(
        tenantName("person"),
        repo + "&except=" + String(A.person),
      ),
    ).toEqual({ ids: [] });
  });

  it("an organization's: its owners and the people with admin, directly or by a team, never the organization, an agent, a writer or an admin held to some paths", async () => {
    const o = tenantName("org");
    const repo = "repoId=" + String(REPOS.orgRepo);
    expect(await approvers(o, repo)).toEqual({ ids: [A.person] });
    await give(A.orgAgent, "admin", null);
    await give(A.stranger, "write", null);
    expect(await approvers(o, repo)).toEqual({ ids: [A.person] });
    await give(A.stranger, "admin", ["docs/"]);
    expect(await approvers(o, repo)).toEqual({ ids: [A.person] });
    await give(A.stranger, "admin", null);
    expect(await approvers(o, repo)).toEqual({ ids: [A.person, A.stranger] });
    const core = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(core), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_: TenantDomain, state) => {
        seeded(state, () => {
          state.storage.sql.exec(
            "INSERT INTO team_grants (repo_id, team_id, role) VALUES (?, ?, 'admin')",
            REPOS.orgRepo,
            Number(teamId),
          );
        });
      },
    );
    expect(await approvers(o, repo + "&except=" + String(A.stranger))).toEqual({
      ids: [A.person, A.member],
    });
  });
});

describe("roles for an Inbox's settle", () => {
  beforeEach(buildWorld);

  // The Inbox's lists name a repository only where this says its owner reads it, so a public one
  // must count for someone with no role there.
  it("counts a public repository as read by anyone, and a private one only by a role", async () => {
    const read = (
      tenant: "person" | "org",
      repoId: number,
      accounts: readonly number[],
    ): Promise<unknown> =>
      ok(tenantName(tenant), "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [repoId],
        accounts,
      });
    const strangers = [A.stranger, A.orgAgent];
    expect(await read("person", REPOS.personRepo, strangers)).toEqual({
      roles: strangers.map((accountId) => ({
        repoId: REPOS.personRepo,
        accountId,
        role: "read",
      })),
    });
    expect(await read("org", REPOS.orgRepo, [A.stranger])).toEqual({
      roles: [],
    });
  });

  // What a page of notifications adds for each repository it names (inbox/readable-ops.ts).
  it("reads few rows for each repository a list asks about", async () => {
    const rows = async (accountId: number): Promise<number> =>
      runInDurableObject(
        env.TenantDomain.getByName(tenantName("org")),
        (tenant: TenantDomain) => {
          const context = tenant.initContext();
          if (context === undefined) throw new Error("no Tenant");
          const cursors: ReturnType<SqlStorage["exec"]>[] = [];
          const exec = context.sql.exec.bind(context.sql);
          Object.defineProperty(context.sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            },
          });
          ReachOps.roles(context, [REPOS.orgRepo], [accountId]);
          Reflect.deleteProperty(context.sql, "exec");
          return cursors.reduce((n, c) => n + c.rowsRead, 0);
        },
      );
    const read = {
      owner: await rows(A.person),
      member: await rows(A.member),
      agent: await rows(A.orgAgent),
    };
    console.log("roles, rows a repository: " + JSON.stringify(read));
    expect(Math.max(...Object.values(read))).toBeLessThanOrEqual(20);
  });

  it("never answers a retired agent assignable or asked", async () => {
    const o = tenantName("org");
    await ok(
      o,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    const asked = (only: "assignable" | "people"): Promise<unknown> =>
      ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.person, A.orgAgent],
        [only]: true,
      });
    const roles = (ids: readonly number[]) => ({
      roles: ids.map((accountId) => ({
        repoId: REPOS.orgRepo,
        accountId,
        role: "admin",
      })),
    });
    const listed = (): Promise<unknown> =>
      ok(
        o,
        "GET",
        "/reach/assignable?repoId=" + String(REPOS.orgRepo),
        as("member"),
      );
    expect(await asked("assignable")).toEqual(roles([A.person, A.orgAgent]));
    expect(Reflect.get(Object(await listed()), "ids")).toContain(A.orgAgent);
    await deliver(o, { kind: "account", id: A.orgAgent }, [
      { type: "account/retired", seq: 3, at: 0, accountId: A.orgAgent },
    ]);
    expect(await asked("assignable")).toEqual(roles([A.person]));
    expect(await asked("people")).toEqual(roles([A.person]));
    // Nor is it among those offered, where it would take a place from one at work.
    expect(await listed()).toEqual({ ids: [A.person, A.member], more: false });
    // Its role is still what it held, for history: only being named for work is refused.
    expect(
      await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.orgAgent],
      }),
    ).toEqual(roles([A.orgAgent]));
  });

  it("answers an agent's role as judged, when asked: no more than its person's, and none with no person in its chain", async () => {
    const o = tenantName("org");
    await ok(
      o,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    const asked = async (chain: readonly number[], judged = true) => {
      const { roles } = (await ok(
        o,
        "POST",
        "/reach/roles",
        repoSvc("authorize"),
        {
          repos: [REPOS.orgRepo],
          accounts: [A.orgAgent],
          chains: [{ accountId: A.orgAgent, chain }],
          judged,
        },
      )) as Reach.RolesAnswer;
      return roles.map((role) => role.role);
    };
    // Its own grant, unless judged; then the lowest over it and its chain.
    expect(await asked([A.member], false)).toEqual(["admin"]);
    expect(await asked([A.person])).toEqual(["admin"]);
    expect(await asked([A.member])).toEqual(["read"]);
    expect(await asked([A.stranger])).toEqual([]);
    expect(await asked([])).toEqual([]);
  });

  it("puts an organization's agent on a repository's Agents page while everyone up its chain has a role there", async () => {
    const o = tenantName("org");
    await ok(
      o,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    // Another of the organization's agents, with the same grant, made it.
    const LEAD = 2 ** 40 + 3;
    const sql = (q: string, ...args: (number | string | null)[]) =>
      runInDurableObject(
        env.TenantDomain.getByName(o),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            state.storage.sql.exec(q, ...args);
          });
        },
      );
    const copy = async (table: string, key: string): Promise<void> => {
      const cols = await runInDurableObject(
        env.TenantDomain.getByName(o),
        (_: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ name: string }>(
              "SELECT name FROM pragma_table_info(?)",
              table,
            )
            .toArray()
            .map((c) => c.name),
      );
      const picked = cols.map((c) =>
        c === key ? "?" : c === "login" ? "login || '-lead'" : c,
      );
      await sql(
        "INSERT INTO " +
          table +
          " (" +
          cols.join(", ") +
          ") SELECT " +
          picked.join(", ") +
          " FROM " +
          table +
          " WHERE " +
          key +
          " = ?",
        LEAD,
        A.orgAgent,
      );
    };
    await copy("accounts", "account_id");
    await copy("agent_grants", "account_id");
    await sql(
      "UPDATE accounts SET chain = ? WHERE account_id = ?",
      JSON.stringify([A.person]),
      LEAD,
    );
    const shown = async (root: number | null): Promise<unknown> => {
      await sql(
        "UPDATE accounts SET chain = ? WHERE account_id = ?",
        root === null ? null : JSON.stringify([LEAD, root]),
        A.orgAgent,
      );
      return Reflect.get(
        Object(
          await ok(
            o,
            "GET",
            "/directory/repos/" +
              String(REPOS.orgRepo) +
              "/agents?ids=" +
              String(A.orgAgent),
            repoSvc("shown"),
          ),
        ),
        "agents",
      );
    };
    expect(await shown(A.person)).toEqual([A.orgAgent]);
    expect(await shown(A.member)).toEqual([A.orgAgent]);
    // Its person has no role there: it goes with them.
    expect(await shown(A.stranger)).toEqual([]);
    // Nothing known of its chain: its own role, as before.
    expect(await shown(null)).toEqual([A.orgAgent]);
  });

  it("answers only the assignable pairs when asked: no organization, a reader from outside not, a writer so", async () => {
    // Agents hold their owner's repositories by explicit grants (A-339).
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    const o = tenantName("org");
    const assignable = (): Promise<unknown> =>
      ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.person, A.member, A.stranger, A.org, A.orgAgent],
        assignable: true,
      });
    const at = (accountId: number, role: Reach.Role) => ({
      repoId: REPOS.orgRepo,
      accountId,
      role,
    });
    expect(await assignable()).toEqual({
      roles: [
        at(A.person, "admin"),
        at(A.member, "read"),
        at(A.orgAgent, "admin"),
      ],
    });
    // An outside collaborator who only reads isn't assigned work; given write, they are.
    const grant = (role: string) =>
      runInDurableObject(
        env.TenantDomain.getByName(o),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            state.storage.sql.exec(
              "INSERT OR REPLACE INTO access (repo_id, account_id, role, refs, paths) VALUES (?, ?, ?, NULL, NULL)",
              REPOS.orgRepo,
              A.stranger,
              role,
            );
          });
        },
      );
    await grant("read");
    expect(await assignable()).toEqual({
      roles: [
        at(A.person, "admin"),
        at(A.member, "read"),
        at(A.orgAgent, "admin"),
      ],
    });
    // Asked a decision, a reader is enough; an organization never is.
    expect(
      await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.person, A.member, A.stranger, A.org, A.orgAgent],
        people: true,
      }),
    ).toEqual({
      roles: [
        at(A.person, "admin"),
        at(A.member, "read"),
        at(A.stranger, "read"),
        at(A.orgAgent, "admin"),
      ],
    });
    // Asked to review, the role read gives is enough; with no role there's none to find.
    const reviewers = (): Promise<unknown> =>
      ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.stranger, A.org],
        people: true,
        granted: true,
      });
    expect(await reviewers()).toEqual({ roles: [at(A.stranger, "read")] });
    await grant("write");
    expect(await assignable()).toEqual({
      roles: [
        at(A.person, "admin"),
        at(A.member, "read"),
        at(A.stranger, "write"),
        at(A.orgAgent, "admin"),
      ],
    });
    expect(
      (
        await call(o, "POST", "/reach/roles", repoSvc("authorize"), {
          repos: [REPOS.orgRepo],
          accounts: [A.person],
          assignable: "yes",
        })
      ).status,
    ).toBe(400);
    // With limits, the branches a direct grant keeps writes to; nothing where the org gives write.
    const narrow = (id: number) =>
      runInDurableObject(
        env.TenantDomain.getByName(o),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            state.storage.sql.exec(
              "INSERT OR REPLACE INTO access (repo_id, account_id, role, refs, paths) VALUES (?, ?, 'write', ?, NULL)",
              REPOS.orgRepo,
              id,
              JSON.stringify(["refs/heads/bot/**"]),
            );
          });
        },
      );
    await narrow(A.stranger);
    await narrow(A.person);
    expect(
      await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.person, A.stranger],
        limits: true,
      }),
    ).toEqual({
      roles: [
        { ...at(A.person, "admin"), refs: null, paths: null },
        {
          ...at(A.stranger, "write"),
          refs: ["refs/heads/bot/**"],
          paths: null,
        },
      ],
    });
  });

  it("answers each pair's role in one call, leaves out the rest, and refuses past its bound", async () => {
    // Agents hold their owner's repositories by explicit grants (A-339).
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    const o = tenantName("org");
    expect(
      await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo, 999],
        accounts: [A.person, A.member, A.stranger, A.orgAgent],
      }),
    ).toEqual({
      roles: [
        { repoId: REPOS.orgRepo, accountId: A.person, role: "admin" },
        { repoId: REPOS.orgRepo, accountId: A.member, role: "read" },
        { repoId: REPOS.orgRepo, accountId: A.orgAgent, role: "admin" },
      ],
    });
    const many = await call(o, "POST", "/reach/roles", repoSvc("authorize"), {
      repos: [REPOS.orgRepo],
      accounts: Array.from({ length: 65 }, (_, i) => i + 1),
    });
    expect(many.status).toBe(422);
    expect(await many.json()).toMatchObject({ type: "too-many-pairs" });
  });
});

describe("an agent reading an org's people (#64)", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");
  const grantOf = (home: string, accountId: number, grant: object) =>
    runInDurableObject(
      env.TenantDomain.getByName(home),
      (_i: TenantDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE agent_grants SET limits = ? WHERE account_id = ?",
            JSON.stringify(grant),
            accountId,
          )
          .toArray();
      },
    );
  /** Not a member by a row of its own, whether or not the world made it one. */
  const notAMember = async (id: number) => {
    const res = await call(
      t(),
      "DELETE",
      "/reach/members/" + String(id),
      as("person"),
    );
    expect([204, 404]).toContain(res.status);
    await res.text();
  };
  /** What a caller is answered, whole: an outsider's must be the same, byte for byte. */
  const answer = async (caller: Caller) => {
    const members = await call(t(), "GET", "/reach/members", caller);
    const which = await call(t(), "POST", "/reach/members/which", caller, {
      ids: [A.person],
    });
    return {
      members: [members.status, await members.text()],
      which: [which.status, await which.text()],
    };
  };
  const reads = { scopes: { metadata: "read" }, repos: "all" } as const;

  it("lets the org's own agent read as a member does, with no member row of its own", async () => {
    // Its grant reads every repository; the org owns it. Whoever made it needn't still be here.
    await notAMember(A.orgAgent);
    await ok(t(), "GET", "/reach/members", as("orgAgent"));
    expect(
      await ok(t(), "POST", "/reach/members/which", as("orgAgent"), {
        ids: [A.person, A.orgAgent],
      }),
    ).toEqual({ members: [A.person], owners: [A.person], caller: "member" });
    // It reads a member's view: owner-only reads stay an owner's.
    const change = await call(
      t(),
      "PUT",
      "/reach/members/" + String(A.member),
      as("orgAgent"),
      { role: "owner" },
    );
    expect(change.status).toBe(403);
    await change.text();
  });

  it("answers an agent outside exactly as a stranger: narrowed, its person gone, or retired", async () => {
    await notAMember(A.orgAgent);
    await notAMember(A.agent);
    const stranger = await answer(as("stranger"));
    expect(stranger.members[0]).toBe(404);
    // A grant narrowed to some repositories doesn't read who's here.
    await grantOf(t(), A.orgAgent, {
      ...ORG_AGENT_GRANT,
      repos: [REPOS.orgRepo],
    });
    expect(await answer(as("orgAgent"))).toEqual(stranger);
    // Retired or revoked: its home holds a grant of nothing.
    await grantOf(t(), A.orgAgent, {
      ...ORG_AGENT_GRANT,
      repos: [],
      scopes: {},
    });
    expect(await answer(as("orgAgent"))).toEqual(stranger);
    // A member's agent reads while its person is a member, and not once they've left.
    await grantOf(tenantName("person"), A.agent, { ...AGENT_GRANT, ...reads });
    expect((await answer(as("agent"))).members[0]).toBe(200);
    // The person leaves: another owner first, as an org keeps one.
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await ok(t(), "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "owner",
    });
    await ok(t(), "DELETE", "/reach/members/" + String(A.person), as("member"));
    expect(await answer(as("agent"))).toEqual(stranger);
  });
});

describe("roles for api's reach read", () => {
  beforeEach(buildWorld);

  /** S(api, reach) on `viewer`'s own seal, as api's reach read signs it. */
  async function seen(viewer: Principal): Promise<unknown> {
    const key = KEYS["api"];
    if (key === undefined) throw new Error("no test key for api");
    const seal = await testSeal({
      iss: "api",
      key,
      sub: {
        kind: "service",
        purpose: "reach",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: viewer,
        }),
      },
    });
    const res = await env.TenantDomain.getByName(tenantName("org")).fetch(
      "https://tenant.local/reach/roles",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repos: [REPOS.orgRepo],
          accounts: [A.orgAgent, A.person, A.member],
        }),
      },
    );
    expect(res.status).toBe(200);
    return res.json();
  }

  it("bounds an agent viewer by its chain: a reader in it sees only its own role, as read", async () => {
    // Agents hold their owner's repositories by explicit grants (A-339).
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    expect(await seen(principal("orgAgent"))).toEqual({
      roles: [
        { repoId: REPOS.orgRepo, accountId: A.orgAgent, role: "admin" },
        { repoId: REPOS.orgRepo, accountId: A.person, role: "admin" },
        { repoId: REPOS.orgRepo, accountId: A.member, role: "read" },
      ],
    });
    expect(await seen({ ...principal("orgAgent"), chain: [A.member] })).toEqual(
      {
        roles: [{ repoId: REPOS.orgRepo, accountId: A.orgAgent, role: "read" }],
      },
    );
  });
});

describe.each(["api", "web"] as const)("a comment box's %s read", (iss) => {
  beforeEach(buildWorld);

  const mentioned = (
    owner: Account,
    repoId: number,
    agentId: number,
    viewer: Account,
    chain: readonly number[] = [A.person],
  ): Promise<unknown> =>
    ok(
      tenantName(owner),
      "GET",
      "/reach/mentioned?repoId=" +
        String(repoId) +
        "&agentId=" +
        String(agentId) +
        "&chain=" +
        chain.join(","),
      { kind: "service", iss, purpose: "reach", for: null, on: viewer },
    );

  it("says an agent works on a public repository only by a role it was given, not by its openness", async () => {
    // personRepo is public: the stranger reads it, and no agent works there until it's let in.
    const other = A.orgAgent;
    const made = A.agent + 900;
    for (const id of [other, made])
      expect(
        await mentioned("person", REPOS.personRepo, id, "stranger"),
        String(id),
      ).toEqual({ reads: true, works: false, writes: false });
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    // Two words, and never its role, even to someone who only reads.
    expect(
      await mentioned("person", REPOS.personRepo, A.agent, "stranger"),
    ).toEqual({ reads: true, works: true, writes: false });
  });

  it("tells a reader of a private repository of an agent there, and an outsider nothing", async () => {
    const at = (viewer: Account): Promise<unknown> =>
      mentioned("org", REPOS.orgRepo, A.orgAgent, viewer);
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    expect(await at("member")).toEqual({
      reads: true,
      works: true,
      writes: false,
    });
    expect(await at("person")).toEqual({
      reads: true,
      works: true,
      writes: true,
    });
    expect(await at("stranger")).toEqual({
      reads: false,
      works: false,
      writes: false,
    });
  });

  it("knows an agent another agent made by the chain its Account gives", async () => {
    const by = (chain: readonly number[]): Promise<unknown> =>
      mentioned("person", REPOS.personRepo, A.agent + 900, "stranger", chain);
    const made = [A.agent, A.person];
    expect(await by(made)).toEqual({
      reads: true,
      works: false,
      writes: false,
    });
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    // It works where its maker does; by its person alone, nowhere until it's let in.
    expect(await by(made)).toEqual({ reads: true, works: true, writes: false });
    expect(await by([A.person])).toEqual({
      reads: true,
      works: false,
      writes: false,
    });
  });

  it("is a front's on a viewer's seal, never a principal's own", async () => {
    const res = await call(
      tenantName("org"),
      "GET",
      "/reach/mentioned?repoId=" +
        String(REPOS.orgRepo) +
        "&agentId=" +
        String(A.orgAgent) +
        "&chain=",
      as("person"),
    );
    expect(res.status).toBe(401);
  });
});

describe("an ownerless organization", () => {
  beforeEach(buildWorld);

  it("is constructed only when the body says so, with no members, and refuses a person's owner call", async () => {
    const t = tenantName("newOrg");
    await ok(t, "DELETE", "/", auth("delete"));
    const unsaid = await call(t, "POST", "/", auth("construct"), {
      tenantId: A.newOrg,
      kind: "Organization",
      firstOwner: null,
    });
    expect(unsaid.status).toBe(422);
    const both = await call(t, "POST", "/", auth("construct"), {
      tenantId: A.newOrg,
      kind: "Organization",
      firstOwner: A.person,
      ownerless: true,
    });
    expect(both.status).toBe(422);
    await ok(t, "POST", "/", auth("construct"), {
      tenantId: A.newOrg,
      kind: "Organization",
      firstOwner: null,
      ownerless: true,
    });
    expect(
      await ok(t, "POST", "/reach/members/which", auth("members"), {
        ids: [A.person],
      }),
    ).toEqual({ members: [], owners: [], caller: null });
    const add = await call(
      t,
      "PUT",
      "/reach/members/" + String(A.member),
      as("person"),
      { role: "owner" },
    );
    // No one is inside: a person's owner call is an outsider's, told nothing (404), as at any org.
    expect(add.status).toBe(404);
  });

  it("isn't a person's", async () => {
    const t = tenantName("stranger");
    await ok(t, "DELETE", "/", auth("delete"));
    const res = await call(t, "POST", "/", auth("construct"), {
      tenantId: A.stranger,
      kind: "User",
      firstOwner: null,
      ownerless: true,
    });
    expect(res.status).toBe(422);
  });
});

describe("sources: what a home reads, told by each Tenant in order", () => {
  beforeEach(async () => {
    await buildWorld();
    // stranger's home: the world builds only person's and org's.
    await ok(tenantName("stranger"), "POST", "/", auth("construct"), {
      tenantId: A.stranger,
      kind: "User",
      firstOwner: null,
    });
  });

  const org = (): string => tenantName("org");
  const home = (): string => tenantName("stranger");
  const views: Caller = {
    kind: "service",
    iss: "repo",
    purpose: "views",
    for: null,
  };

  /** The org's queued deliveries, run now. */
  async function drainOrg(): Promise<void> {
    await runInDurableObject(
      env.TenantDomain.getByName(org()),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
  }

  const sources = (): Promise<unknown> =>
    ok(home(), "GET", "/views/sources", as("stranger"));

  it("makes a new org a source at its first owner's home as it's constructed, with no queue to run", async () => {
    // buildWorld constructed the org with the person as its first owner.
    const at = await ok(
      tenantName("person"),
      "GET",
      "/views/sources",
      as("person"),
    );
    expect(at).toMatchObject({
      sources: [{ sourceId: A.org, role: "owner" }],
      total: 1,
    });
  });

  it("makes an org a source at its new member's home, with the role, and signs it after a miss", async () => {
    await ok(org(), "POST", "/reach/invitations/1/accept", as("stranger"));
    // No drain: the acceptance delivered it before it answered.
    expect(await sources()).toEqual({
      sources: [{ sourceId: A.org, role: "member", sig: null, epoch: 0 }],
      total: 1,
    });
    await ok(home(), "PUT", "/views/sources/" + String(A.org), as("stranger"), {
      sig: "s1",
      epoch: 4,
    });
    expect(await sources()).toEqual({
      sources: [{ sourceId: A.org, role: "member", sig: "s1", epoch: 4 }],
      total: 1,
    });
    // A role change clears what it signed: the next read asks the org again.
    await ok(
      org(),
      "PUT",
      "/reach/members/" + String(A.stranger),
      as("person"),
      { role: "owner" },
    );
    // No drain: the role change delivered it before it answered.
    expect(await sources()).toEqual({
      sources: [{ sourceId: A.org, role: "owner", sig: null, epoch: 0 }],
      total: 1,
    });
    expect(
      (
        await call(home(), "PUT", "/views/sources/999", as("stranger"), {
          sig: "s",
          epoch: 0,
        })
      ).status,
    ).toBe(404);
  });

  it("tells the home of a removal before the removal answers", async () => {
    await ok(org(), "POST", "/reach/invitations/1/accept", as("stranger"));
    await drainOrg();
    await ok(
      org(),
      "DELETE",
      "/reach/members/" + String(A.stranger),
      as("person"),
    );
    // No drain: the removal delivered it itself.
    expect(await sources()).toEqual({ sources: [], total: 0 });
  });

  it("tells the home of a withdrawn grant before the withdrawal answers", async () => {
    await grantByInvitation(org(), REPOS.orgRepo, "stranger", { role: "read" });
    await drainOrg();
    expect(await sources()).toMatchObject({ total: 1 });
    await ok(
      org(),
      "DELETE",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.stranger),
      as("person"),
    );
    // No drain: the withdrawal delivered it itself (main's hideRemoved).
    expect(await sources()).toEqual({ sources: [], total: 0 });
  });

  it("makes a direct grant a source with no role, until the last grant goes", async () => {
    const access =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.stranger);
    await grantByInvitation(org(), REPOS.orgRepo, "stranger", {
      role: "read",
    });
    await drainOrg();
    expect(await sources()).toEqual({
      sources: [{ sourceId: A.org, role: null, sig: null, epoch: 0 }],
      total: 1,
    });
    await ok(org(), "DELETE", access, as("person"));
    await drainOrg();
    expect(await sources()).toEqual({ sources: [], total: 0 });
  });

  it("applies a sender's items once each, in order, and asks for what it missed", async () => {
    const item = (role: "owner" | "member") => ({
      kind: "source" as const,
      accountId: A.stranger,
      role,
    });
    expect(
      await ok(home(), "POST", "/views/receive", views, {
        from: 77,
        first: 2,
        items: [item("member")],
      }),
    ).toEqual({ resendFrom: 1 });
    expect(
      await ok(home(), "POST", "/views/receive", views, {
        from: 77,
        first: 1,
        items: [item("member"), item("owner")],
      }),
    ).toEqual({ applied: 2 });
    // A resend of what's applied changes nothing.
    expect(
      await ok(home(), "POST", "/views/receive", views, {
        from: 77,
        first: 1,
        items: [item("member")],
      }),
    ).toEqual({ applied: 2 });
    expect(await sources()).toEqual({
      sources: [{ sourceId: 77, role: "owner", sig: null, epoch: 0 }],
      total: 1,
    });
    // Only repo's views claim delivers.
    expect(
      (
        await call(home(), "POST", "/views/receive", as("stranger"), {
          from: 77,
          first: 3,
          items: [],
        })
      ).status,
    ).toBe(401);
  });

  it("unsources an outside collaborator at their home when the repository they held is purged", async () => {
    await grantByInvitation(org(), REPOS.orgRepo, "stranger", { role: "read" });
    await drainOrg();
    expect(await sources()).toMatchObject({
      sources: [{ sourceId: A.org, role: null }],
      total: 1,
    });
    // The repository is purged: its grant goes with it, and with that the stranger's only standing.
    await deliver(org(), { kind: "repo", id: REPOS.orgRepo }, [
      {
        type: "repo/removed",
        seq: 2,
        at: 0,
        repoId: REPOS.orgRepo,
        why: "repository-purged",
        cause: null,
      },
    ]);
    await drainOrg();
    expect(await sources()).toEqual({ sources: [], total: 0 });
  });

  it("shows an agent's received invitations at its home to its person, and to no one else", async () => {
    // The agent as the directory has it: person's, from its id block and its row.
    await applyDirectory(env.directory);
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
      )
      .bind(A.agent, A.person)
      .run();
    const made = await ok(org(), "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.agent,
      role: "read",
      refs: null,
      paths: null,
    });
    const inviteId = Number(Reflect.get(Object(made), "inviteId"));
    await drainOrg();
    const path = "/views/invitations?accountId=" + String(A.agent);
    expect(
      await ok(tenantName("person"), "GET", path, as("person")),
    ).toMatchObject({
      invitations: [{ tenantId: A.org, inviteId, inviteeId: A.agent }],
    });
    // The person's own list holds it too, with its invitee: they answer for it. A stranger can't
    // read the agent's.
    expect(
      await ok(tenantName("person"), "GET", "/views/invitations", as("person")),
    ).toMatchObject({
      invitations: [{ tenantId: A.org, inviteId, inviteeId: A.agent }],
    });
    const stranger = await call(
      tenantName("person"),
      "GET",
      path,
      as("stranger"),
    );
    expect(stranger.status).toBe(404);
    await stranger.text();
  });

  it("tells an invitation in the Inbox of whoever answers it: the invitee, or an agent's person", async () => {
    await applyDirectory(env.directory);
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    const inbox = (id: number) => env.InboxDomain.getByName("i" + String(id));
    const inboxCall = async (
      id: number,
      method: string,
      path: string,
      caller: Caller,
      body: unknown = null,
    ): Promise<unknown> => {
      const seal = await sealFor(caller);
      const res = await inbox(id).fetch("https://inbox.local" + path, {
        method,
        headers: {
          ...(seal === null ? {} : { Authorization: "Bearer " + seal }),
          ...(body === null ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      if (res.status >= 300)
        throw new Error(path + " → " + String(res.status) + " " + text);
      return text === "" ? null : JSON.parse(text);
    };
    for (const id of [A.stranger, A.person])
      await inboxCall(id, "POST", "/", auth("construct"), { accountId: id });
    const invite = (inviteeId: number) =>
      ok(org(), "POST", "/reach/invitations", as("person"), {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId,
        role: "read",
        refs: null,
        paths: null,
      });
    await invite(A.stranger);
    await invite(A.agent);
    // To the org too, as its People page invites: the world's invitation declined, and stranger
    // invited again.
    await ok(org(), "DELETE", "/reach/invitations/1", as("stranger"));
    await ok(
      org(),
      "PUT",
      "/reach/members/" + String(A.stranger),
      as("person"),
      { role: "member" },
    );
    // The notices wait behind what else the invitations queued.
    for (let i = 0; i < 4; i += 1) await drainOrg();
    // Each Inbox holds the line: a repository's as a slot, to settle on its own queue
    // (inbox-domain.test.ts settles one); an organization's, with no repository, as its own thread.
    const held = async (id: number): Promise<string[][]> =>
      runInDurableObject(
        inbox(id),
        async (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ reason: string; title: string }>(
              "SELECT reason, subject ->> 'title' AS title FROM slots UNION ALL " +
                "SELECT reason, subject ->> 'title' AS title FROM threads ORDER BY title",
            )
            .toArray()
            .map((r) => [r.reason, r.title]),
      );
    expect(await held(A.stranger)).toEqual([
      ["invitation", "Invitation to join octo-org"],
      ["invitation", "Invitation to join octo-org/vault"],
    ]);
    // The agent's goes to its person, named for the agent.
    expect(await held(A.person)).toEqual([
      ["invitation", "Invitation for your agent to join octo-org/vault"],
    ]);
  });

  it("tells another owner's agent's home of an invitation, its home read from the directory", async () => {
    // person's agent, which org's Tenant holds no row for: its owner from the directory's id blocks.
    await applyDirectory(env.directory);
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    const made = await ok(org(), "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.agent,
      role: "write",
      refs: null,
      paths: null,
    });
    const inviteId = Number(Reflect.get(Object(made), "inviteId"));
    await drainOrg();
    expect(
      await ok(tenantName("person"), "GET", "/views/invitations", as("agent")),
    ).toMatchObject({
      invitations: [
        {
          tenantId: A.org,
          inviteId,
          kind: "repo",
          repoId: REPOS.orgRepo,
          inviteeId: A.agent,
          role: "write",
        },
      ],
    });
  });

  describe("an org's agent invited elsewhere: the org's owners answer for it", () => {
    const lab = 510;

    /** stranger's repository, and an invitation there for org's agent, its owner in the directory. */
    async function invited(): Promise<number> {
      await applyDirectory(env.directory);
      await env.directory.batch([
        env.directory
          .prepare(
            "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'octo-org', 'octo-org', 'Organization', 1)",
          )
          .bind(A.org),
        env.directory
          .prepare(
            "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
          )
          .bind(A.orgAgent, A.org),
        env.directory
          .prepare(
            "INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)",
          )
          .bind(blockOf(A.orgAgent), A.org),
      ]);
      await deliver(home(), { kind: "account", id: A.stranger }, [
        created("stranger", "User", null),
      ]);
      await deliver(home(), { kind: "repo", id: lab }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId: lab,
          name: "lab",
          ownerId: A.stranger,
          visibility: "private",
        },
      ]);
      const made = await ok(
        home(),
        "POST",
        "/reach/invitations",
        as("stranger"),
        {
          kind: "repo",
          repoId: lab,
          inviteeId: A.orgAgent,
          role: "write",
          refs: null,
          paths: null,
        },
      );
      return Number(Reflect.get(Object(made), "inviteId"));
    }

    it("lists it to an owner of the org as answerable, and not to a member", async () => {
      const inviteId = await invited();
      expect(
        await ok(home(), "GET", "/reach/invitations", as("person")),
      ).toEqual({
        invitations: [
          expect.objectContaining({
            inviteId,
            inviteeId: A.orgAgent,
            answerable: true,
          }),
        ],
        more: false,
        omitted: false,
        administers: false,
      });
      expect(
        await ok(home(), "GET", "/reach/invitations", as("member")),
      ).toEqual({
        invitations: [],
        more: false,
        omitted: false,
        administers: false,
      });
      // The inviter sees it as the Tenant's owner, and doesn't answer for the agent.
      expect(
        await ok(home(), "GET", "/reach/invitations", as("stranger")),
      ).toMatchObject({
        invitations: [{ inviteId, answerable: false }],
      });
    });

    it("lets an owner of the org accept for it, and refuses a member", async () => {
      const inviteId = await invited();
      const path = "/reach/invitations/" + String(inviteId);
      const refused = await call(
        home(),
        "POST",
        path + "/accept",
        as("member"),
      );
      expect(refused.status).toBe(403);
      await ok(home(), "POST", path + "/accept", as("person"));
      // The grant is the agent's.
      const roles = await runInDurableObject(
        env.TenantDomain.getByName(home()),
        (_: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ role: string }>(
              "SELECT role FROM access WHERE repo_id = ? AND account_id = ?",
              lab,
              A.orgAgent,
            )
            .toArray()
            .map((r) => r.role),
      );
      expect(roles).toEqual(["write"]);
    });

    it("reads an owning org whose Tenant is gone as not owned, and says some may be missing", async () => {
      const inviteId = await invited();
      await ok(org(), "DELETE", "/", auth("delete"));
      expect(
        await ok(home(), "GET", "/reach/invitations", as("person")),
      ).toEqual({
        invitations: [],
        more: false,
        omitted: true,
        administers: false,
      });
      // The inviter still reads its list, the agent's row not answerable by it.
      expect(
        await ok(home(), "GET", "/reach/invitations", as("stranger")),
      ).toMatchObject({
        invitations: [{ inviteId, answerable: false }],
        omitted: true,
      });
      const refused = await call(
        home(),
        "POST",
        "/reach/invitations/" + String(inviteId) + "/accept",
        as("person"),
      );
      expect(refused.status).toBe(403);
    });

    it("answers for no retired agent", async () => {
      const inviteId = await invited();
      await env.directory
        .prepare("UPDATE agents SET retired_at = 1 WHERE id = ?")
        .bind(A.orgAgent)
        .run();
      expect(
        await ok(home(), "GET", "/reach/invitations", as("person")),
      ).toEqual({
        invitations: [],
        more: false,
        omitted: false,
        administers: false,
      });
      const refused = await call(
        home(),
        "POST",
        "/reach/invitations/" + String(inviteId) + "/accept",
        as("person"),
      );
      expect(refused.status).toBe(403);
    });

    it("lets an owner of the org decline for it", async () => {
      const inviteId = await invited();
      await ok(
        home(),
        "DELETE",
        "/reach/invitations/" + String(inviteId),
        as("person"),
      );
      expect(
        await ok(home(), "GET", "/reach/invitations", as("stranger")),
      ).toMatchObject({ invitations: [] });
    });
  });

  it("lists a person's repositories at their home: every one to them and their agents, what a viewer can see and the public ones elsewhere to anyone else", async () => {
    const at = tenantName("person");
    // A private repository of the person's, and a direct grant at org's (told to their home).
    await deliver(at, { kind: "repo", id: 509 }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId: 509,
        name: "diary",
        ownerId: A.person,
        visibility: "private",
      },
    ]);
    await ok(
      org(),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.person),
      as("person"),
      { role: "write" },
    );
    await drainOrg();
    const repos = (who: Account): Promise<unknown> =>
      ok(at, "GET", "/views/repos?accountId=" + String(A.person), as(who));
    const kiosk = {
      repoId: REPOS.personRepo,
      tenantId: A.person,
      role: "admin",
      effective: true,
    };
    const whole = {
      repos: [
        kiosk,
        {
          repoId: REPOS.orgRepo,
          tenantId: A.org,
          role: "write",
          effective: false,
        },
        { repoId: 509, tenantId: A.person, role: "admin", effective: true },
      ],
      next: null,
    };
    expect(await repos("person")).toEqual(whole);
    expect(await repos("agent")).toEqual(whole);
    // The person on a token narrowed to kiosk: only kiosk (main's tokenHandles).
    const narrowed = await env.TenantDomain.getByName(at).fetch(
      "https://tenant.local/views/repos?accountId=" + String(A.person),
      {
        headers: {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: {
                ...principal("person"),
                token: {
                  id: "t1",
                  scopes: { metadata: "read" },
                  repos: [REPOS.personRepo],
                  refs: null,
                  paths: null,
                  expiresAt: null,
                  agentsOrg: null,
                },
              },
            })),
        },
      },
    );
    expect(await narrowed.json()).toEqual({ repos: [kiosk], next: null });
    // Anyone else: the home's they can see (the public one), and nothing elsewhere while the
    // org's is private.
    expect(await repos("stranger")).toEqual({ repos: [kiosk], next: null });
    // The org's goes public: its grantees' homes are told again, and the grant shows to anyone;
    // private again, it's gone from their view (and still the person's).
    const visibility = async (
      seq: number,
      v: "public" | "private",
    ): Promise<void> => {
      await deliver(org(), { kind: "repo", id: REPOS.orgRepo }, [
        {
          type: "repo/visibility",
          seq,
          at: 0,
          repoId: REPOS.orgRepo,
          visibility: v,
        },
      ]);
      await drainOrg();
    };
    await visibility(2, "public");
    expect(await repos("stranger")).toEqual({
      repos: [
        kiosk,
        {
          repoId: REPOS.orgRepo,
          tenantId: A.org,
          role: "write",
          effective: false,
        },
      ],
      next: null,
    });
    await visibility(3, "private");
    expect(await repos("stranger")).toEqual({ repos: [kiosk], next: null });
    expect(await repos("person")).toEqual(whole);
    // Signed out, there's no viewer to filter for.
    const anonymous = await call(
      at,
      "GET",
      "/views/repos?accountId=" + String(A.person),
      { kind: "anonymous" },
    );
    expect(anonymous.status).toBe(401);
    await anonymous.text();
  });

  it("tells another owner's agent's home of its grants, read from the directory, and lists them as granted", async () => {
    // Agents hold their owner's repositories by explicit grants (A-339).
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    // person's agent, which org's Tenant holds no row for: its owner from the directory's id blocks.
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    const access =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.agent);
    await ok(org(), "PUT", access, as("person"), { role: "write" });
    await drainOrg();
    const at = tenantName("person");
    const repos = (who: Account, q: string): Promise<unknown> =>
      ok(at, "GET", "/views/repos?accountId=" + String(A.agent) + q, as(who));
    const mine = {
      repoId: REPOS.personRepo,
      tenantId: A.person,
      role: "admin",
      effective: true,
    };
    const granted = {
      repoId: REPOS.orgRepo,
      tenantId: A.org,
      role: "write",
      effective: false,
    };
    // Its person's repository, with the role it acts with; org's, as granted.
    expect(await repos("person", "")).toEqual({
      repos: [mine, granted],
      next: null,
    });
    // The agent itself reads it too, a page at a time.
    const first = await repos("agent", "&limit=1");
    expect(first).toEqual({ repos: [mine], next: String(REPOS.personRepo) });
    expect(
      await repos("agent", "&limit=1&after=" + String(REPOS.personRepo)),
    ).toEqual({ repos: [granted], next: null });
    // The agent's merged reads now reach org's Tenant: a source at its home.
    expect(await ok(at, "GET", "/views/sources", as("agent"))).toMatchObject({
      sources: [{ sourceId: A.org, role: null }],
      total: 1,
    });
    // Someone else: as if there were no such agent.
    for (const who of ["stranger", "member"] as const) {
      const refused = await call(
        at,
        "GET",
        "/views/repos?accountId=" + String(A.agent),
        as(who),
      );
      expect(refused.status).toBe(404);
      await refused.text();
    }
    // A chain a caller names is no one's word: the home's own record says who's in it.
    const forged = await call(
      at,
      "GET",
      "/views/repos?accountId=" +
        String(A.agent) +
        "&chain=" +
        String(A.member),
      as("member"),
    );
    expect(forged.status).toBe(404);
    await forged.text();
    // auth's tree says the member is in its chain (account/chain): now the member reads it, as
    // auth's agent pages admit them, and a link that only reads the (public) repository caps the
    // agent there at read, as GET /reach/role does.
    await deliver(at, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.member],
      },
    ]);
    expect(await repos("member", "")).toEqual({
      repos: [{ ...mine, role: "read" }, granted],
      next: null,
    });
    // Withdrawn, the grant and the source go from its home.
    await ok(org(), "DELETE", access, as("person"));
    await drainOrg();
    // (The member in its chain still caps its person's repository at read.)
    expect(await repos("person", "")).toEqual({
      repos: [{ ...mine, role: "read" }],
      next: null,
    });
    expect(await ok(at, "GET", "/views/sources", as("agent"))).toEqual({
      sources: [],
      total: 0,
    });
  });
});

describe("acceptance's grants in bulk", () => {
  beforeEach(buildWorld);

  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "acceptance",
    for: null,
  };
  const path = "/reach/access/" + String(REPOS.orgRepo);

  it("grants admins, writers and readers at once, and again changes nothing", async () => {
    const t = tenantName("org");
    const body = {
      grants: [
        { id: A.member, role: "write" },
        { id: A.stranger, role: "read" },
        { id: A.orgAgent, role: "admin" },
      ],
    };
    await ok(t, "POST", path, api, body);
    await ok(t, "POST", path, api, body);
    expect(
      await ok(t, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.member, A.stranger, A.orgAgent],
      }),
    ).toEqual({
      roles: [
        { repoId: REPOS.orgRepo, accountId: A.member, role: "write" },
        { repoId: REPOS.orgRepo, accountId: A.stranger, role: "read" },
        { repoId: REPOS.orgRepo, accountId: A.orgAgent, role: "admin" },
      ],
    });
  });

  it("refuses more than 100, a role other than admin, write or read, and any other caller", async () => {
    const t = tenantName("org");
    const many = Array.from({ length: 101 }, (_, i) => ({
      id: 2 ** 40 + 100 + i,
      role: "read",
    }));
    expect((await call(t, "POST", path, api, { grants: many })).status).toBe(
      422,
    );
    expect(
      (
        await call(t, "POST", path, api, {
          grants: [{ id: A.stranger, role: "maintain" }],
        })
      ).status,
    ).toBe(400);
    expect(
      (await call(t, "POST", path, auth("acceptance"), { grants: [] })).status,
    ).toBe(401);
  });
});

/** A grants page, as far as who gave each. */
type Givers = {
  grants: { accountId: number; giverRoot: number | null }[];
};

describe("a site administrator's grant restored from a backup", () => {
  beforeEach(buildWorld);

  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "person",
  };
  const path =
    "/reach/restore/" + String(REPOS.orgRepo) + "/" + String(A.stranger);

  it("writes a person new to the repository as it was, with no invitation, and again changes nothing", async () => {
    const t = tenantName("org");
    const grant = { role: "write", refs: ["refs/heads/main"], paths: null };
    await ok(t, "PUT", path, api, grant);
    await ok(t, "PUT", path, api, grant);
    expect(
      await ok(t, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.stranger],
      }),
    ).toEqual({
      roles: [{ repoId: REPOS.orgRepo, accountId: A.stranger, role: "write" }],
    });
  });

  it("keeps who gave an agent's grant, and its export says so: else the agent counts as itself", async () => {
    const t = tenantName("org");
    const at =
      "/reach/restore/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent);
    await ok(t, "PUT", at, api, {
      role: "write",
      refs: null,
      paths: null,
      giverRoot: A.orgAgent,
    });
    const page = (await ok(
      t,
      "GET",
      "/reach/repos/" + String(REPOS.orgRepo) + "/grants",
      api,
    )) as Givers;
    expect(page.grants).toContainEqual(
      expect.objectContaining({ accountId: A.orgAgent, giverRoot: A.orgAgent }),
    );
    // A person's, as a person gave it; and no giver that isn't an agent's id.
    await ok(t, "PUT", path, api, { role: "read", refs: null, paths: null });
    expect(
      (
        (await ok(
          t,
          "GET",
          "/reach/repos/" + String(REPOS.orgRepo) + "/grants",
          api,
        )) as Givers
      ).grants,
    ).toContainEqual(
      expect.objectContaining({ accountId: A.stranger, giverRoot: null }),
    );
    for (const giverRoot of [A.stranger, "x", -1])
      expect(
        (
          await call(t, "PUT", at, api, {
            role: "write",
            refs: null,
            paths: null,
            giverRoot,
          })
        ).status,
      ).toBe(400);
  });

  it("refuses a malformed grant, a repository not here, and any other caller", async () => {
    const t = tenantName("org");
    for (const bad of [
      { role: "owner", refs: null, paths: null },
      { role: "write", refs: [], paths: null },
      { role: "write", refs: null, paths: ["../x"] },
    ])
      expect((await call(t, "PUT", path, api, bad)).status).toBe(400);
    const grant = { role: "read", refs: null, paths: null };
    expect(
      (
        await call(
          t,
          "PUT",
          "/reach/restore/987654/" + String(A.stranger),
          api,
          grant,
        )
      ).status,
    ).toBe(404);
    // A repository admin's own seal is not an administrator's restore.
    expect((await call(t, "PUT", path, as("person"), grant)).status).toBe(401);
    expect(
      (await call(t, "PUT", path, { ...api, purpose: "acceptance" }, grant))
        .status,
    ).toBe(401);
  });
});

describe("the acceptance interface's grants (POST /reach/access/:repoId)", () => {
  beforeEach(buildWorld);

  it("learns another owner's agent's home first, so the grant reaches its lists, as restoreAccess does", async () => {
    const t = tenantName("org");
    await ownedBy(A.agent, A.person);
    await ok(
      t,
      "POST",
      "/reach/access/" + String(REPOS.orgRepo),
      { kind: "service", iss: "api", purpose: "acceptance", for: null },
      { grants: [{ id: A.agent, role: "read" }] },
    );
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_instance: unknown, state: DurableObjectState) => {
        const home = state.storage.sql
          .exec<{ homeId: number }>(
            "SELECT home_id AS homeId FROM agent_homes WHERE account_id = ?",
            A.agent,
          )
          .toArray();
        // Without it, ViewsOps found no home and told no one: /user/repos never listed the grant.
        expect(home).toEqual([{ homeId: A.person }]);
      },
    );
  });
});

describe("a repository's grants read for its export", () => {
  beforeEach(buildWorld);
  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "stranger",
  };
  const repo = String(REPOS.orgRepo);
  const grants = "/reach/repos/" + repo + "/grants";
  const teams = "/reach/repos/" + repo + "/teams";

  it("gives a site administrator with no role here both lists, in pages, with the limits as written", async () => {
    const t = tenantName("org");
    const limited = {
      role: "write",
      refs: ["refs/heads/bot/**"],
      paths: ["docs"],
    };
    await ok(
      t,
      "PUT",
      "/reach/restore/" + repo + "/" + String(A.stranger),
      api,
      limited,
    );
    await ok(
      t,
      "PUT",
      "/reach/access/" + repo + "/" + String(A.orgAgent),
      as("person"),
      {
        role: "read",
        refs: null,
        paths: null,
      },
    );
    const all = await ok(t, "GET", grants, api);
    // Both given by a person: no agent's tree gave either.
    const first = { accountId: A.stranger, ...limited, giverRoot: null };
    const second = {
      accountId: A.orgAgent,
      role: "read",
      refs: null,
      paths: null,
      giverRoot: null,
    };
    expect(all).toEqual({ grants: [first, second], next: null });
    expect(await ok(t, "GET", grants + "?limit=1", api)).toEqual({
      grants: [first],
      next: A.stranger,
    });
    expect(
      await ok(
        t,
        "GET",
        grants + "?limit=100&after=" + String(A.stranger),
        api,
      ),
    ).toEqual({ grants: [second], next: null });
    const team = await ok(t, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    await ok(
      t,
      "PUT",
      "/reach/teams/" + teamId + "/grants/" + repo,
      as("person"),
      {
        role: "write",
      },
    );
    expect(await ok(t, "GET", teams, api)).toMatchObject({
      teams: [{ slug: "core", role: "write" }],
      next: null,
    });
  });

  it("gives the agents shut out, in pages, and a restore shuts one out again unless it has a grant", async () => {
    const t = tenantName("org");
    const shut = "/reach/repos/" + repo + "/shut-out";
    const [first, second] = [A.orgAgent, A.orgAgent + 50];
    const put = (id: number, body: unknown) =>
      call(t, "PUT", "/reach/restore/" + repo + "/" + String(id), api, body);
    expect(await ok(t, "GET", shut, api)).toEqual({
      accountIds: [],
      next: null,
    });
    for (const id of [second, first, first])
      expect((await put(id, { role: null })).status).toBe(204);
    expect(await ok(t, "GET", shut, api)).toEqual({
      accountIds: [first, second],
      next: null,
    });
    expect(await ok(t, "GET", shut + "?limit=1", api)).toEqual({
      accountIds: [first],
      next: first,
    });
    expect(
      await ok(t, "GET", shut + "?limit=1&after=" + String(first), api),
    ).toEqual({ accountIds: [second], next: second });
    // A grant lets it back in, and a shut-out restored after doesn't undo it.
    const grant = { role: "read", refs: null, paths: null };
    expect((await put(first, grant)).status).toBe(204);
    expect((await put(first, { role: null })).status).toBe(204);
    expect(await ok(t, "GET", shut, api)).toEqual({
      accountIds: [second],
      next: null,
    });
    expect(await ok(t, "GET", grants, api)).toMatchObject({
      grants: [{ accountId: first, role: "read" }],
    });
    expect((await put(A.stranger, { role: null })).status).toBe(400);
    expect((await call(t, "GET", shut, as("person"))).status).toBe(200);
    expect((await call(t, "GET", shut, as("member"))).status).toBe(403);
    expect((await call(t, "GET", shut, as("stranger"))).status).toBe(404);
  });

  it("answers api asking for its caller, with that caller's role", async () => {
    const t = tenantName("org");
    const shut = "/reach/repos/" + repo + "/shut-out";
    // api's S(api, reach) on the caller's seal: how it asks for anyone but a site administrator.
    const status = async (path: string, on: Account): Promise<number> => {
      const r = await call(t, "GET", path, {
        kind: "service",
        iss: "api",
        purpose: "reach",
        for: null,
        on,
      });
      await r.text();
      return r.status;
    };
    for (const path of [teams, grants, shut]) {
      expect(await status(path, "person")).toBe(200);
      expect(await status(path, "member")).toBe(403);
      expect(await status(path, "stranger")).toBe(404);
    }
  });

  it("gives them to the repository's admins, and to no one else", async () => {
    const t = tenantName("org");
    const status = async (who: Caller): Promise<number> => {
      const r = await call(t, "GET", grants, who);
      await r.text();
      return r.status;
    };
    expect(await status(as("person"))).toBe(200);
    expect(await status(as("member"))).toBe(403);
    // The same person as the administrator above, on their own seal: being one is no role.
    expect(await status(as("stranger"))).toBe(404);
    expect(await status({ ...api, purpose: "acceptance" })).toBe(401);
    expect(
      (await call(t, "GET", "/reach/repos/987654/grants", api)).status,
    ).toBe(404);
  });
});

describe("a site administrator's base role restored from a backup", () => {
  beforeEach(buildWorld);

  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "person",
  };
  const role = async () =>
    await ok(
      tenantName("org"),
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.orgRepo) +
        "&accountId=" +
        String(A.member) +
        "&chain=",
      repoSvc("authorize"),
    );

  it("sets an organization's base role with no owner asked, and clears it", async () => {
    const t = tenantName("org");
    await ok(t, "PUT", "/reach/restore/base", api, { base: "maintain" });
    expect(await role()).toMatchObject({ role: "maintain" });
    await ok(t, "PUT", "/reach/restore/base", api, { base: null });
    expect(await role()).not.toMatchObject({ role: "maintain" });
  });

  it("refuses a role that isn't one, a person's Tenant, and any other caller", async () => {
    const t = tenantName("org");
    expect(
      (await call(t, "PUT", "/reach/restore/base", api, { base: "owner" }))
        .status,
    ).toBe(400);
    expect(
      (
        await call(tenantName("person"), "PUT", "/reach/restore/base", api, {
          base: "read",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(t, "PUT", "/reach/restore/base", as("person"), {
          base: "read",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          t,
          "PUT",
          "/reach/restore/base",
          { ...api, purpose: "acceptance" },
          { base: "read" },
        )
      ).status,
    ).toBe(401);
  });
});

describe("an organization whose owners can't all act", () => {
  beforeEach(async () => {
    await buildWorld();
    await applyDirectory(env.directory);
    // The directory is the file's: what another test revoked or told is put back.
    await env.directory.batch([
      env.directory.prepare("UPDATE accounts SET revoked = 0"),
      env.directory.prepare("DELETE FROM org_owners"),
      env.directory.prepare("UPDATE org_owners_told SET at = NULL"),
    ]);
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await env.directory
      .prepare(
        "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'acme', 'acme', 'Organization', 1)",
      )
      .bind(A.org)
      .run();
  });

  const t = (): string => tenantName("org");
  const admin: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "stranger",
  };
  const member = (id: number): string => "/reach/members/" + String(id);
  const owner = (id: number): string => "/reach/owners/" + String(id);
  const revoke = async (id: number): Promise<void> => {
    await env.directory
      .prepare("UPDATE accounts SET revoked = 1 WHERE id = ?")
      .bind(id)
      .run();
  };
  const bothOwn = async (): Promise<void> => {
    await ok(t(), "PUT", member(A.member), as("person"), { role: "owner" });
  };
  const ownersTold = async (): Promise<readonly unknown[]> =>
    (
      await env.directory
        .prepare(
          "SELECT account_id FROM org_owners WHERE org_id = ? ORDER BY account_id",
        )
        .bind(A.org)
        .all()
    ).results.map((r) => r["account_id"]);

  it("doesn't count a revoked owner: the last who can act is neither demoted, nor removed, nor leaves", async () => {
    await bothOwn();
    await revoke(A.member);
    const demoted = await call(t(), "PUT", member(A.person), as("person"), {
      role: "member",
    });
    expect([demoted.status, await demoted.json()]).toMatchObject([
      409,
      { type: "last-owner" },
    ]);
    expect(
      (await call(t(), "DELETE", member(A.person), as("person"))).status,
    ).toBe(409);
    expect(
      (
        await call(t(), "PUT", member(A.person) + "/restore", admin, {
          role: "member",
        })
      ).status,
    ).toBe(409);
    // The revoked one can still be taken out.
    await ok(t(), "DELETE", member(A.member), as("person"));
  });

  it("lets only one of two owners who leave at once go", async () => {
    await bothOwn();
    const left = await Promise.all([
      call(t(), "DELETE", member(A.person), as("person")),
      call(t(), "DELETE", member(A.member), as("member")),
    ]);
    expect(left.map((r) => r.status).sort((a, b) => a - b)).toEqual([204, 409]);
  });

  it("refuses an owner who stops being one while their change is read for, though a third stays", async () => {
    const three = async (): Promise<void> => {
      for (const id of [A.person, A.member, A.stranger])
        await ok(t(), "PUT", member(id) + "/restore", admin, { role: "owner" });
    };
    const statuses = (all: readonly { readonly status: number }[]) =>
      all.map((r) => r.status).sort((x, y) => x - y);
    await three();
    // Out of the organization, the second is answered as anyone outside it is.
    expect(
      statuses(
        await Promise.all([
          call(t(), "DELETE", member(A.member), as("person")),
          call(t(), "DELETE", member(A.person), as("member")),
        ]),
      ),
    ).toEqual([204, 404]);
    await three();
    expect(
      statuses(
        await Promise.all([
          call(t(), "PUT", member(A.member), as("person"), { role: "member" }),
          call(t(), "PUT", member(A.person), as("member"), { role: "member" }),
        ]),
      ),
    ).toEqual([200, 403]);
  });

  it("lets a site administrator name an owner where none can act, at once, and says so in the audit log", async () => {
    await bothOwn();
    await revoke(A.person);
    const early = await call(t(), "PUT", owner(A.stranger), admin);
    expect([early.status, await early.json()]).toMatchObject([
      409,
      { type: "has-owner" },
    ]);
    await revoke(A.member);
    expect(await ok(t(), "PUT", owner(A.stranger), admin)).toEqual({
      accountId: A.stranger,
      role: "owner",
      state: "active",
    });
    const log = (await ok(
      t(),
      "GET",
      "/audit?why=no-owner",
      as("stranger"),
    )) as Audit.Page;
    // One act: they own it, and the invitation the world had sent them goes with it.
    expect(
      log.entries.map((e) => [e.entry.what, e.entry.who, e.entry.after]),
    ).toEqual([
      ["member", { kind: "account", id: A.stranger }, { role: "owner" }],
      ["invitation", { kind: "account", id: A.stranger }, null],
    ]);
    expect(new Set(log.entries.map((e) => e.entry.act)).size).toBe(1);
    // It has an owner again, so the administrator is out.
    expect((await call(t(), "PUT", owner(A.member), admin)).status).toBe(409);
  });

  it("names one owner when two administrators name someone at once", async () => {
    await revoke(A.person);
    const named = await Promise.all([
      call(t(), "PUT", owner(A.member), admin),
      call(t(), "PUT", owner(A.stranger), admin),
    ]);
    expect(named.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
  });

  it("takes web's administrator as api's, on their own seal, for naming an owner and telling the directory, and nothing else", async () => {
    const web: Caller = {
      kind: "service",
      iss: "web",
      purpose: "admin",
      for: null,
      on: "stranger",
    };
    expect((await call(t(), "PUT", owner(A.stranger), web)).status).toBe(409);
    await revoke(A.person);
    for (const [method, path] of [
      ["PUT", member(A.stranger) + "/restore"],
      ["DELETE", member(A.member)],
      ["GET", "/audit"],
    ] as const)
      expect(
        (
          await call(
            t(),
            method,
            path,
            web,
            method === "PUT" ? { role: "member" } : null,
          )
        ).status,
        path,
      ).toBe(401);
    await ok(t(), "POST", "/reach/owners/tell", web);
    expect(await ownersTold()).toEqual([A.person]);
    expect(await ok(t(), "PUT", owner(A.stranger), web)).toMatchObject({
      accountId: A.stranger,
      role: "owner",
    });
    // The log names them, and says they did it as an administrator.
    const log = (await ok(
      t(),
      "GET",
      "/audit?why=no-owner",
      as("stranger"),
    )) as Audit.Page;
    // Naming them owner also took back their open invitation, in the same act.
    expect(log.entries).toHaveLength(2);
    expect(log.entries.every((e) => e.entry.admin)).toBe(true);
  });

  it("names nobody who couldn't act either, and takes no caller but an administrator's", async () => {
    await revoke(A.person);
    await revoke(A.member);
    for (const id of [A.member, A.orgAgent, A.org, 987_654])
      expect(
        (await call(t(), "PUT", owner(id), admin)).status,
        String(id),
      ).toBe(422);
    for (const caller of [
      as("person"),
      as("stranger"),
      { ...admin, purpose: "acceptance" },
      { ...admin, iss: "repo" as const },
    ])
      expect((await call(t(), "PUT", owner(A.stranger), caller)).status).toBe(
        401,
      );
  });

  it("tells the directory its owners as it wakes and whenever they change", async () => {
    const drain = async (): Promise<void> => {
      for (let i = 0; i < 4; i++)
        await runDurableObjectAlarm(env.TenantDomain.getByName(t()));
    };
    await ok(t(), "POST", "/reach/members/which", auth("members"), {
      ids: [1],
    });
    await drain();
    expect(await ownersTold()).toEqual([A.person]);
    await bothOwn();
    await drain();
    expect(await ownersTold()).toEqual(
      [A.person, A.member].sort((a, b) => a - b),
    );
    await ok(t(), "DELETE", member(A.person), as("person"));
    await ok(t(), "POST", "/reach/owners/tell", admin);
    expect(await ownersTold()).toEqual([A.member]);
  });

  it("reads and writes no more rows for an organization with many owners", async () => {
    type Rows = { read: number; written: number };
    const stub = () => env.TenantDomain.getByName(t());
    /** The rows every statement reads and writes during `run`. */
    const rowsOf = async (run: () => Promise<unknown>): Promise<Rows> => {
      const cursors: { rowsRead: number; rowsWritten: number }[] = [];
      await runInDurableObject(
        stub(),
        (_d: unknown, state: DurableObjectState) => {
          const { sql } = state.storage;
          const exec = sql.exec.bind(sql);
          Object.defineProperty(sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            },
          });
        },
      );
      await run();
      return await runInDurableObject(
        stub(),
        (_d: unknown, state: DurableObjectState) => {
          Reflect.deleteProperty(state.storage.sql, "exec");
          return cursors.reduce<Rows>(
            (n, c) => ({
              read: n.read + c.rowsRead,
              written: n.written + c.rowsWritten,
            }),
            { read: 0, written: 0 },
          );
        },
      );
    };
    // 150 owners whose accounts the directory doesn't know, so none can act, and the two it does, revoked.
    await bothOwn();
    await runInDurableObject(
      stub(),
      (_d: unknown, state: DurableObjectState) => {
        seeded(state, () => {
          for (let i = 1; i <= 150; i++)
            state.storage.sql.exec(
              "INSERT INTO members (account_id, role) VALUES (?, 'owner')",
              9000 + i,
            );
        });
      },
    );
    await revoke(A.person);
    await revoke(A.member);
    const named = await rowsOf(() => ok(t(), "PUT", owner(A.stranger), admin));
    // The message alone, as the drain runs it: the alarm would run the views' deliveries too.
    const queued = await rowsOf(() =>
      runInDurableObject(stub(), async (d: TenantDomain) => {
        const context = d.initContext();
        if (context === undefined) throw new Error("not constructed");
        await OwnersOps.tellQueued(context, Date.now());
      }),
    );
    const told = await rowsOf(() =>
      ok(t(), "POST", "/reach/owners/tell", admin),
    );
    expect((await ownersTold()).length).toBe(100);
    // Measured with the request's own rows and the alarm's: within each route's and the message's `rows`.
    // Measured at 246 read and 29 written to name one, 111 and 2 for the message, 112 and 1 to be told
    // now (tenant-routes' and reach-actor's `rows`): the owners are read 100 at most, whatever there are.
    expect(named.read).toBeLessThanOrEqual(250);
    expect(named.written).toBeLessThanOrEqual(30);
    expect(queued.read).toBeLessThanOrEqual(115);
    expect(queued.written).toBeLessThanOrEqual(2);
    expect(told.read).toBeLessThanOrEqual(115);
    expect(told.written).toBeLessThanOrEqual(2);
  });
});

describe("a site administrator's org people and teams (S(api, admin), backup.ts's accounts half)", () => {
  beforeEach(buildWorld);

  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "person",
  };
  const t = (): string => tenantName("org");
  const restore = (id: number): string =>
    "/reach/members/" + String(id) + "/restore";
  const which = async (ids: readonly number[]): Promise<unknown> =>
    await ok(t(), "POST", "/reach/members/which", repoSvc("members"), {
      ids,
    });

  it("restores a member with the role it had, with no invitation, and drops an open one", async () => {
    // The owner invites the stranger; the restore makes them a member at once.
    expect(
      await ok(
        t(),
        "PUT",
        "/reach/members/" + String(A.stranger),
        as("person"),
        {
          role: "member",
        },
      ),
    ).toMatchObject({ state: "pending" });
    expect(
      await ok(t(), "PUT", restore(A.stranger), api, { role: "member" }),
    ).toEqual({ accountId: A.stranger, role: "member", state: "active" });
    expect(await which([A.stranger])).toEqual({
      members: [A.stranger],
      owners: [],
      caller: null,
    });
    const open = await ok(
      t(),
      "GET",
      "/reach/invitations?kind=org",
      as("person"),
    );
    expect(JSON.stringify(open)).not.toContain(
      '"inviteeId":' + String(A.stranger),
    );
    // Again, as an owner: the role changes.
    expect(
      await ok(t(), "PUT", restore(A.stranger), api, { role: "owner" }),
    ).toEqual({ accountId: A.stranger, role: "owner", state: "active" });
    expect(await which([A.stranger])).toEqual({
      members: [A.stranger],
      owners: [A.stranger],
      caller: null,
    });
  });

  it("refuses a role, the last owner's demotion, an agent as an owner, and any caller but api's admin", async () => {
    expect(
      (await call(t(), "PUT", restore(A.stranger), api, { role: "admin" }))
        .status,
    ).toBe(400);
    expect(
      (await call(t(), "PUT", restore(A.person), api, { role: "member" }))
        .status,
    ).toBe(409);
    expect(
      (await call(t(), "PUT", restore(A.orgAgent), api, { role: "owner" }))
        .status,
    ).toBe(422);
    for (const caller of [
      as("person"),
      { ...api, purpose: "acceptance" },
      { ...api, iss: "repo" as const },
    ])
      expect(
        (
          await call(t(), "PUT", restore(A.stranger), caller, {
            role: "member",
          })
        ).status,
      ).toBe(401);
  });

  it("makes a team, adds a member and reads both back, as an owner would", async () => {
    const made = await ok(t(), "POST", "/reach/teams", api, {
      slug: "core",
      name: "Core",
    });
    expect(made).toMatchObject({ slug: "core", name: "Core" });
    const { teams } = (await ok(t(), "POST", "/reach/teams/which", api, {
      slugs: ["core", "none"],
    })) as { readonly teams: readonly { readonly teamId: number }[] };
    const teamId = teams[0]?.teamId ?? 0;
    const members = "/reach/teams/" + String(teamId) + "/members";
    // A restore gives a maintainer back as one.
    expect(
      await ok(t(), "PUT", members + "/" + String(A.member), api, {
        role: "maintainer",
      }),
    ).toEqual({ role: "maintainer" });
    // Someone not the org's member isn't a team's.
    expect(
      (await call(t(), "PUT", members + "/" + String(A.stranger), api)).status,
    ).toBe(422);
    expect(await ok(t(), "GET", members, api)).toEqual({
      accountIds: [A.member],
      members: [{ accountId: A.member, role: "maintainer" }],
      next: null,
    });
    expect(await ok(t(), "GET", "/reach/teams", api)).toMatchObject({
      teams: [{ slug: "core", name: "Core", members: 1 }],
      total: 1,
    });
    expect(await ok(t(), "GET", "/reach/members?limit=100", api)).toMatchObject(
      { total: 2 },
    );
  });

  it("grants a team a role on the org's repository (B-13), and refuses a member", async () => {
    const { teamId } = (await ok(t(), "POST", "/reach/teams", api, {
      slug: "core",
      name: "Core",
    })) as { readonly teamId: number };
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + String(teamId) + "/members/" + String(A.member),
      api,
    );
    const grant =
      "/reach/teams/" + String(teamId) + "/grants/" + String(REPOS.orgRepo);
    expect(
      (await call(t(), "PUT", grant, as("member"), { role: "admin" })).status,
    ).toBe(403);
    expect((await call(t(), "PUT", grant, api, { role: "write" })).status).toBe(
      204,
    );
    expect(
      await ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.member) +
          "&chain=",
        repoSvc("authorize"),
      ),
    ).toMatchObject({ role: "write", teams: [teamId] });
  });

  it("names a team by slug to the org's people, and to no one outside", async () => {
    await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const asked = { slugs: ["core"] };
    expect(
      await ok(t(), "POST", "/reach/teams/which", as("member"), asked),
    ).toMatchObject({ teams: [{ slug: "core" }] });
    expect(
      (await call(t(), "POST", "/reach/teams/which", as("stranger"), asked))
        .status,
    ).toBe(404);
    // A member doesn't make teams, nor does api for any other purpose.
    expect(
      (
        await call(t(), "POST", "/reach/teams", as("member"), {
          slug: "x",
          name: "X",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          t(),
          "POST",
          "/reach/teams",
          { ...api, purpose: "reads" },
          { slug: "x", name: "X" },
        )
      ).status,
    ).toBe(401);
  });
});

describe("the audit log, read (GET /audit)", () => {
  beforeEach(buildWorld);

  const t = (): string => tenantName("org");
  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "stranger",
  };
  /** A repository's making, as repo/create copies it here: by the person, with its name. */
  const made = (repoId: number, at: number): Audit.Copy["entry"] =>
    JSON.stringify({
      v: 1,
      act: "made-" + String(repoId),
      at,
      by: { kind: "user", id: A.person, owner: null, chain: [] },
      admin: false,
      through: { kind: "signed-in", id: null, session: null },
      from: { act: null, why: "repository-made" },
      what: "role",
      who: { kind: "account", id: A.person },
      on: { kind: "repository", id: repoId },
      before: null,
      after: { role: "admin" },
    });
  const keepMade = async (): Promise<void> => {
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r901",
      copies: [
        {
          seq: 1,
          entry: made(901, 1_000),
          names: [{ id: A.person, name: "mona" }],
        },
      ],
    });
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r902",
      copies: [{ seq: 1, entry: made(902, 2_000), names: [] }],
    });
  };

  it("gives an owner the org's own entries and the copies sent it, newest first, filtered and paged", async () => {
    await keepMade();
    const all = (await ok(t(), "GET", "/audit", as("person"))) as Audit.Page;
    // The world's membership changes, then the two copies, newest (the last kept) first.
    expect(all.entries.length).toBeGreaterThan(2);
    expect(all.next).toBeNull();
    const seqs = all.entries.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));
    const madeOnes = (await ok(
      t(),
      "GET",
      "/audit?why=repository-made",
      as("person"),
    )) as Audit.Page;
    expect(
      madeOnes.entries.map((e) => [e.origin, e.entry.on, e.names]),
    ).toEqual([
      [
        "r902",
        { kind: "repository", id: 902 },
        [{ id: A.person, name: "mona" }],
      ],
      [
        "r901",
        { kind: "repository", id: 901 },
        [{ id: A.person, name: "mona" }],
      ],
    ]);
    // One a page: the first says where the next begins, and the next is the older one.
    const first = (await ok(
      t(),
      "GET",
      "/audit?why=repository-made&limit=1",
      as("person"),
    )) as Audit.Page;
    expect(first.entries.map((e) => e.origin)).toEqual(["r902"]);
    expect(first.next).toBe(first.entries[0]?.seq);
    const second = (await ok(
      t(),
      "GET",
      "/audit?why=repository-made&limit=1&before=" + String(first.next),
      as("person"),
    )) as Audit.Page;
    expect(second.entries.map((e) => e.origin)).toEqual(["r901"]);
    const roles = (await ok(
      t(),
      "GET",
      "/audit?what=bypass",
      as("person"),
    )) as Audit.Page;
    expect(roles.entries).toEqual([]);
  });

  it("names the agents and teams its entries name, where nothing sent their names: an agent by its login, a team by its slug, as now", async () => {
    const scribe = 2 ** 40 + 5_000;
    await env.directory.batch([
      env.directory
        .prepare(
          "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'mona', 'mona', 'User', 0)",
        )
        .bind(A.person),
      env.directory
        .prepare(
          "INSERT INTO agents (id, owner_id, name, name_lc, retired_at) VALUES (?, ?, 'scribe', 'scribe', NULL)",
        )
        .bind(scribe, A.person),
    ]);
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r903",
      copies: [
        {
          seq: 1,
          entry: JSON.stringify({
            ...(JSON.parse(made(903, 3_000)) as object),
            from: null,
            who: { kind: "account", id: scribe },
            before: { role: "read", refs: null, paths: null },
            after: null,
          }),
          names: [],
        },
      ],
    });
    await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    // Making a team keeps its name and no entry; what it's given is the entry that names it.
    await ok(
      t(),
      "PUT",
      "/reach/team-slugs/docs/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    const page = (await ok(t(), "GET", "/audit", as("person"))) as Audit.Page;
    const agentOne = page.entries.find((e) => e.origin === "r903");
    expect(agentOne?.names).toEqual(
      expect.arrayContaining([{ id: scribe, name: "mona/scribe" }]),
    );
    const teamOne = page.entries.find(
      (e) => e.entry.on.kind === "team" || e.entry.who?.kind === "team",
    );
    expect(teamOne?.teams.map((n) => n.name)).toEqual(["docs"]);
  });

  it("keeps an Account's own copies from auth at its home, and refuses any other origin, another home, and an account origin from repo", async () => {
    const fromAuth: Caller = {
      kind: "service",
      iss: "auth",
      purpose: "audit",
      for: "orgAgent",
    };
    const body = (origin: string) => ({
      origin,
      copies: [{ seq: 1, entry: made(903, 3_000), names: [] }],
    });
    expect(
      (
        await call(
          t(),
          "POST",
          "/audit/copies",
          fromAuth,
          body("a" + String(A.orgAgent)),
        )
      ).status,
    ).toBe(204);
    for (const origin of ["a" + String(A.person), "r903"])
      expect(
        (await call(t(), "POST", "/audit/copies", fromAuth, body(origin)))
          .status,
      ).toBe(403);
    // An account homed elsewhere (person's agent is person's), even sending as itself: 403.
    expect(
      (
        await call(
          t(),
          "POST",
          "/audit/copies",
          { ...fromAuth, for: "agent" },
          body("a" + String(A.agent)),
        )
      ).status,
    ).toBe(403);
    // Its own home takes it, and the person's own Tenant takes the person's.
    expect(
      (
        await call(
          tenantName("person"),
          "POST",
          "/audit/copies",
          { ...fromAuth, for: "agent" },
          body("a" + String(A.agent)),
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await call(
          tenantName("person"),
          "POST",
          "/audit/copies",
          { ...fromAuth, for: "person" },
          body("a" + String(A.person)),
        )
      ).status,
    ).toBe(204);
    // An Account's origin is auth's alone: repo's claim may not write one.
    expect(
      (
        await call(
          t(),
          "POST",
          "/audit/copies",
          repoSvc("audit"),
          body("a" + String(A.orgAgent)),
        )
      ).status,
    ).toBe(403);
    const kept = (await ok(
      t(),
      "GET",
      "/audit?why=repository-made",
      as("person"),
    )) as Audit.Page;
    expect(kept.entries.map((e) => e.origin)).toEqual([
      "a" + String(A.orgAgent),
    ]);
  });

  it("is for an owner and a site administrator only: a member 403, anyone outside 404, a service 401, a bad filter 400", async () => {
    await keepMade();
    expect(
      ((await ok(t(), "GET", "/audit?why=repository-made", api)) as Audit.Page)
        .entries,
    ).toHaveLength(2);
    expect((await call(t(), "GET", "/audit", as("member"))).status).toBe(403);
    expect((await call(t(), "GET", "/audit", as("stranger"))).status).toBe(404);
    expect((await call(t(), "GET", "/audit", repoSvc("audit"))).status).toBe(
      401,
    );
    expect(
      (await call(t(), "GET", "/audit", { ...api, purpose: "acceptance" }))
        .status,
    ).toBe(401);
    expect(
      (await call(t(), "GET", "/audit?what=DROP%20TABLE", as("person"))).status,
    ).toBe(400);
  });
});

describe("the feed and reviews, as a reader sees them", () => {
  beforeEach(buildWorld);

  const T0 = 1_700_000_000_000;
  const orgStream = { kind: "repo" as const, id: REPOS.orgRepo };
  const feed = (
    seq: number,
    actorId: number,
    kind: string,
  ): Ingest.StreamEvent => ({
    type: "feed/event",
    seq,
    at: T0 + seq,
    repoId: REPOS.orgRepo,
    actorId,
    actorHome: null,
    kind,
    payload: { n: seq },
    involved: [],
    subject: null,
    title: null,
  });
  const review = (
    seq: number,
    number: number,
    over: Partial<Reviews.Entry> = {},
  ): Ingest.StreamEvent => ({
    type: "review/upsert",
    added: { mentioned: [], commenter: null },
    seq,
    at: T0 + seq,
    entry: {
      repoId: REPOS.orgRepo,
      number,
      kind: "pull",
      state: "open",
      title: "PR " + String(number),
      authorId: A.person,
      involved: [],
      assignees: [],
      requested: [],
      labelIds: [],
      parent: null,
      typeId: null,
      createdAt: 0,
      closedAt: null,
      mergedAt: null,
      queue: null,
      updatedAt: T0 + seq,
      comments: 0,
      pull: null,
      ...over,
    },
  });

  const eventsOf = (v: unknown): Feed.EventsAnswer => {
    if (typeof v !== "object" || v === null || !("events" in v))
      throw new Error("not an events answer");
    const events: unknown = Reflect.get(v, "events");
    const cursor: unknown = Reflect.get(v, "cursor");
    if (!Array.isArray(events)) throw new Error("not an events answer");
    return {
      events: events.filter(
        (e): e is Feed.Item => typeof e === "object" && e !== null,
      ),
      cursor: typeof cursor === "string" ? cursor : null,
    };
  };
  const reviewsOf = (v: unknown): Reviews.ReviewsAnswer => {
    if (typeof v !== "object" || v === null || !("reviews" in v))
      throw new Error("not a reviews answer");
    const reviews: unknown = Reflect.get(v, "reviews");
    const cursor: unknown = Reflect.get(v, "cursor");
    if (!Array.isArray(reviews)) throw new Error("not a reviews answer");
    return {
      reviews: reviews.filter(
        (e): e is Reviews.Listed => typeof e === "object" && e !== null,
      ),
      cursor: typeof cursor === "string" ? cursor : null,
    };
  };

  /** Three events and three reviews on org's private repository. */
  async function fill(): Promise<string> {
    const t = tenantName("org");
    await deliver(t, orgStream, [
      feed(2, A.person, "issues.opened"),
      feed(3, A.member, "issues.commented"),
      feed(4, A.person, "pulls.opened"),
      review(5, 1, { involved: [A.member], assignees: [A.member] }),
      review(6, 2, { authorId: A.member }),
      review(7, 3, { state: "merged" }),
    ]);
    return t;
  }

  it("pages the events a member reads, newest first, and shows an outsider none", async () => {
    const t = await fill();
    const page = eventsOf(
      await ok(t, "GET", "/feed/events?limit=2", as("member")),
    );
    expect(page.events.map((e) => [e.seq, e.kind, e.payload])).toEqual([
      [3, "pulls.opened", { n: 4 }],
      [2, "issues.commented", { n: 3 }],
    ]);
    const rest = eventsOf(
      await ok(
        t,
        "GET",
        "/feed/events?limit=2&cursor=" + String(page.cursor),
        as("member"),
      ),
    );
    expect(rest.events.map((e) => e.kind)).toEqual(["issues.opened"]);
    expect(rest.cursor).toBeNull();
    const mine = eventsOf(
      await ok(
        t,
        "GET",
        "/feed/events?actorId=" + String(A.member),
        as("person"),
      ),
    );
    expect(mine.events.map((e) => e.actorId)).toEqual([A.member]);
    expect(await ok(t, "GET", "/feed/events", as("stranger"))).toEqual({
      events: [],
      cursor: null,
    });
  });

  it("keeps what an agent says it's on, for those who answer for it", async () => {
    const home = tenantName("person");
    const say = (who: Account, body: unknown): Promise<Response> =>
      call(home, "POST", "/statuses", as(who), body);
    const issue = { repoId: REPOS.personRepo, repo: "mona/kiosk", number: 12 };
    const first = await say("agent", {
      text: "  Moving the   carriers\n first ",
      issue,
    });
    expect(first.status).toBe(201);
    const said: unknown = await first.json();
    expect(said).toMatchObject({
      agentId: A.agent,
      session: null,
      text: "Moving the carriers first",
      issue,
    });
    // The words are enough.
    const second = await say("agent", {
      text: "Writing the guide",
      issue: null,
    });
    expect(second.status).toBe(201);
    await second.text();

    const texts = async (who: Account, q: string): Promise<unknown> => {
      const page = await ok(home, "GET", "/statuses" + q, as(who));
      const list: unknown = Reflect.get(Object(page), "statuses");
      if (!Array.isArray(list)) throw new Error("not a statuses answer");
      const next: unknown = Reflect.get(Object(page), "next");
      return {
        texts: list.map((x): unknown => Reflect.get(Object(x), "text")),
        next,
      };
    };
    const both = {
      texts: ["Writing the guide", "Moving the carriers first"],
      next: null,
    };
    const ofAgent = "?accountId=" + String(A.agent);
    expect(await texts("person", ofAgent)).toEqual(both);
    expect(await texts("agent", ofAgent)).toEqual(both);
    expect(await texts("person", "")).toEqual(both);
    const id = Number(Reflect.get(Object(said), "id"));
    expect(await texts("person", ofAgent + "&limit=1")).toEqual({
      texts: ["Writing the guide"],
      next: id + 1,
    });
    expect(
      await texts("person", ofAgent + "&limit=1&before=" + String(id + 1)),
    ).toEqual({ texts: ["Moving the carriers first"], next: null });
    expect(
      await ok(home, "GET", "/statuses/" + String(id), as("person")),
    ).toEqual(said);

    // Anyone else: as if there were no such agent, or no such status. The agent reads its own, not
    // everyone's under its owner.
    for (const [who, path] of [
      ["stranger", "/statuses" + ofAgent],
      ["stranger", "/statuses/" + String(id)],
      ["stranger", "/statuses"],
      ["stranger", "/statuses/latest"],
      ["stranger", "/statuses?creatorId=" + String(A.person)],
      ["agent", "/statuses"],
      ["person", "/statuses/999"],
    ] as const) {
      const refused = await call(home, "GET", path, as(who));
      expect(refused.status, who + " " + path).toBe(404);
      await refused.text();
    }
  });

  it("tells a front an agent's newest status for whoever reads its statuses, and anyone else only where to ask", async () => {
    const home = tenantName("person");
    const say = async (body: unknown): Promise<number> =>
      Number(
        field(await ok(home, "POST", "/statuses", as("agent"), body), "id"),
      );
    const R = [91_001, 91_002, 91_003, 91_004, 91_005, 91_006] as const;
    const at = (repoId: number) => ({
      repoId,
      repo: "mona/r" + String(repoId),
      number: 1,
    });
    await say({ text: "First", issue: at(R[0]), copies: [R[1]] });
    await say({ text: "Second", issue: null });
    const third = await say({
      text: "Third",
      issue: at(R[2]),
      copies: [R[0], R[3]],
    });
    const fourth = await say({
      text: "Fourth",
      issue: at(R[4]),
      copies: [R[5]],
    });
    const newest = (on: Account | null): Promise<unknown> =>
      ok(home, "GET", "/statuses/newest?accountId=" + String(A.agent), {
        kind: "service",
        iss: "web",
        purpose: "newest-status",
        for: null,
        ...(on === null ? {} : { on }),
      });
    // Whoever reads its statuses is answered here: the newest.
    for (const who of ["person", "agent"] as const)
      expect(await newest(who), who).toMatchObject({
        reads: true,
        status: { id: fourth, text: "Fourth" },
      });
    // Anyone else, signed in or not, is told only where to ask, newest first, each repository once
    // with the newest status that named it, four at most: never words.
    for (const who of ["stranger", null] as const)
      expect(await newest(who), String(who)).toEqual({
        reads: false,
        named: [
          { repoId: R[4], statusId: fourth },
          { repoId: R[5], statusId: fourth },
          { repoId: R[2], statusId: third },
          { repoId: R[0], statusId: third },
        ],
      });
    // Only a front asks, and only for this.
    for (const caller of [
      as("person"),
      { ...repoSvc("newest-status"), on: "person" as const },
      {
        kind: "service" as const,
        iss: "web" as const,
        purpose: "status",
        for: null,
        on: "person" as const,
      },
    ]) {
      const refused = await call(
        home,
        "GET",
        "/statuses/newest?accountId=" + String(A.agent),
        caller,
      );
      expect(refused.status).toBeGreaterThanOrEqual(400);
      await refused.text();
    }
  });

  it("refuses a status that isn't an agent's at its home, or is past its limits", async () => {
    const home = tenantName("person");
    const plain = { text: "On it", issue: null };
    for (const [object, who, body, status] of [
      [home, "person", plain, 403],
      [tenantName("org"), "agent", plain, 404],
      [home, "agent", { ...plain, text: " " }, 422],
      [home, "agent", { ...plain, text: "x".repeat(Status.MAX_TEXT + 1) }, 422],
      [home, "agent", { ...plain, issue: { repo: "mona/kiosk" } }, 422],
      [
        home,
        "agent",
        { ...plain, issue: { repoId: 1, repo: "kiosk", number: 2 } },
        422,
      ],
      // A copy for more than 4 other repositories, or for any without an issue.
      [home, "agent", { ...plain, copies: [1] }, 422],
      [
        home,
        "agent",
        {
          ...plain,
          issue: { repoId: 9, repo: "x/y", number: 2 },
          copies: [1, 2, 3, 4, 5],
        },
        422,
      ],
    ] as const) {
      const refused = await call(object, "POST", "/statuses", as(who), body);
      expect(refused.status, JSON.stringify(body)).toBe(status);
      await refused.text();
    }
  });

  it("gives a session only when the credential is the session's, and no status on a narrowed person's token", async () => {
    const home = tenantName("person");
    const sealed = async (sub: Principal): Promise<string> =>
      testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
    const send = async (
      seal: string,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<Response> =>
      env.TenantDomain.getByName(home).fetch("https://tenant.local" + path, {
        method,
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const session = "0123456789abcdef0123";
    const said = await send(
      await sealed({ ...principal("agent"), session }),
      "POST",
      "/statuses",
      { text: "On it", issue: null },
    );
    expect(await said.json()).toMatchObject({ session });
    const token = {
      id: "t1",
      scopes: { metadata: "read" as const },
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    };
    const narrowed = await send(
      await sealed({
        ...principal("person"),
        token: { ...token, repos: [REPOS.personRepo] },
      }),
      "GET",
      "/statuses?accountId=" + String(A.agent),
    );
    expect(narrowed.status).toBe(403);
    await narrowed.text();
    // An agent's narrowed token too, even for its own; its token for every repository reads them.
    for (const [repos, status] of [
      [[REPOS.personRepo], 403],
      ["all", 200],
    ] as const) {
      const own = await send(
        await sealed({ ...principal("agent"), token: { ...token, repos } }),
        "GET",
        "/statuses?accountId=" + String(A.agent),
      );
      expect(own.status).toBe(status);
      await own.text();
    }
  });

  it("is removed by the agent or its owner, its place kept; from a repository, only one that named it", async () => {
    const home = tenantName("person");
    const say = async (): Promise<number> =>
      Number(
        Reflect.get(
          Object(
            await ok(home, "POST", "/statuses", as("agent"), {
              text: "The key is hunter2",
              issue: { repoId: 999_999, repo: "x/gone", number: 1 },
            }),
          ),
          "id",
        ),
      );
    const read = (id: number): Promise<unknown> =>
      ok(home, "GET", "/statuses/" + String(id), as("person"));
    const gone = (by: number) => ({
      text: "",
      agentId: A.agent,
      removed: { by, at: expect.any(Number) as unknown },
    });
    // The repository it named is gone, which holds nothing: removed all the same.
    const mine = await say();
    const stranger = await call(
      home,
      "DELETE",
      "/statuses/" + String(mine),
      as("stranger"),
    );
    expect(stranger.status).toBe(404);
    await stranger.text();
    for (const who of ["agent", "person"] as const) {
      const id = await say();
      const r = await call(home, "DELETE", "/statuses/" + String(id), as(who));
      expect(r.status).toBe(204);
      expect(await read(id)).toMatchObject(gone(A[who]));
    }
    const repo: Caller = {
      kind: "service",
      iss: "repo",
      purpose: "status",
      for: null,
    };
    const from = async (repoId: number): Promise<number> => {
      const r = await call(
        home,
        "DELETE",
        `/statuses/${String(mine)}?repoId=${String(repoId)}&by=${String(A.stranger)}&at=5`,
        repo,
      );
      await r.text();
      return r.status;
    };
    expect(await from(1)).toBe(404);
    expect(await read(mine)).toMatchObject({ removed: null });
    expect(await from(999_999)).toBe(204);
    expect(await read(mine)).toMatchObject(gone(A.stranger));
  });

  it("folds what a status was assuming into its words, once, and drops the list", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName("status-assuming-in-words"),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const [last, ...before] = StatusSql.migrations
          .filter((m) => m.aspect === "status")
          .reverse();
        if (last === undefined || last.version !== 6)
          throw new Error("status's newest migration isn't its 0006");
        applyAspectMigrations(state.storage, before.reverse());
        const put = (
          text: string,
          assuming: string,
          removedAt: number | null,
        ) =>
          sql.exec(
            "INSERT INTO status (at, agent_id, text, assuming, removed_by, removed_at) VALUES (1, 7, ?, ?, ?, ?)",
            text,
            assuming,
            removedAt === null ? null : 7,
            removedAt,
          );
        put(
          "Moving the carriers",
          '["One server runs it", "It is fine."]',
          null,
        );
        // A removed one's words stay gone, whatever its list held.
        put("", '["Gone"]', 5);
        put("Writing the guide", "[]", null);
        applyAspectMigrations(state.storage, StatusSql.migrations);
        expect(
          sql
            .exec<{ text: string }>("SELECT text FROM status ORDER BY seq")
            .toArray()
            .map((r) => r.text),
        ).toEqual([
          "Moving the carriers. One server runs it. It is fine.",
          "",
          "Writing the guide",
        ]);
        expect(
          sql
            .exec<{ name: string }>(
              "SELECT name FROM pragma_table_info('status')",
            )
            .toArray()
            .map((r) => r.name),
        ).not.toContain("assuming");
      },
    );
  });

  it("folds them into a repository's copy of the status the same way", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName("said-assuming-in-words"),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        applyAspectMigrations(
          state.storage,
          SaidSql.migrations.filter((m) => m.version < 5),
        );
        for (const [id, text, assuming, removedAt] of [
          [
            1,
            "Moving the carriers.",
            '["One server runs it", "It is fine."]',
            null,
          ],
          [2, "", '["Gone"]', 5],
          [3, "Writing the guide", "[]", null],
        ] as const)
          sql.exec(
            "INSERT INTO said (home_id, status_id, agent_id, at, text, issue_number, assuming, removed_by, removed_at) VALUES (1, ?, 7, 1, ?, 7, ?, ?, ?)",
            id,
            text,
            assuming,
            removedAt === null ? null : 7,
            removedAt,
          );
        applyAspectMigrations(state.storage, SaidSql.migrations);
        expect(
          sql
            .exec<{ text: string }>("SELECT text FROM said ORDER BY seq")
            .toArray()
            .map((r) => r.text),
        ).toEqual([
          "Moving the carriers. One server runs it. It is fine.",
          "",
          "Writing the guide",
        ]);
      },
    );
  });

  it("holds the longest status an older caller could send, with all it was assuming in its words", () => {
    const repo = "o".repeat(39) + "/" + "r".repeat(100);
    const words = Status.wordsOf("t".repeat(500), {
      issue: repo + ":" + "p".repeat(497) + ".md",
      assuming: Array.from({ length: 5 }, () => "b".repeat(300)),
    });
    expect(words.length).toBeLessThanOrEqual(Status.MAX_TEXT);
    // Named already, it isn't named twice; a status that says nothing stays refused.
    expect(Status.wordsOf("On mona/kiosk#7.", { issue: "mona/kiosk#7" })).toBe(
      "On mona/kiosk#7.",
    );
    expect(Status.wordsOf(" ", { issue: "mona/kiosk#7" })).toBe("");
  });

  it("tells an agent what those around it said: its maker, those beside it, and the ones it made", async () => {
    const home = tenantName("person");
    const id = (n: number): number => 2 ** 40 + 600 + n;
    const agent: Caller = {
      kind: "service",
      iss: "mcp",
      purpose: "status",
      for: null,
      on: "agent",
    };
    const put = (made: readonly (readonly [number, readonly number[]])[]) =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) => {
          for (const [accountId, chain] of made)
            state.storage.sql.exec(
              "INSERT OR REPLACE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, 'Bot', '', ?, ?)",
              accountId,
              "mona/a" + String(accountId),
              A.person,
              JSON.stringify(chain),
            );
        },
      );
    const says = (agentId: number, creatorId: number, text: string) =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const s = StatusSql.insert(sql, {
            text,
            copies: [],
            issue: { repoId: 9001, repo: "elsewhere/secret", number: 1 },
            at: 5,
            agentId,
            creatorId,
            session: null,
          });
          DirectorySql.setSaid(sql, agentId, s.id);
          return s.id;
        },
      );
    const around = (): Promise<unknown> =>
      ok(home, "GET", "/statuses/around", agent);
    // Made by an agent, with one beside it, one it made, and one its maker's maker made.
    const maker = id(1);
    await put([
      [maker, [A.person]],
      [A.agent, [maker, A.person]],
      [id(2), [maker, A.person]],
      [id(3), [maker, A.person]],
      [id(4), [A.agent, maker, A.person]],
      [id(5), [A.person]],
    ]);
    await says(maker, A.person, "Planning");
    await says(id(3), maker, "Measuring");
    const gone = await says(id(4), A.agent, "A secret");
    await says(id(5), A.person, "Not beside");
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Moving the carriers",
      issue: null,
    });
    await ok(home, "DELETE", "/statuses/" + String(gone), as("person"));
    const readsIssues = async (): Promise<unknown> =>
      Reflect.get(Object(await around()), "readsIssues");
    const limits = (sql: string, ...args: string[]) =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ limits: string }>(sql, ...args, A.agent)
            .one().limits,
      );
    // Its grant, as its home keeps it, says whether it reads issues.
    const was = await limits(
      "SELECT limits FROM agent_grants WHERE account_id = ?",
    );
    const set = (issues: string | undefined): Promise<string> =>
      limits(
        "UPDATE agent_grants SET limits = ? WHERE account_id = ? RETURNING limits",
        JSON.stringify({
          ...Object(JSON.parse(was)),
          scopes: {
            metadata: "read",
            ...(issues === undefined ? {} : { issues }),
          },
        }),
      );
    await set(undefined);
    expect(await readsIssues()).toBe(false);
    await set("read");
    expect(await readsIssues()).toBe(true);
    expect(await around()).toMatchObject({
      own: { text: "Moving the carriers" },
      maker: { accountId: maker, status: { text: "Planning" } },
      beside: {
        agents: [
          {
            agentId: id(3),
            // Named with its repository, for the front to judge.
            status: { text: "Measuring", issue: { repoId: 9001 } },
          },
          { agentId: id(2), status: null },
        ],
        total: 2,
        capped: false,
      },
      made: { agents: [{ agentId: id(4), status: null }], total: 1 },
    });
    const beside = await ok(home, "GET", "/statuses/beside?limit=1", agent);
    expect(beside).toMatchObject({
      statuses: [{ agentId: A.agent }],
      next: expect.any(Number) as unknown,
    });
    expect(
      await ok(
        home,
        "GET",
        "/statuses/beside?limit=9&before=" +
          String(Reflect.get(Object(beside), "next")),
        agent,
      ),
    ).toMatchObject({ statuses: [{ text: "Measuring" }], next: null });
    // More than a list holds: the rest are counted.
    await put(
      Array.from({ length: 60 }, (_, n) => [id(100 + n), [maker, A.person]]),
    );
    const many = await around();
    const list: unknown = Reflect.get(
      Object(Reflect.get(Object(many), "beside")),
      "agents",
    );
    expect(Array.isArray(list) ? list.length : 0).toBe(40);
    expect(many).toMatchObject({ beside: { total: 62, capped: false } });
    // A person made it: those that person made directly, and not their agents'.
    await put([[A.agent, [A.person]]]);
    expect(await around()).toMatchObject({
      maker: { accountId: A.person, status: null },
      beside: {
        agents: [
          { agentId: id(5), status: { text: "Not beside" } },
          { agentId: maker, status: { text: "Planning" } },
        ],
        total: 2,
      },
    });
    // Only through the front that leaves out what the agent can't read, and only an agent of here.
    for (const path of ["/statuses/around", "/statuses/beside"]) {
      const bare = await call(home, "GET", path, as("agent"));
      expect(bare.status).toBeGreaterThanOrEqual(400);
      await bare.text();
      for (const on of ["person", "orgAgent"] as const) {
        const other = await call(home, "GET", path, { ...agent, on });
        expect(other.status).toBe(404);
        await other.text();
      }
    }
  });

  it("tells an agent its last status and what it did since, wherever it acted, for the plugin", async () => {
    const home = tenantName("person");
    const agent: Caller = {
      kind: "service",
      iss: "mcp",
      purpose: "status",
      for: null,
      on: "agent",
    };
    const now = Date.now();
    const said = await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const s = StatusSql.insert(state.storage.sql, {
          text: "Moving the carriers",
          copies: [],
          issue: null,
          at: now - 10 * 60_000,
          agentId: A.agent,
          creatorId: A.person,
          session: null,
        });
        DirectorySql.setSaid(state.storage.sql, A.agent, s.id);
        return s.id;
      },
    );
    const event = (
      seq: number,
      minutesAgo: number,
      kind: string,
      more: Partial<Ingest.StreamEvent & { type: "feed/event" }>,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at: now - minutesAgo * 60_000,
      repoId: REPOS.personRepo,
      actorId: A.agent,
      actorHome: A.person,
      kind,
      payload: {},
      involved: [],
      subject: null,
      title: null,
      ...more,
    });
    await deliver(home, { kind: "repo", id: REPOS.personRepo }, [
      // Before it said so: not since.
      event(2, 20, "issues.comment_created", {}),
      event(3, 5, "refs.pushed", {
        payload: {
          ref: "refs/heads/carriers",
          old: "0".repeat(40),
          new: "a".repeat(40),
        },
        subject: { kind: "ref", id: "refs/heads/carriers" },
      }),
      event(4, 2, "issues.opened", {
        subject: { kind: "issue", id: "9" },
        title: "Carriers drop on retry",
      }),
      // A comment and a review are about the issue or pull request they're on, not their own ids.
      event(5, 1.5, "issues.comment_created", {
        subject: { kind: "issue-comment", id: "41" },
        payload: { issue: 9, isPull: false },
      }),
      event(6, 1.2, "issues.comment_created", {
        subject: { kind: "issue-comment", id: "42" },
        payload: { issue: 3, isPull: true },
      }),
      event(7, 1, "pulls.review_submitted", {
        subject: { kind: "review", id: "1" },
        payload: { pull: 3, state: "APPROVED" },
      }),
      // githost noticed it, under the agent's name: not something the agent did.
      event(8, 0.5, "overlap.found", {
        subject: { kind: "ref", id: "refs/heads/carriers" },
        payload: { ref: "refs/heads/carriers", otherRef: "refs/heads/queue" },
      }),
      // Its push's workflow run, job, check run and suite carry it as their actor, but githost ran
      // them: listed, they read "queued issue #1215" (githost#80).
      event(9, 0.4, "runs.requested", { subject: { kind: "run", id: "1214" } }),
      event(10, 0.3, "jobs.queued", { subject: { kind: "job", id: "1215" } }),
      event(11, 0.2, "checks.created", {
        subject: { kind: "check", id: "1215" },
      }),
      event(12, 0.1, "suites.completed", {
        subject: { kind: "suite", id: "536" },
      }),
    ]);
    const since = await ok(home, "GET", "/statuses/since", agent);
    expect(since).toMatchObject({
      own: { id: said, text: "Moving the carriers" },
      acted: [
        { kind: "pulls.review_submitted", subject: { kind: "pull", id: "3" } },
        { kind: "issues.comment_created", subject: { kind: "pull", id: "3" } },
        { kind: "issues.comment_created", subject: { kind: "issue", id: "9" } },
        {
          kind: "issues.opened",
          repoId: REPOS.personRepo,
          subject: { kind: "issue", id: "9" },
          title: "Carriers drop on retry",
          head: null,
        },
        {
          kind: "refs.pushed",
          subject: { kind: "ref", id: "refs/heads/carriers" },
          head: "a".repeat(40),
        },
      ],
      more: false,
    });
    // Only the agent itself, through mcp.
    for (const on of ["person", "orgAgent"] as const) {
      const other = await call(home, "GET", "/statuses/since", {
        ...agent,
        on,
      });
      expect(other.status).toBe(404);
      await other.text();
    }
    const bare = await call(home, "GET", "/statuses/since", as("agent"));
    expect(bare.status).toBeGreaterThanOrEqual(400);
    await bare.text();
  });

  it("says what an agent is waiting on, from its pull requests, mentions and messages, until each is answered", async () => {
    const home = tenantName("person");
    const agent: Caller = {
      kind: "service",
      iss: "mcp",
      purpose: "status",
      for: null,
      on: "agent",
    };
    const now = Date.now();
    const repoId = REPOS.personRepo;
    const hours = (n: number): number => now - n * 3600_000;
    let seq = 1;
    const tell = (...events: object[]) =>
      deliver(
        home,
        { kind: "repo", id: repoId },
        events.map((e) => ({ ...e, seq: ++seq }) as Ingest.StreamEvent),
      );
    const waits = async (): Promise<unknown> =>
      ((await ok(home, "GET", "/waiting", agent)) as { waiting: unknown })
        .waiting;
    const wrote = (
      actor: Account,
      number: number,
      mentions: readonly number[],
      at: number,
    ) => ({
      type: "feed/event",
      at,
      repoId,
      actorId: A[actor],
      actorHome: actor === "agent" ? A.person : null,
      kind: "issues.comment_created",
      payload: { issue: number, isPull: false },
      involved: mentions,
      subject: { kind: "issue-comment", id: String(seq) },
      title: null,
    });
    let updated = hours(2);
    const pull = (number: number, has: object, more: object = {}) => ({
      type: "review/upsert",
      added: { mentioned: [], commenter: null },
      at: updated,
      entry: {
        repoId,
        number,
        kind: "pull",
        state: "open",
        title: "Carriers",
        authorId: A.agent,
        involved: [],
        assignees: [],
        requested: [],
        labelIds: [],
        parent: null,
        typeId: null,
        createdAt: 0,
        closedAt: null,
        mergedAt: null,
        queue: null,
        updatedAt: ++updated,
        comments: 0,
        pull: {
          baseRef: "main",
          draft: false,
          reviewState: "none",
          mergeable: "clean",
          waitingOn: { kind: "author", accounts: [A.agent] },
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          revision: 1,
          verdicts: [],
          failingRequired: [],
          failingUrls: [],
          checks: "passing",
          ...has,
        },
        ...more,
      },
    });
    expect(await waits()).toEqual([]);

    // Its pull requests: its own move waits on nobody; a review, a check and a merge do.
    await tell(pull(3, {}));
    expect(await waits()).toEqual([]);
    const reviewers = { kind: "reviewers", accounts: [A.person] };
    await tell(pull(3, { waitingOn: reviewers }));
    expect(await waits()).toEqual([{ on: "review", person: true }]);
    // Waiting on reviewers, with nobody asked: nobody is coming.
    await tell(pull(3, { waitingOn: { kind: "reviewers", accounts: [] } }));
    expect(await waits()).toEqual([]);
    await tell(pull(3, { checks: "pending" }));
    expect(await waits()).toEqual([{ on: "check", person: false }]);
    const queue = { base: "main", seq: 1, state: "queued", enqueuedAt: now };
    await tell(pull(3, {}, { queue }));
    expect(await waits()).toEqual([{ on: "merge", person: false }]);
    await tell(pull(3, {}, { queue: { ...queue, state: "failed" } }));
    expect(await waits()).toEqual([]);
    await tell(pull(3, { waitingOn: reviewers }, { state: "merged" }));
    expect(await waits()).toEqual([]);

    // A mention: until the one mentioned writes there, and no other does for them; a day at most.
    await tell(wrote("agent", 9, [A.person, A.agent], hours(3)));
    expect(await waits()).toEqual([{ on: "mention", person: true }]);
    await tell(wrote("member", 9, [], hours(2)));
    await tell(wrote("person", 8, [], hours(2)));
    expect(await waits()).toEqual([{ on: "mention", person: true }]);
    await tell(wrote("person", 9, [], hours(2)));
    expect(await waits()).toEqual([]);
    await tell(wrote("agent", 9, [A.person], hours(25)));
    expect(await waits()).toEqual([]);
    // A person and an agent asked: not people's alone to move, until the agent has written.
    await tell(wrote("agent", 10, [A.person, A.orgAgent], hours(1)));
    expect(await waits()).toEqual([{ on: "mention", person: false }]);
    await tell(wrote("orgAgent", 10, [], hours(1)));
    expect(await waits()).toEqual([{ on: "mention", person: true }]);
    await tell(wrote("person", 10, [], hours(1)));
    expect(await waits()).toEqual([]);
    // Closed, nobody is waited for there.
    await tell(wrote("agent", 3, [A.person], hours(1)));
    expect(await waits()).toEqual([{ on: "mention", person: true }]);
    await tell(pull(3, {}, { state: "merged" }));
    expect(await waits()).toEqual([]);

    // A message: while the agent had the last word, a day at most.
    const say = (id: string, at: number, sent: boolean, other: Account) =>
      ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
        messages: [
          {
            id,
            at,
            accountId: A.agent,
            direction: sent ? "sent" : "received",
            fromId: sent ? A.agent : A[other],
            fromKind: sent || other === "orgAgent" ? "agent" : "user",
            toId: sent ? A[other] : A.agent,
            toKind: !sent || other === "orgAgent" ? "agent" : "user",
            text: "Which carrier first?",
            session: null,
            steering: false,
          },
        ],
        heard: [],
      });
    await say("w1", hours(25), true, "member");
    expect(await waits()).toEqual([]);
    await say("w2", hours(3), true, "person");
    expect(await waits()).toEqual([{ on: "message", person: true }]);
    await say("w3", hours(2), true, "orgAgent");
    expect(await waits()).toEqual([{ on: "message", person: false }]);
    await say("w4", hours(1), false, "orgAgent");
    expect(await waits()).toEqual([{ on: "message", person: true }]);
    await say("w5", hours(1), false, "person");
    expect(await waits()).toEqual([]);

    // Only the agent itself, at its home.
    const other = await call(home, "GET", "/waiting", {
      ...agent,
      on: "person",
    });
    expect(other.status).toBe(404);
    await other.text();

    // However much there is, at most 25 rows: the goal's own read has the rest of the 30.
    for (let n = 20; n < 40; n++) {
      await tell(pull(n, { waitingOn: reviewers }, { queue }));
      await tell(wrote("agent", n, [A.person], hours(1)));
      await say("x" + String(n), hours(1), n % 2 === 0, "person");
    }
    const read = await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const cursors = [
          sql.exec(
            "SELECT json_extract(v.pull, '$.waitingOn') FROM reviews v INDEXED BY reviews_author_open " +
              "LEFT JOIN review_queue q ON q.repo_id = v.repo_id AND q.number = v.number " +
              "WHERE v.author_id = ? AND v.kind = 'pull' AND v.state = 'open' AND v.pull IS NOT NULL " +
              "ORDER BY v.updated_at DESC LIMIT 5",
            A.agent,
          ),
          sql.exec(
            "SELECT other_id, direction FROM timeline_message WHERE account_id = ? AND at >= ? " +
              "ORDER BY at DESC, seq DESC LIMIT 8",
            A.agent,
            hours(24),
          ),
          sql.exec(
            "SELECT account_id FROM mention_asked WHERE asker_id = ? AND at >= ? LIMIT 1",
            A.agent,
            hours(24),
          ),
        ];
        return cursors.map((c) => (c.toArray(), c.rowsRead));
      },
    );
    console.log("waiting rows read", read);
    expect(read.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(25);

    // When its own writes fail (here, for want of their table), whatever they came with is kept; and
    // the answer fails rather than say nothing is pending, so the plugin lets the agent rest.
    const inHome = <T>(read: (sql: SqlStorage) => T): Promise<T> =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) =>
          read(state.storage.sql),
      );
    const kept = () =>
      inHome((sql) => ({
        events: sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM feed_events")
          .one().n,
        merged: sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM reviews WHERE state = 'merged'",
          )
          .one().n,
      }));
    const before = await kept();
    await inHome((sql) => sql.exec("DROP TABLE mention_asked").toArray());
    await tell(wrote("agent", 9, [A.person], hours(1)));
    await tell(pull(20, {}, { state: "merged" }));
    expect(await kept()).toEqual({
      events: before.events + 1,
      merged: before.merged + 1,
    });
    const unknown = await call(home, "GET", "/waiting", agent);
    expect(unknown.status).toBeGreaterThanOrEqual(500);
    await unknown.text();

    // A home from before this aspect, holding pull requests: its next start adds the table and the
    // index, and the answer reads the pull requests it already had.
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("DROP INDEX reviews_author_open");
        state.storage.sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'waiting'",
        );
        applyAspectMigrations(state.storage, WaitingSql.migrations);
      },
    );
    const upgraded = await call(home, "GET", "/waiting", agent);
    expect(upgraded.status).toBe(200);
    await upgraded.text();
    await tell({
      type: "repo/removed",
      at: now,
      repoId,
      why: "repository-purged",
      cause: null,
    });
    expect(
      await inHome((sql) =>
        sql.exec("SELECT 1 FROM reviews WHERE repo_id = ?", repoId).toArray(),
      ),
    ).toEqual([]);
  });

  it("keeps an agent's messages both ways and reads them with its statuses and pushes, newest first", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const now = Date.now();
    const message = (
      id: string,
      minutesAgo: number,
      direction: "sent" | "received",
      text: string,
    ): Timeline.Recorded => ({
      id,
      at: now - minutesAgo * 60_000,
      accountId: A.agent,
      direction,
      fromId: direction === "sent" ? A.agent : A.person,
      fromKind: direction === "sent" ? "agent" : "user",
      toId: direction === "sent" ? A.person : A.agent,
      toKind: direction === "sent" ? "user" : "agent",
      text,
      session: direction === "sent" ? "s-1" : null,
      // The person's note came through a program of theirs (githost#112).
      via: direction === "received" ? "agent-programs" : null,
      steering: direction === "received",
    });
    const recorded = await ok(
      home,
      "POST",
      "/timeline/messages",
      repoSvc("timeline"),
      {
        messages: [
          message("m1", 30, "received", "Move the carriers first."),
          message("m2", 10, "sent", "Done: carriers moved.\nNext, retries."),
          // Not an agent homed here: left out.
          {
            ...message("m3", 5, "received", "Hello"),
            accountId: A.orgAgent,
            toId: A.orgAgent,
          },
        ],
        heard: [],
      },
    );
    expect(recorded).toEqual({ recorded: 2 });
    // Recording again changes nothing.
    expect(
      await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
        messages: [message("m1", 30, "received", "Move the carriers first.")],
        heard: [],
      }),
    ).toEqual({ recorded: 0 });
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Moving the carriers",
      issue: null,
    });
    await deliver(home, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "feed/event",
        seq: 2,
        at: now - 20 * 60_000,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "refs.pushed",
        payload: {
          ref: "refs/heads/carriers",
          old: "0".repeat(40),
          new: "a".repeat(40),
        },
        involved: [],
        subject: { kind: "ref", id: "refs/heads/carriers" },
        title: null,
      },
    ]);
    const all = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("person"),
    )) as Timeline.Page;
    expect(all.events.map((e) => e.kind)).toEqual([
      "status",
      "message",
      "push",
      "message",
    ]);
    expect(all.events[1]).toMatchObject({
      kind: "message",
      direction: "sent",
      text: "Done: carriers moved.\nNext, retries.",
      session: "s-1",
      via: null,
    });
    expect(all.events[3]).toMatchObject({
      kind: "message",
      direction: "received",
      via: "agent-programs",
    });
    expect(all.events[2]).toMatchObject({
      kind: "push",
      ref: "refs/heads/carriers",
      before: null,
      after: "a".repeat(40),
    });
    // Paged at any size, each event once and in order.
    const seen: string[] = [];
    let before: string | null = null;
    do {
      const page = (await ok(
        home,
        "GET",
        "/timeline?accountId=" +
          String(A.agent) +
          "&limit=1" +
          (before === null ? "" : "&before=" + before),
        as("agent"),
      )) as Timeline.Page;
      seen.push(...page.events.map((e) => e.id));
      before = page.next;
    } while (before !== null);
    expect(seen).toEqual(all.events.map((e) => e.id));
    // A lead's agents together: the ones it made.
    const made = (await ok(
      home,
      "GET",
      "/timeline?creatorId=" + String(A.person) + "&kinds=message",
      as("person"),
    )) as Timeline.Page;
    expect(made.events.map((e) => e.id)).toEqual(
      all.events.filter((e) => e.kind === "message").map((e) => e.id),
    );
    const whole = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("person"),
    )) as Timeline.Page;
    // A set of agents, each read as one agent's; and every agent here, for the owners.
    for (const q of ["agentIds=" + String(A.agent), "all=1"]) {
      const set = (await ok(
        home,
        "GET",
        "/timeline?" + q,
        as("person"),
      )) as Timeline.Page;
      expect(set.events.map((e) => e.id)).toEqual(
        whole.events.map((e) => e.id),
      );
    }
    // A set reads those the caller reads and leaves out the rest: one not here yet, or not theirs.
    const unknown = (await ok(
      home,
      "GET",
      "/timeline?agentIds=" + String(A.agent) + ",987654",
      as("person"),
    )) as Timeline.Page;
    expect(unknown.events.map((e) => e.id)).toEqual(
      whole.events.map((e) => e.id),
    );
    const outsider = (await ok(
      home,
      "GET",
      "/timeline?agentIds=" + String(A.agent),
      as("member"),
    )) as Timeline.Page;
    expect(outsider.events).toEqual([]);
    const notMine = await call(home, "GET", "/timeline?all=1", as("agent"));
    expect(notMine.status).toBe(404);
    await notMine.text();
    // The other end reads their conversation alone.
    const theirs = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&with=" + String(A.person),
      as("person"),
    )) as Timeline.Page;
    expect(theirs.events.map((e) => e.kind)).toEqual(["message", "message"]);
    // One who isn't the agent's supervisor reads only what they said to each other.
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [
        {
          ...message("m4", 1, "received", "Could you review #3?"),
          fromId: A.member,
          steering: false,
        },
      ],
      heard: [],
    });
    const member = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&with=" + String(A.member),
      as("member"),
    )) as Timeline.Page;
    expect(member.events).toMatchObject([
      { kind: "message", text: "Could you review #3?" },
    ]);
    const wider = await call(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("member"),
    );
    expect(wider.status).toBe(404);
    await wider.text();
    // Someone else reads nothing, not even naming themself as the other end.
    for (const q of ["", "&with=" + String(A.stranger)]) {
      const other = await call(
        home,
        "GET",
        "/timeline?accountId=" + String(A.agent) + q,
        as("stranger"),
      );
      expect(other.status).toBe(404);
      await other.text();
    }
  });

  it("reads an agent's messages to its chain alone: not to an organization's owner outside it, nor a fine-grained token", async () => {
    const home = tenantName("org");
    await deliver(home, { kind: "account", id: A.orgAgent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.orgAgent,
        chain: [A.member],
      },
    ]);
    const told = (id: string, from: number, text: string) => ({
      id,
      at: Date.now() - 60_000,
      accountId: A.orgAgent,
      direction: "received",
      fromId: from,
      fromKind: "user",
      toId: A.orgAgent,
      toKind: "agent",
      text,
      session: null,
      steering: true,
    });
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [
        told("w1", A.member, "words from its maker"),
        told("w2", A.person, "words from an owner"),
      ],
      heard: [],
    });
    await ok(home, "POST", "/statuses", as("orgAgent"), {
      text: "On it",
      issue: null,
      assuming: [],
    });
    const of = "/timeline?accountId=" + String(A.orgAgent);
    const words = (page: Timeline.Page): string[] =>
      page.events.flatMap((e) => (e.kind === "message" ? [e.text] : [])).sort();
    const read = async (who: Account, q = of): Promise<Timeline.Page> =>
      (await ok(home, "GET", q, as(who))) as Timeline.Page;
    const both = ["words from an owner", "words from its maker"];
    expect(words(await read("orgAgent"))).toEqual(both);
    expect(words(await read("member"))).toEqual(both);
    // An owner outside the chain: the rest of the list, and what they said to it themselves,
    // however they ask.
    for (const q of [
      of,
      "/timeline?all=1",
      "/timeline?agentIds=" + String(A.orgAgent),
      of + "&with=" + String(A.person),
    ])
      expect(words(await read("person", q)), q).toEqual([
        "words from an owner",
      ]);
    expect((await read("person")).events.map((e) => e.kind)).toContain(
      "status",
    );
    expect(
      words(await read("person", of + "&with=" + String(A.member))),
    ).toEqual([]);
    // A fine-grained token for every repository reads the list and none of its messages.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("member"),
        token: {
          id: "t1",
          scopes: { metadata: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    const narrow = await env.TenantDomain.getByName(home).fetch(
      "https://tenant.local" + of,
      { headers: { Authorization: "Bearer " + seal } },
    );
    expect(narrow.status).toBe(200);
    const page: Timeline.Page = await narrow.json();
    expect(words(page)).toEqual([]);
    expect(page.events.map((e) => e.kind)).toContain("status");
  });

  it("reads an agent's messages to whoever adopts it from then on, and to its maker no more, but for what each said to it", async () => {
    const home = tenantName("org");
    const now = Date.now();
    const chain = (seq: number, at: number, of: number[] | "unreadable") =>
      deliver(home, { kind: "account", id: A.orgAgent }, [
        {
          type: "account/chain",
          seq,
          at,
          accountId: A.orgAgent,
          chain: of,
        },
      ]);
    await chain(3, now - 50_000, [A.member]);
    const told = (id: string, from: number, ago: number) => ({
      id,
      at: now - ago,
      accountId: A.orgAgent,
      direction: "received",
      fromId: from,
      fromKind: "user",
      toId: A.orgAgent,
      toKind: "agent",
      text: id,
      session: null,
      steering: true,
    });
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [
        told("maker before", A.member, 40_000),
        told("owner before", A.person, 39_000),
        told("maker after", A.member, 20_000),
        told("owner after", A.person, 19_000),
      ],
      heard: [],
    });
    const words = async (who: Account, q = ""): Promise<string[]> => {
      const page = (await ok(
        home,
        "GET",
        "/timeline?accountId=" + String(A.orgAgent) + q,
        as(who),
      )) as Timeline.Page;
      return page.events.flatMap((e) => (e.kind === "message" ? [e.text] : []));
    };
    const all = ["owner after", "maker after", "owner before", "maker before"];
    expect(await words("member")).toEqual(all);

    // The owner adopts it 30 seconds ago, between the two pairs.
    await chain(4, now - 30_000, [A.person]);
    const adopter = ["owner after", "maker after", "owner before"];
    expect(await words("person")).toEqual(adopter);
    expect(await words("person", "&with=" + String(A.member))).toEqual([
      "maker after",
    ]);
    expect(await words("person", "&with=" + String(A.person))).toEqual([
      "owner after",
      "owner before",
    ]);
    expect(await words("person", "&told=steering&kinds=message")).toEqual(
      adopter,
    );
    expect(await words("orgAgent")).toEqual(all);

    // A chain that can't be read, then the same one again, opens nothing from before.
    await chain(5, now - 10_000, "unreadable");
    expect(await words("person")).toEqual(["owner after", "owner before"]);
    await chain(6, now - 9_000, [A.person]);
    expect(await words("person")).toEqual(adopter);
    // With no chain kept and no record of one, as after one that never arrived: whoever is named reads
    // from then, since the agent was already spoken to.
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_i, state: DurableObjectState) => {
        state.storage.sql.exec(
          "DELETE FROM account_chain_since WHERE account_id = ?",
          A.orgAgent,
        );
        state.storage.sql.exec(
          "UPDATE accounts SET chain = NULL WHERE account_id = ?",
          A.orgAgent,
        );
      },
    );
    await chain(7, now - 8_000, [A.person]);
    expect(await words("person")).toEqual(["owner after", "owner before"]);
    // Back to its maker: from then on, with what they said themselves.
    await chain(8, now - 5_000, [A.member]);
    expect(await words("member")).toEqual(["maker after", "maker before"]);
  });

  it("reads an agent's stream: its statuses and the notes that steer it, each with when it heard it", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const now = Date.now();
    const note = (
      id: string,
      minutesAgo: number,
      fromId: number,
      steering: boolean,
      text: string,
    ): Timeline.Recorded => ({
      id,
      at: now - minutesAgo * 60_000,
      accountId: A.agent,
      direction: "received",
      fromId,
      fromKind: "user",
      toId: A.agent,
      toKind: "agent",
      text,
      session: null,
      via: null,
      steering,
    });
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [
        note("n1", 30, A.person, true, "Move the carriers first."),
        note("n2", 20, A.member, false, "Could you review #3?"),
        note("n3", 10, A.person, true, "And then the retries."),
      ],
      // Heard in the order the outbox carries it: after the message is here.
      heard: [
        { id: "n1", accountId: A.agent, at: now - 25 * 60_000, session: "s-1" },
      ],
    });
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Moving the carriers",
      issue: null,
    });
    const stream = async () =>
      (await ok(
        home,
        "GET",
        "/timeline?accountId=" +
          String(A.agent) +
          "&kinds=status,message&told=steering",
        as("person"),
      )) as Timeline.Page;
    const first = await stream();
    // The teammate's message isn't a note that steers it.
    expect(
      first.events.map((e) =>
        e.kind === "message" ? [e.text, e.heard] : [e.kind],
      ),
    ).toEqual([
      ["status"],
      ["And then the retries.", null],
      ["Move the carriers first.", { at: now - 25 * 60_000, session: "s-1" }],
    ]);
    expect(first.unheard).toBe(1);
    // Its newest status comes with one agent's whole read, however far back the page reaches.
    expect(first.latest).toMatchObject({ text: "Moving the carriers" });
    const notes = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=message&limit=1",
      as("person"),
    )) as Timeline.Page;
    expect(notes.events.map((e) => e.kind)).toEqual(["message"]);
    expect(notes.latest).toMatchObject({ text: "Moving the carriers" });
    // Heard once: a second word of it changes nothing.
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [],
      heard: [
        { id: "n3", accountId: A.agent, at: now - 5 * 60_000, session: "s-2" },
        { id: "n3", accountId: A.agent, at: now - 1 * 60_000, session: "s-3" },
      ],
    });
    const after = await stream();
    expect(after.unheard).toBe(0);
    expect(after.events[1]).toMatchObject({
      heard: { at: now - 5 * 60_000, session: "s-2" },
    });
    // A set of agents has no count: it's one agent's.
    const set = (await ok(
      home,
      "GET",
      "/timeline?agentIds=" + String(A.agent),
      as("person"),
    )) as Timeline.Page;
    expect(set.unheard).toBe(null);
    const bad = await call(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&told=everyone",
      as("person"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("reads what was done to an agent, from the audit log's copies, in its timeline", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const now = Date.now();
    const entry = (
      act: string,
      minutesAgo: number,
      what: string,
      on: { kind: string; id: number },
      before: Record<string, unknown> | null,
      after: Record<string, unknown> | null,
    ): string =>
      JSON.stringify({
        v: 1,
        act,
        at: now - minutesAgo * 60_000,
        by: { kind: "user", id: A.person, owner: null, chain: [] },
        admin: false,
        through: { kind: "signed-in", id: null, session: null },
        from: null,
        what,
        who: { kind: "account", id: on.id },
        on,
        before,
        after,
      });
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const copies = [
          entry("act-goal", 15, "goal", { kind: "agent", id: A.agent }, null, {
            session: "s-1",
            version: 1,
            set: true,
          }),
          entry("act-stop", 5, "stop", { kind: "agent", id: A.agent }, null, {
            at: now - 5 * 60_000,
            by: A.person,
            rank: 0,
          }),
          // Another agent's, and the account's own reach: not this agent's acts.
          entry(
            "act-other",
            4,
            "stop",
            { kind: "agent", id: A.orgAgent },
            null,
            {},
          ),
          entry(
            "act-token",
            3,
            "token",
            { kind: "account", id: A.agent },
            null,
            {},
          ),
        ];
        copies.forEach((e, i) =>
          AuditSql.insertCopy(
            state.storage.sql,
            "a" + String(A.agent),
            { seq: i + 1, entry: e, names: [] },
            now,
          ),
        );
      },
    );
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Stopped; saving my work",
      issue: null,
    });
    const all = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("person"),
    )) as Timeline.Page;
    expect(all.events.map((e) => e.kind)).toEqual(["status", "act", "act"]);
    expect(all.events[1]).toMatchObject({
      kind: "act",
      agentId: A.agent,
      act: "act-stop",
      what: "stop",
      by: { kind: "user", id: A.person },
      admin: false,
      session: null,
      why: null,
      before: null,
      after: { by: A.person },
    });
    expect(all.events[2]).toMatchObject({
      what: "goal",
      after: { session: "s-1", version: 1 },
    });
    // Acts alone; and paged one at a time, each once and in order.
    const acts = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=act",
      as("agent"),
    )) as Timeline.Page;
    expect(acts.events.map((e) => e.id)).toEqual(
      all.events.filter((e) => e.kind === "act").map((e) => e.id),
    );
    // Acts of one `what` only, other kinds as they were: the stop's act, not the goal's.
    const stops = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=act,status&what=stop",
      as("person"),
    )) as Timeline.Page;
    expect(stops.events.map((e) => e.id)).toEqual([
      all.events[0]?.id,
      all.events[1]?.id,
    ]);
    expect(
      (
        await call(
          home,
          "GET",
          "/timeline?accountId=" + String(A.agent) + "&what=Not%20one",
          as("person"),
        )
      ).status,
    ).toBe(400);
    const seen: string[] = [];
    let before: string | null = null;
    do {
      const page = (await ok(
        home,
        "GET",
        "/timeline?accountId=" +
          String(A.agent) +
          "&limit=1" +
          (before === null ? "" : "&before=" + before),
        as("person"),
      )) as Timeline.Page;
      seen.push(...page.events.map((e) => e.id));
      before = page.next;
    } while (before !== null);
    expect(seen).toEqual(all.events.map((e) => e.id));
    // The other end of a conversation reads messages only, never acts.
    const stranger = await call(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=act",
      as("stranger"),
    );
    expect(stranger.status).toBe(404);
    await stranger.text();
  });

  it("keeps an agent's session moments, lists them in its timeline, and tells each status how its session stands", async () => {
    const home = tenantName("person");
    const agentStream = { kind: "account" as const, id: A.agent };
    // Earlier tests used this agent's stream: number on from where it stands.
    const { acked } = (await deliver(home, agentStream, [])) as {
      acked: number;
    };
    const n = (k: number) => acked + k;
    await deliver(home, agentStream, [
      {
        type: "account/chain",
        seq: n(1),
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const now = Date.now();
    const said = (session: string | null, text: string, minutesAgo: number) =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) =>
          StatusSql.insert(state.storage.sql, {
            text,
            copies: [],
            issue: null,
            at: now - minutesAgo * 60_000,
            agentId: A.agent,
            creatorId: A.person,
            session,
          }).id,
      );
    const moment = (
      seq: number,
      minutesAgo: number,
      session: string,
      m: Ingest.SessionMoment,
      why: Ingest.SessionWhy | null,
      more: { until?: number; detail?: string; by?: number } = {},
    ): Ingest.StreamEvent => ({
      type: "account/session",
      seq,
      at: now - minutesAgo * 60_000,
      accountId: A.agent,
      session,
      moment: m,
      why,
      until: more.until ?? null,
      detail: more.detail ?? null,
      by: more.by ?? null,
    });
    // The old session ended unasked; the new one waits on a limit, then is back.
    const first = await deliver(home, agentStream, [
      moment(n(2), 120, "s-old", "started", null),
      moment(n(3), 100, "s-old", "ended", "runner-lost", {
        detail: "githost couldn't run it: every container is in use",
      }),
      moment(n(4), 60, "s-new", "started", null),
      moment(n(5), 40, "s-new", "waiting", "limit", {
        until: now - 20 * 60_000,
      }),
    ]);
    expect(first).toEqual({ acked: n(5), refused: [] });
    await said("s-old", "Waiting for its deploy", 110);
    await said("s-new", "Landing the fix", 50);
    await said(null, "Said with my own token", 45);
    const list = async () =>
      (
        (await ok(
          home,
          "GET",
          "/statuses?accountId=" + String(A.agent),
          as("person"),
        )) as { statuses: Status.Val[] }
      ).statuses;
    const byText = (all: Status.Val[]) =>
      new Map(all.map((s) => [s.text, s.sessionNow]));
    let now1 = byText(await list());
    expect(now1.get("Waiting for its deploy")).toMatchObject({
      moment: "ended",
      why: "runner-lost",
    });
    expect(now1.get("Landing the fix")).toMatchObject({
      moment: "waiting",
      why: "limit",
      until: now - 20 * 60_000,
    });
    expect(now1.get("Said with my own token")).toBeNull();
    // The agent's newest moment, whichever session: the old status's agent is in a newer session now.
    const old = (await list()).find((x) => x.text === "Waiting for its deploy");
    expect(old?.agentNow).toMatchObject({
      session: "s-new",
      moment: "waiting",
    });
    // Back at work: the same status now reads as said in a live session.
    await deliver(home, agentStream, [
      moment(n(6), 20, "s-new", "resumed", null),
    ]);
    now1 = byText(await list());
    expect(now1.get("Landing the fix")).toMatchObject({
      moment: "resumed",
      why: null,
    });
    // A failed turn leaves it asleep: the owner's list of agents says so, with its cause, though its
    // Account sent the turn's own text (one queued before it kept that to itself).
    await deliver(home, agentStream, [
      moment(n(7), 10, "s-new", "failed", "turn", {
        detail: "API Error: 529 overloaded",
      }),
    ]);
    const listed = (await ok(home, "GET", "/feed/agents", as("person"))) as {
      agents: { agentId: number; now: unknown }[];
    };
    expect(listed.agents.find((a) => a.agentId === A.agent)?.now).toEqual({
      session: "s-new",
      moment: "failed",
      why: "turn",
      until: null,
      detail: "Claude was unavailable (529)",
      by: null,
      at: now - 10 * 60_000,
    });
    expect(byText(await list()).get("Landing the fix")).toMatchObject({
      moment: "failed",
      detail: "Claude was unavailable (529)",
    });
    // The timeline lists the moments with what was said, newest first.
    const page = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=session",
      as("person"),
    )) as Timeline.Page;
    expect(
      page.events.map((e) =>
        e.kind === "session" ? [e.session, e.moment] : [],
      ),
    ).toEqual([
      ["s-new", "failed"],
      ["s-new", "resumed"],
      ["s-new", "waiting"],
      ["s-new", "started"],
      ["s-old", "ended"],
      ["s-old", "started"],
    ]);
    expect(page.events[4]).toMatchObject({
      why: "runner-lost",
      detail: "githost couldn't run it: every container is in use",
      until: null,
    });
    // A waiting moment without its time, or a word there isn't, is refused; another's stream too.
    expect(
      await ok(home, "POST", "/replication/deliver", auth("replication"), {
        stream: agentStream,
        events: [
          { ...moment(n(8), 1, "s-new", "waiting", "limit"), until: null },
          { ...moment(n(9), 1, "s-new", "ended", "stopped"), why: "bored" },
        ],
      }),
    ).toEqual({ acked: n(9), refused: [n(8), n(9)] });
    // Stopped by someone: the end says who, and only an end does.
    await deliver(home, agentStream, [
      moment(n(10), 0.5, "s-new", "resumed", null, { by: A.person }),
      moment(n(11), 0, "s-new", "ended", "stopped", { by: A.person }),
    ]);
    const stopped = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=session",
      as("person"),
    )) as Timeline.Page;
    expect(
      stopped.events
        .slice(0, 2)
        .map((e) => (e.kind === "session" ? [e.moment, e.by] : [])),
    ).toEqual([
      ["ended", A.person],
      ["resumed", null],
    ]);
    // A status says who ended its session too, so Standing can say "stopped by" them.
    expect(byText(await list()).get("Landing the fix")).toMatchObject({
      moment: "ended",
      why: "stopped",
      by: A.person,
    });
    // Under Remote Control: its runner said a link. The moment is taken, and nothing behind it in the
    // stream waits (githost.ai, 17 Dec: a home that refused it held the agent's grant behind it).
    expect(
      await deliver(home, agentStream, [
        moment(n(12), 0, "s-rc", "started", null),
        moment(n(13), 0, "s-rc", "remote-control", null),
      ]),
    ).toEqual({ acked: n(13), refused: [] });
    const rc = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=session",
      as("person"),
    )) as Timeline.Page;
    expect(
      rc.events.slice(0, 2).map((e) => (e.kind === "session" ? e.moment : "")),
    ).toEqual(["remote-control", "started"]);
  });

  it("leaves a retired agent out of the latest, and keeps what it said", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "On it",
      issue: null,
    });
    await deliver(home, { kind: "account", id: A.agent }, [
      { type: "account/retired", seq: 4, at: 5, accountId: A.agent },
    ]);
    for (const q of ["", "?creatorId=" + String(A.person)])
      expect(
        await ok(home, "GET", "/statuses/latest" + q, as("person")),
      ).toEqual({ agents: [], next: null });
    expect(
      await ok(
        home,
        "GET",
        "/statuses?accountId=" + String(A.agent),
        as("person"),
      ),
    ).toMatchObject({ statuses: [{ text: "On it" }] });
  });

  it("leaves a revoked agent out of the latest until it's restored", async () => {
    const home = tenantName("person");
    const tell = (seq: number, grant: Reach.AgentGrant | null) =>
      deliver(home, { kind: "account", id: A.agent }, [
        {
          type: "account/grant",
          seq,
          at: seq,
          accountId: A.agent,
          version: seq,
          grant,
          stopped: null,
        },
      ]);
    const listed = async (): Promise<readonly unknown[]> =>
      Promise.all(
        ["", "?creatorId=" + String(A.person)].map(async (q) => {
          const page: unknown = await ok(
            home,
            "GET",
            "/statuses/latest" + q,
            as("person"),
          );
          const agents: unknown = Reflect.get(Object(page), "agents");
          return Array.isArray(agents) ? agents.length : "no list";
        }),
      );
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    expect(await listed()).toEqual([1, 1]);
    const grant = {
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    };
    // As auth tells it: nothing allowed while revoked, and its own grant again on a restore.
    await tell(4, { ...grant, scopes: {}, repos: [] });
    expect(await listed()).toEqual([0, 0]);
    await tell(5, { ...grant, scopes: {}, repos: [] });
    expect(await listed()).toEqual([0, 0]);
    await tell(6, { ...grant, scopes: { contents: "read" }, repos: "all" });
    expect(await listed()).toEqual([1, 1]);
    await tell(7, { ...grant, scopes: {}, repos: [] });
    await tell(8, null);
    expect(await listed()).toEqual([1, 1]);
  });

  it("reads the latest with whoever spoke last first across pages, and the silent after them", async () => {
    const home = tenantName("person");
    const made = [31, 32, 33].map((n) => 2 ** 40 + n);
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        for (const id of made)
          sql.exec(
            "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, 'Bot', '', ?, ?)",
            id,
            "person/a" + String(id),
            A.person,
            JSON.stringify([A.person]),
          );
        // The second, then the first; the third never.
        DirectorySql.setSaid(sql, made[1] ?? 0, 7);
        DirectorySql.setSaid(sql, made[0] ?? 0, 8);
      },
    );
    for (const whose of ["", "&creatorId=" + String(A.person)]) {
      const seen: unknown[] = [];
      let after: unknown = null;
      do {
        const page: unknown = await ok(
          home,
          "GET",
          "/statuses/latest?limit=1" +
            whose +
            (typeof after === "string" ? "&after=" + after : ""),
          as("person"),
        );
        const agents: unknown = Reflect.get(Object(page), "agents");
        if (Array.isArray(agents))
          seen.push(
            ...agents.map((a): unknown => Reflect.get(Object(a), "agentId")),
          );
        after = Reflect.get(Object(page), "next");
      } while (after !== null && seen.length < 9);
      expect(seen.filter((id) => made.some((m) => m === id))).toEqual([
        made[0],
        made[1],
        made[2],
      ]);
      expect(seen.slice(0, 2)).toEqual([made[0], made[1]]);
    }
    const bad = await call(
      home,
      "GET",
      "/statuses/latest?after=7",
      as("person"),
    );
    expect(bad.status).toBe(422);
    await bad.text();
  });

  it("lists a creator's agents' statuses, and each agent's newest with those that said nothing", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const latest = (q: string): Promise<unknown> =>
      ok(home, "GET", "/statuses/latest" + q, as("person"));
    const quiet = {
      agents: [{ agentId: A.agent, status: null, actedAt: null }],
      next: null,
    };
    expect(await latest("")).toEqual(quiet);
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Older",
      issue: null,
    });
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Newer",
      issue: null,
    });
    const now = Date.now();
    await deliver(home, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "feed/event",
        seq: 2,
        at: now - 60_000,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "issues.opened",
        payload: {},
        involved: [],
        subject: null,
        title: null,
      },
    ]);
    const mine = "creatorId=" + String(A.person);
    expect(
      await latest("?" + mine + "&repoId=" + String(REPOS.personRepo)),
    ).toMatchObject({
      agents: [
        {
          agentId: A.agent,
          status: { text: "Newer" },
          actedAt: now - 60_000,
        },
      ],
      next: null,
    });
    expect(await latest("?repoId=" + String(REPOS.orgRepo))).toMatchObject({
      agents: [{ status: { text: "Newer" }, actedAt: null }],
    });
    expect(await latest("?creatorId=" + String(A.agent))).toEqual({
      agents: [],
      next: null,
    });
    expect(
      await ok(home, "GET", "/statuses?" + mine, as("person")),
    ).toMatchObject({
      statuses: [{ text: "Newer" }, { text: "Older" }],
      next: null,
    });
    // The agent reads what its own agents said (none yet), and not what its creator's others did.
    expect(
      await ok(
        home,
        "GET",
        "/statuses?creatorId=" + String(A.agent),
        as("agent"),
      ),
    ).toEqual({ statuses: [], next: null });
    const up = await call(home, "GET", "/statuses?" + mine, as("agent"));
    expect(up.status).toBe(404);
    await up.text();
  });

  it("reads a creator's agents, and each agent's newest, by index and never by a scan", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("person")),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const plan = (query: string, ...args: (number | string)[]): string =>
          state.storage.sql
            .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...args)
            .toArray()
            .map((r) => r.detail)
            .join("; ");
        expect(plan(DirectorySql.COUNT_MADE_BY, 1, 1, 9)).toMatch(
          /accounts_creator/,
        );
        expect(plan(DirectorySql.AGENTS_MADE_BY, 1, 1, 9, 9, 10)).toMatch(
          /^SEARCH accounts USING .*accounts_creator[^;]*said_seq[^;]*$/,
        );
        expect(plan(DirectorySql.AGENTS_OF, 1, 9, 9, 10)).toMatch(
          /^SEARCH accounts USING .*accounts_working[^;]*said_seq[^;]*$/,
        );
        expect(
          plan(
            "SELECT seq FROM status WHERE creator_id = ? AND seq < ? ORDER BY seq DESC LIMIT 5",
            1,
            9,
          ),
        ).toMatch(/SEARCH status USING .*status_creator/);
        expect(
          plan("SELECT MAX(seq) FROM status WHERE agent_id = ?", 1),
        ).toMatch(/SEARCH status USING .*status_agent/);
      },
    );
  });

  it("filters an agent's activity by kind, each kind from its own range, newest first across them", async () => {
    const home = tenantName("person");
    const now = Date.now();
    const kinds = ["issues.opened", "pulls.closed", "push"];
    await deliver(
      home,
      { kind: "repo", id: REPOS.personRepo },
      kinds.map((kind, i): Ingest.StreamEvent => ({
        type: "feed/event",
        seq: i + 2,
        // The later in the list, the newer.
        at: now - (3 - i) * 60_000,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind,
        payload: {},
        involved: [],
        subject: null,
        title: null,
      })),
    );
    const page = async (
      q: string,
    ): Promise<{ kinds: unknown[]; cursor: unknown }> => {
      const answer = await ok(
        home,
        "GET",
        "/views/activity?accountId=" + String(A.agent) + q,
        as("person"),
      );
      const events: unknown = Reflect.get(Object(answer), "events");
      return {
        kinds: Array.isArray(events)
          ? events.map((e: unknown): unknown => Reflect.get(Object(e), "kind"))
          : [],
        cursor: Reflect.get(Object(answer), "cursor"),
      };
    };
    expect(await page("")).toEqual({
      kinds: [...kinds].reverse(),
      cursor: null,
    });
    expect(await page("&kinds=pulls.closed")).toEqual({
      kinds: ["pulls.closed"],
      cursor: null,
    });
    // Two kinds, a page at a time: the newest of either first, and the cursor carries on.
    const first = await page("&kinds=issues.opened,push&limit=1");
    expect(first.kinds).toEqual(["push"]);
    expect(typeof first.cursor).toBe("string");
    expect(
      await page(
        "&kinds=issues.opened,push&limit=1&cursor=" +
          encodeURIComponent(String(first.cursor)),
      ),
    ).toEqual({ kinds: ["issues.opened"], cursor: null });
    expect(await page("&kinds=release.published")).toEqual({
      kinds: [],
      cursor: null,
    });
    // A kind off its shape, or more kinds than one page reads, is refused.
    for (const q of [
      "&kinds=" + encodeURIComponent("issues opened"),
      "&kinds=" +
        Array.from({ length: 21 }, (_, i) => "k" + String(i)).join(","),
    ]) {
      const refused = await call(
        home,
        "GET",
        "/views/activity?accountId=" + String(A.agent) + q,
        as("person"),
      );
      expect(refused.status).toBe(400);
      await refused.text();
    }
  });

  it("replaces a comment's words on the row that posted it, for a stranger and in its agent's activity", async () => {
    const home = tenantName("person");
    const org = tenantName("org");
    const now = Date.now();
    const SECRET = "hunter2";
    const posted = (repoId: number): Ingest.StreamEvent => ({
      type: "feed/event",
      seq: 2,
      at: now,
      repoId,
      actorId: A.agent,
      actorHome: A.person,
      kind: "issues.comment_created",
      payload: { issue: 1, excerpt: { text: SECRET, truncated: false } },
      involved: [],
      subject: { kind: "issue-comment", id: "9" },
      title: "Item",
    });
    const says = (
      seq: number,
      repoId: number,
      text: string,
      id = "9",
    ): Ingest.StreamEvent => ({
      type: "feed/reworded",
      seq,
      at: now,
      repoId,
      subject: { kind: "issue-comment", id },
      authorId: A.agent,
      authorHome: A.person,
      excerpt: { text, truncated: false },
    });
    const here = { kind: "repo" as const, id: REPOS.personRepo };
    const sendHome = (): Promise<void> =>
      runInDurableObject(
        env.TenantDomain.getByName(org),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        },
      );
    const excerpts = async (path: string, who: Account): Promise<string[]> =>
      eventsOf(await ok(home, "GET", path, as(who))).events.map((e) => {
        const text: unknown = Reflect.get(Object(e.payload.excerpt), "text");
        return String(text);
      });
    const feedAt = "/feed/events";
    const activityAt = "/views/activity?accountId=" + String(A.agent);
    // The same comment id in two repositories: each change reaches its own.
    await deliver(home, here, [posted(REPOS.personRepo)]);
    await deliver(org, orgStream, [posted(REPOS.orgRepo)]);
    await sendHome();
    expect(await excerpts(feedAt, "stranger")).toEqual([SECRET]);
    expect(await excerpts(activityAt, "person")).toEqual([SECRET, SECRET]);

    await deliver(home, here, [
      says(3, REPOS.personRepo, "unrelated", "10"),
      says(4, REPOS.personRepo, "never mind"),
    ]);
    expect(await excerpts(feedAt, "stranger")).toEqual(["never mind"]);
    expect(new Set(await excerpts(activityAt, "person"))).toEqual(
      new Set([SECRET, "never mind"]),
    );
    await deliver(home, here, [says(5, REPOS.personRepo, "")]);
    expect(await excerpts(feedAt, "stranger")).toEqual([""]);
    await deliver(org, orgStream, [says(3, REPOS.orgRepo, "")]);
    await sendHome();
    expect(await excerpts(activityAt, "person")).toEqual(["", ""]);

    // One row by its index, however much the feed holds.
    const plans = await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) =>
        ["feed_events WHERE", "actor_feed WHERE account_id = 1 AND"].map(
          (from) =>
            state.storage.sql
              .exec<{ detail: string }>(
                "EXPLAIN QUERY PLAN SELECT 1 FROM " +
                  from +
                  " repo_id = 1 AND subject_kind = 'issue-comment' AND subject_id = '9' AND " +
                  POSTED_SQL,
              )
              .toArray()
              .map((r) => r.detail)
              .join("; "),
        ),
    );
    expect(plans[0]).toContain(
      "feed_events_posted (repo_id=? AND subject_kind=?",
    );
    expect(plans[1]).toContain("actor_feed_posted (account_id=? AND repo_id=?");
  });

  it("keeps an agent's activity at its home, wherever it acted, newest first and for 90 days", async () => {
    const home = tenantName("person");
    const now = Date.now();
    const DAY = 86_400_000;
    const acted = (
      seq: number,
      repoId: number,
      actorId: number,
      at: number,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at,
      repoId,
      actorId,
      actorHome: actorId === A.agent ? A.person : null,
      kind: "issues.opened",
      payload: { n: seq },
      involved: [],
      subject: { kind: "issue", id: String(seq) },
      title: "Item " + String(seq),
    });
    // person's agent acts in org's repository (copied home through org's outbox), and at home
    // (copied at once); person acts too, and isn't an agent: no copy. One act is past 90 days.
    await deliver(tenantName("org"), orgStream, [
      acted(2, REPOS.orgRepo, A.agent, now - 2 * DAY),
      acted(3, REPOS.orgRepo, A.person, now - DAY),
      acted(4, REPOS.orgRepo, A.agent, now - 100 * DAY),
    ]);
    await deliver(home, { kind: "repo", id: REPOS.personRepo }, [
      acted(2, REPOS.personRepo, A.agent, now - DAY),
    ]);
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    const activity = (who: Account, q: string): Promise<unknown> =>
      ok(
        home,
        "GET",
        "/views/activity?accountId=" + String(A.agent) + q,
        as(who),
      );
    const all = await activity("person", "");
    expect(all).toMatchObject({
      events: [
        {
          tenantId: A.person,
          seq: 1,
          repoId: REPOS.personRepo,
          actorId: A.agent,
          kind: "issues.opened",
          payload: { n: 2 },
          subject: { kind: "issue", id: "2" },
          title: "Item 2",
        },
        { tenantId: A.org, repoId: REPOS.orgRepo, payload: { n: 2 } },
      ],
      cursor: null,
    });
    // What's kept starts 90 days back, and says so; the older act isn't listed.
    const since = Number(Reflect.get(Object(all), "retainedSince"));
    expect(since).toBeGreaterThan(now - 91 * DAY);
    expect(since).toBeLessThan(now - 89 * DAY);
    // A page at a time, by the cursor; the agent reads its own.
    const first = await activity("agent", "&limit=1");
    expect(first).toMatchObject({ events: [{ tenantId: A.person }] });
    const cursor = String(Reflect.get(Object(first), "cursor"));
    expect(
      await activity("agent", "&limit=1&cursor=" + encodeURIComponent(cursor)),
    ).toMatchObject({ events: [{ tenantId: A.org }], cursor: null });
    // Someone else: as if there were no such agent; and a cursor this list didn't give.
    const refused = await call(
      home,
      "GET",
      "/views/activity?accountId=" + String(A.agent),
      as("stranger"),
    );
    expect(refused.status).toBe(404);
    await refused.text();
    // A chain a caller names is refused as if it weren't there; the one the home keeps admits.
    const forged = await call(
      home,
      "GET",
      "/views/activity?accountId=" +
        String(A.agent) +
        "&chain=" +
        String(A.stranger),
      as("stranger"),
    );
    expect(forged.status).toBe(404);
    await forged.text();
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.stranger],
      },
    ]);
    expect(await activity("stranger", "")).toMatchObject({
      events: [{ tenantId: A.person }, { tenantId: A.org }],
    });
    // An unreadable chain (past MAX_CHAIN, here) is refused and kept as none (fail closed).
    expect(
      await deliver(home, { kind: "account", id: A.agent }, [
        {
          type: "account/chain",
          seq: 4,
          at: 0,
          accountId: A.agent,
          chain: [A.stranger, 1, 2, 3, 4, 5, 6, 7, 8],
        },
      ]),
    ).toEqual({ acked: 4, refused: [4] });
    const closed = await call(
      home,
      "GET",
      "/views/activity?accountId=" + String(A.agent),
      as("stranger"),
    );
    expect(closed.status).toBe(404);
    await closed.text();
    const bad = await call(
      home,
      "GET",
      "/views/activity?accountId=" + String(A.agent) + "&cursor=x",
      as("person"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("keeps each event's subject and title, and null where it has none", async () => {
    const t = tenantName("org");
    await deliver(t, orgStream, [
      {
        type: "feed/event",
        seq: 2,
        at: T0 + 2,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "pulls.closed",
        payload: {},
        involved: [],
        subject: { kind: "pull", id: "7" },
        title: "Faster merges",
      },
      feed(3, A.person, "refs.pushed"),
    ]);
    const page = eventsOf(await ok(t, "GET", "/feed/events", as("member")));
    expect(page.events.map((e) => [e.kind, e.subject, e.title])).toEqual([
      ["refs.pushed", null, null],
      ["pulls.closed", { kind: "pull", id: "7" }, "Faster merges"],
    ]);
  });

  it("leaves out the ids of commits taken back for who can't write, and keeps a writer's", async () => {
    const t = tenantName("org");
    const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(40));
    const pushed = (
      seq: number,
      ref: string,
      old: string | undefined,
      to: string | undefined,
      forced: boolean | null = false,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      actorId: A.person,
      actorHome: null,
      kind: "refs.pushed",
      payload: { ref, old, new: to, forced },
      involved: [],
      subject: { kind: "ref", id: ref },
      title: null,
    });
    const ids = async (who: Account, path = "/feed/events?limit=20") =>
      eventsOf(await ok(t, "GET", path, as(who)))
        .events.map((e) => [e.seq, e.payload["old"], e.payload["new"]])
        .toSorted((x, y) => Number(x[0]) - Number(y[0]));
    const main = "refs/heads/main";
    const all = [
      [1, ZERO_OID, a],
      [2, a, b],
      [3, b, c],
      [4, c, d],
      [5, ZERO_OID, a],
      [6, ZERO_OID, b],
    ];
    await deliver(t, orgStream, [
      pushed(2, main, ZERO_OID, a),
      pushed(3, main, a, b),
      pushed(4, main, b, c, true),
      pushed(5, main, c, d),
      pushed(6, "refs/heads/other", ZERO_OID, a),
      pushed(7, "refs/tags/v1", ZERO_OID, b),
    ]);
    // Up to the forced update, main's ids go; that update's new tip, and what came after, stay.
    const read = [
      [1, ZERO_OID, null],
      [2, null, null],
      [3, null, c],
      [4, c, d],
      [5, ZERO_OID, a],
      [6, ZERO_OID, b],
    ];
    expect(await ids("member")).toEqual(read);
    expect(await ids("member", "/feed/pull?kind=events&after=0")).toEqual(read);
    expect(await ids("person")).toEqual(all);
    // A replacement takes back its branch's; a push that moved many tags, every tag's before it.
    await deliver(t, orgStream, [
      // Not known to be forced is kept, so it counts.
      pushed(8, "refs/heads/other", a, d, null),
      { type: "repo/tags-replaced", seq: 9, at: T0 + 9, repoId: REPOS.orgRepo },
      pushed(10, "refs/tags/v2", ZERO_OID, c),
      pushed(11, "refs/tags/v2", c, ZERO_OID),
    ]);
    expect((await ids("member")).slice(4)).toEqual([
      [5, ZERO_OID, null],
      [6, ZERO_OID, null],
      [7, null, d],
      [8, ZERO_OID, null],
      [9, null, ZERO_OID],
    ]);
    expect((await ids("person")).slice(0, 6)).toEqual(all);
  });

  it("filters events and the tail to one repository or one actor", async () => {
    const t = await fill();
    const kinds = async (q: string): Promise<string[]> =>
      eventsOf(
        await ok(t, "GET", "/feed/events?" + q, as("member")),
      ).events.map((e) => e.kind);
    expect(await kinds("repoId=" + String(REPOS.orgRepo))).toEqual([
      "pulls.opened",
      "issues.commented",
      "issues.opened",
    ]);
    expect(await kinds("repoId=" + String(REPOS.orgRepo + 999))).toEqual([]);
    expect(
      await kinds(
        "repoId=" + String(REPOS.orgRepo) + "&actorId=" + String(A.person),
      ),
    ).toEqual(["pulls.opened", "issues.opened"]);
    const tail = eventsOf(
      await ok(
        t,
        "GET",
        "/feed/pull?kind=events&after=1&actorId=" + String(A.member),
        as("member"),
      ),
    );
    expect(tail.events.map((e) => e.kind)).toEqual(["issues.commented"]);
  });

  it("answers a cursor past a full scan that found nothing the reader sees, never a false end", async () => {
    const t = tenantName("org");
    // 2,100 events on org's private repository: the stranger sees none of them.
    for (let b = 0; b < 21; b++)
      await deliver(
        t,
        orgStream,
        Array.from({ length: 100 }, (_, i) =>
          feed(2 + b * 100 + i, A.person, "issues.opened"),
        ),
      );
    const first = eventsOf(
      await ok(t, "GET", "/feed/events?limit=10", as("stranger")),
    );
    expect(first.events).toEqual([]);
    // The scan stopped at 2,000 rows (seqs 2,100 down to 101): the cursor resumes below them.
    expect(first.cursor).toBe("101");
    const last = eventsOf(
      await ok(
        t,
        "GET",
        "/feed/events?limit=10&cursor=" + String(first.cursor),
        as("stranger"),
      ),
    );
    expect(last).toEqual({ events: [], cursor: null });
    // A member who reads the repository gets full pages.
    const member = eventsOf(
      await ok(t, "GET", "/feed/events?limit=10", as("member")),
    );
    expect(member.events).toHaveLength(10);
    expect(member.cursor).toBe("2091");
  });

  it("answers 410 cursor-gone for a cursor older than the window", async () => {
    const t = await fill();
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO feed_window (id, low_seq, low_at) VALUES (1, 2, 0)",
        );
      },
    );
    const gone = await call(t, "GET", "/feed/events?cursor=2", as("person"));
    expect(gone.status).toBe(410);
    expect(await gone.json()).toMatchObject({ type: "cursor-gone" });
    expect(
      (await call(t, "GET", "/feed/events?cursor=3", as("person"))).status,
    ).toBe(200);
  });

  it("gives the head's seq and the Tenant's epoch, to someone inside and never to a stranger", async () => {
    const t = await fill();
    const head = await ok(t, "GET", "/feed/head", as("member"));
    expect(head).toMatchObject({ seq: 3, at: T0 + 4 });
    // When a private org last acted isn't a stranger's to know.
    const stranger = await call(t, "GET", "/feed/head", as("stranger"));
    expect(stranger.status).toBe(404);
    await stranger.text();
  });

  it("filters reviews by state, by who's involved and by author, newest first", async () => {
    const t = await fill();
    const numbers = async (q: string, who: Account): Promise<number[]> =>
      reviewsOf(await ok(t, "GET", "/reviews" + q, as(who))).reviews.map(
        (r) => r.number,
      );
    expect(await numbers("?state=all", "member")).toEqual([3, 2, 1]);
    expect(await numbers("", "member")).toEqual([2, 1]);
    expect(await numbers("?state=closed", "member")).toEqual([3]);
    expect(await numbers("?filter=involved", "member")).toEqual([1]);
    expect(await numbers("?filter=authored", "member")).toEqual([2]);
    expect(await numbers("?state=all", "stranger")).toEqual([]);
    const page = reviewsOf(
      await ok(t, "GET", "/reviews?state=all&limit=2", as("person")),
    );
    expect(page.reviews.map((r) => r.number)).toEqual([3, 2]);
    expect(
      await numbers(
        "?state=all&cursor=" + encodeURIComponent(String(page.cursor)),
        "person",
      ),
    ).toEqual([1]);
  });

  it("leaves an archived repository's entries out of a list spanning repositories, unless asked, and keeps its own list whole", async () => {
    const t = await fill();
    const numbers = async (q: string): Promise<number[]> =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + q, as("member")),
      ).reviews.map((r) => r.number);
    const facts = (seq: number, archived?: boolean): Ingest.StreamEvent => ({
      type: "repo/facts",
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      description: null,
      defaultBranch: "main",
      parentId: null,
      updatedAt: T0 + seq,
      pushedAt: null,
      lastPush: null,
      refs: 1,
      openPulls: 2,
      ...(archived === undefined ? {} : { archived }),
    });
    const own = "&repoId=" + String(REPOS.orgRepo);
    expect(await numbers("")).toEqual([3, 2, 1]);
    // Archived: out of the lists that span repositories; its own list, and archived=, still read it.
    await deliver(t, orgStream, [facts(8, true)]);
    expect(await numbers("")).toEqual([]);
    expect(await numbers("&archived=false")).toEqual([]);
    expect(await numbers("&archived=true")).toEqual([3, 2, 1]);
    expect(await numbers("&archived=any")).toEqual([3, 2, 1]);
    expect(await numbers(own)).toEqual([3, 2, 1]);
    expect(await numbers(own + "&archived=false")).toEqual([]);
    expect(
      (await call(t, "GET", "/reviews?archived=maybe", as("member"))).status,
    ).toBe(400);
    // Facts recorded before they carried archived leave it as it was.
    await deliver(t, orgStream, [facts(9)]);
    expect(await numbers("")).toEqual([]);
    // Unarchived: back.
    await deliver(t, orgStream, [facts(10, false)]);
    expect(await numbers("")).toEqual([3, 2, 1]);
    expect(await numbers("&archived=true")).toEqual([]);
  });

  it("reads one public repository's reviews and events as a visitor where the token leaves it out, and neither while it's private", async () => {
    const t = await fill();
    const narrow = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("member"),
        token: {
          id: "t-narrow",
          scopes: { metadata: "read" },
          repos: [999],
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    const read = async (path: string): Promise<unknown> => {
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        { headers: { Authorization: "Bearer " + narrow } },
      );
      expect(res.status).toBe(200);
      return res.json();
    };
    const visitor: Caller = {
      kind: "service",
      iss: "repo",
      purpose: "reads",
      for: null,
    };
    const reviews =
      "/feed/pull?kind=reviews&state=all&repoId=" + String(REPOS.orgRepo);
    const events = "/feed/pull?kind=events&repoId=" + String(REPOS.orgRepo);
    expect(reviewsOf(await read(reviews)).reviews).toEqual([]);
    expect(eventsOf(await read(events)).events).toEqual([]);
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET visibility = 'public' WHERE repo_id = ?",
          REPOS.orgRepo,
        );
      },
    );
    const seen = reviewsOf(await read(reviews)).reviews;
    expect(seen.map((r) => r.number)).toEqual([3, 2, 1]);
    expect(seen).toEqual(
      reviewsOf(await ok(t, "GET", reviews, visitor)).reviews,
    );
    const told = eventsOf(await read(events)).events;
    expect(told.length).toBeGreaterThan(0);
    expect(told).toEqual(eventsOf(await ok(t, "GET", events, visitor)).events);
    // The reader's own lists stay what its token names.
    expect(reviewsOf(await read("/reviews?state=all")).reviews).toEqual([]);
    expect(eventsOf(await read("/feed/events")).events).toEqual([]);
  });

  it("narrows reviews by a search's qualifiers, and counts what the reader sees on a first page", async () => {
    const t = tenantName("org");
    const pull = (draft: boolean): Reviews.Pull => ({
      baseRef: "main",
      draft,
      reviewState: "none",
      mergeable: "clean",
      waitingOn: { kind: "reviewers", accounts: [] },
      failingRequired: [],
      failingUrls: [],
      checks: null,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      revision: 1,
      verdicts: [],
    });
    await deliver(t, orgStream, [
      review(2, 1, {
        kind: "issue",
        comments: 4,
        involved: [A.member],
        assignees: [A.member],
      }),
      review(3, 2, { pull: pull(true), authorId: A.member, comments: 1 }),
      review(4, 3, { pull: pull(false), state: "merged", comments: 9 }),
      review(5, 4, { pull: pull(false), state: "closed" }),
    ]);
    const answer = async (q: string, who: Account = "member") => {
      const v = await ok(t, "GET", "/reviews?state=all" + q, as(who));
      const total: unknown =
        typeof v === "object" && v !== null
          ? Reflect.get(v, "total")
          : undefined;
      return { numbers: reviewsOf(v).reviews.map((r) => r.number), total };
    };
    const numbers = async (q: string) => (await answer(q)).numbers;
    expect(await numbers("&authorId=" + String(A.member))).toEqual([2]);
    expect(await numbers("&involvedId=" + String(A.member))).toEqual([1]);
    expect(await numbers("&merged=true")).toEqual([3]);
    expect(await numbers("&merged=false")).toEqual([4]);
    expect(await numbers("&draft=true")).toEqual([2]);
    expect(await numbers("&draft=false")).toEqual([4, 3]);
    expect(await numbers("&comments=4..")).toEqual([3, 1]);
    expect(await numbers("&comments=1..4")).toEqual([2, 1]);
    expect(await numbers("&updated=.." + String(T0 + 3))).toEqual([2, 1]);
    // Counted only when asked, and only on a first page; the stranger's count is what they see.
    expect((await answer("")).total).toBeUndefined();
    expect(await answer("&count=1&limit=1")).toEqual({
      numbers: [4],
      total: { count: 4, capped: false },
    });
    expect((await answer("&count=1&comments=..1")).total).toEqual({
      count: 2,
      capped: false,
    });
    expect((await answer("&count=1", "stranger")).total).toEqual({
      count: 0,
      capped: false,
    });
    const next = reviewsOf(
      await ok(t, "GET", "/reviews?state=all&count=1&limit=1", as("member")),
    ).cursor;
    expect(
      (await answer("&count=1&cursor=" + encodeURIComponent(String(next))))
        .total,
    ).toBeUndefined();
    // A value that isn't one is the caller's contract broken.
    for (const bad of [
      "&authorId=x",
      "&merged=yes",
      "&comments=5..2",
      "&updated=..",
      "&count=2",
    ])
      expect(
        (await call(t, "GET", "/reviews?state=all" + bad, as("member"))).status,
      ).toBe(400);
  });

  it("tells a narrowed token or grant of an issue or pull request only by its permission, in the page, the count and the words", async () => {
    const t = tenantName("org");
    const pull: Reviews.Pull = {
      baseRef: "main",
      draft: false,
      reviewState: "none",
      mergeable: "clean",
      waitingOn: { kind: "reviewers", accounts: [A.member] },
      failingRequired: [],
      failingUrls: [],
      checks: null,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      revision: 1,
      verdicts: [],
    };
    const said = (e: Ingest.StreamEvent, text: string): Ingest.StreamEvent =>
      e.type === "review/upsert" ? { ...e, text } : e;
    await deliver(t, orgStream, [
      said(review(2, 1, { kind: "issue", authorId: A.member }), "zanzibar"),
      said(review(3, 2, { pull, authorId: A.member }), "zanzibar"),
    ]);
    type Scopes = Readonly<Record<string, "read" | "write">>;
    const token = (scopes: Scopes): Principal => ({
      ...principal("member"),
      token: {
        id: "t1",
        scopes,
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    });
    const read = async (by: Principal, path: string) => {
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        {
          headers: {
            Authorization:
              "Bearer " +
              (await testSeal({
                iss: "auth",
                key: TEST_KEYS.authPrivate,
                sub: by,
              })),
          },
        },
      );
      expect(res.status).toBe(200);
      const v: unknown = await res.json();
      const of = (k: string): unknown =>
        typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
      return {
        numbers: reviewsOf(v).reviews.map((r) => r.number),
        total: of("total"),
        withheld: of("withheld"),
      };
    };
    const none = {
      numbers: [],
      total: { count: 0, capped: false },
      withheld: ["issues", "pull_requests"],
    };
    const bare = token({ metadata: "read" });
    for (const [base, issue] of [
      ["/reviews?", "&kind=issue"],
      ["/feed/pull?kind=reviews&", "&reviewKind=issue"],
    ] as const) {
      const all = base + "state=all&count=1";
      expect(await read(bare, all)).toEqual(none);
      // A word only in the conversation tells nothing either.
      expect(await read(bare, all + "&q=zanzibar")).toEqual(none);
      expect(await read(bare, all + "&filter=authored")).toEqual(none);
      expect(await read(bare, all + issue)).toEqual({
        ...none,
        withheld: ["issues"],
      });
      const issues = token({ issues: "read" });
      expect(await read(issues, all + "&q=zanzibar")).toEqual({
        numbers: [1],
        total: { count: 1, capped: false },
        withheld: ["pull_requests"],
      });
      expect(await read(issues, all + issue)).toMatchObject({
        numbers: [1],
        withheld: undefined,
      });
      expect(
        (await read(token({ pull_requests: "write" }), all)).numbers,
      ).toEqual([2]);
      // The person themselves is narrowed by nothing.
      expect(await read(principal("member"), all + "&q=zanzibar")).toEqual({
        numbers: [2, 1],
        total: { count: 2, capped: false },
        withheld: undefined,
      });
    }
    expect(
      await read(token({ issues: "read" }), "/feed/pull?kind=waiting"),
    ).toMatchObject({ numbers: [], withheld: ["pull_requests"] });

    // An agent's grant narrows as a token does.
    await ok(
      t,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "read", refs: null, paths: null },
    );
    const search = "/reviews?state=all&count=1&q=zanzibar";
    const agent = (version: number): Principal =>
      principal("orgAgent", version);
    expect((await read(agent(0), search)).numbers).toEqual([2, 1]);
    await deliver(t, { kind: "account", id: A.orgAgent }, [
      grantEvent(3, A.orgAgent, 1, {
        ...AGENT_GRANT,
        repos: "all",
        scopes: { metadata: "read", contents: "write" },
      }),
    ]);
    expect(await read(agent(1), search)).toEqual(none);

    // A public repository's are anyone's, whatever the token holds.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET visibility = 'public' WHERE repo_id = ?",
          REPOS.orgRepo,
        );
      },
    );
    for (const by of [bare, agent(1)])
      expect(await read(by, search)).toMatchObject({
        numbers: [2, 1],
        total: { count: 2, capped: false },
      });
    expect(
      (await read(bare, search + "&repoId=" + String(REPOS.orgRepo))).withheld,
    ).toBeUndefined();
  });

  it("narrows by who an entry involves: assigned, asked to review, mentioned, commented, ever", async () => {
    const t = tenantName("org");
    const added = (
      e: Ingest.StreamEvent,
      mentioned: readonly number[],
      commenter: number | null,
    ): Ingest.StreamEvent =>
      e.type === "review/upsert"
        ? { ...e, added: { mentioned, commenter } }
        : e;
    await deliver(t, orgStream, [
      review(2, 1, {
        kind: "issue",
        involved: [A.member],
        assignees: [A.member],
      }),
      review(3, 2, {
        authorId: A.member,
        involved: [A.person],
        requested: [A.person],
      }),
      // A comment on #2: its author and its mentions join, and stay.
      added(
        review(4, 2, {
          authorId: A.member,
          involved: [A.person],
          requested: [A.person],
          comments: 1,
        }),
        [A.stranger],
        A.member,
      ),
    ]);
    const numbers = async (q: string, who: Account = "person") =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + q, as(who)),
      ).reviews.map((r) => r.number);
    expect(await numbers("&involvedId=" + String(A.member))).toEqual([1]);
    expect(await numbers("&requestedId=" + String(A.person))).toEqual([2]);
    expect(await numbers("&mentionedId=" + String(A.stranger))).toEqual([2]);
    expect(await numbers("&commenterId=" + String(A.member))).toEqual([2]);
    expect(await numbers("&involvesId=" + String(A.member))).toEqual([2, 1]);
    // A reader's own "involved" list: assigned or asked to review.
    expect(await numbers("&filter=involved")).toEqual([2]);
    // #1 unassigned, #2's reviewer request withdrawn by a later update without a comment: the whole
    // lists are replaced, what only grows stays.
    await deliver(t, orgStream, [
      review(5, 1, { kind: "issue" }),
      review(6, 2, { authorId: A.member, comments: 1 }),
    ]);
    expect(await numbers("&involvedId=" + String(A.member))).toEqual([]);
    expect(await numbers("&noAssignee=true")).toEqual([2, 1]);
    expect(await numbers("&requestedId=" + String(A.person))).toEqual([]);
    expect(await numbers("&mentionedId=" + String(A.stranger))).toEqual([2]);
    expect(await numbers("&commenterId=" + String(A.member))).toEqual([2]);
    // involves: is the author too.
    expect(await numbers("&involvesId=" + String(A.person))).toEqual([1]);
    // user: and org: the repository's owner (orgRepo is the org's).
    expect(await numbers("&ownerId=" + String(A.org))).toEqual([2, 1]);
    expect(await numbers("&ownerId=" + String(A.person))).toEqual([]);
    for (const bad of ["&requestedId=x", "&noAssignee=yes", "&ownerId=0"])
      expect(
        (await call(t, "GET", "/reviews?state=all" + bad, as("person"))).status,
      ).toBe(400);
  });

  it("narrows by label (any of a group, every group, none) and lists labels as they're named now", async () => {
    const t = tenantName("org");
    const label = (
      seq: number,
      labelId: number,
      name: string,
      deleted = false,
    ): Ingest.StreamEvent => ({
      type: "repo/label",
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      label: { labelId, name, color: "d73a4a", deleted },
    });
    await deliver(t, orgStream, [
      label(2, 1, "Bug"),
      label(3, 2, "good first issue"),
      review(4, 1, { kind: "issue", labelIds: [1, 2] }),
      review(5, 2, { labelIds: [2] }),
      review(6, 3, {}),
    ]);
    const labels = (groups: string[][]): string =>
      "&labels=" + encodeURIComponent(JSON.stringify(groups));
    const numbers = async (q: string) =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + q, as("person")),
      ).reviews.map((r) => r.number);
    expect(await numbers(labels([["bug"]]))).toEqual([1]);
    expect(await numbers(labels([["bug", "Good First Issue"]]))).toEqual([
      2, 1,
    ]);
    expect(await numbers(labels([["bug"], ["good first issue"]]))).toEqual([1]);
    expect(await numbers("&noLabel=true")).toEqual([3]);
    const listed = reviewsOf(
      await ok(t, "GET", "/reviews?state=all", as("person")),
    ).reviews.map((r) => [r.number, r.labels.map((l) => l.name)]);
    expect(listed).toEqual([
      [3, []],
      [2, ["good first issue"]],
      [1, ["Bug", "good first issue"]],
    ]);
    // A rename is one event, and every entry carrying the label follows it; a deleted label is
    // hidden everywhere, and a restore shows it again, though no entry was sent.
    await deliver(t, orgStream, [
      label(7, 1, "Defect"),
      label(8, 2, "good first issue", true),
    ]);
    expect(await numbers(labels([["bug"]]))).toEqual([]);
    expect(await numbers(labels([["defect"]]))).toEqual([1]);
    expect(await numbers(labels([["good first issue"]]))).toEqual([]);
    expect(await numbers("&noLabel=true")).toEqual([3, 2]);
    // An update while it's deleted doesn't take the label off; the restore brings it back.
    await deliver(t, orgStream, [
      review(9, 2, { labelIds: [] }),
      label(10, 2, "good first issue"),
    ]);
    expect(await numbers(labels([["good first issue"]]))).toEqual([2, 1]);
    for (const bad of [
      "&labels=x",
      "&labels=" + encodeURIComponent("[[]]"),
      "&labels=" +
        encodeURIComponent(
          '[["a"],["b"],["c"],["d"],["e"],["f"],["g"],["h"],["i"],["j"],["k"]]',
        ),
      "&noLabel=1",
    ])
      expect(
        (await call(t, "GET", "/reviews?state=all" + bad, as("person"))).status,
      ).toBe(400);
  });

  it("narrows by parent-issue:, type:, and has:/no: parent-issue, type and sub-issues, as the org names its types now", async () => {
    const t = tenantName("org");
    // The org's types as it starts: Task 1, Bug 2, Feature 3.
    await deliver(t, orgStream, [
      review(2, 1, { kind: "issue", typeId: 2 }),
      review(3, 2, { kind: "issue", parent: 1, typeId: 1 }),
      review(4, 3, { kind: "issue", parent: 1 }),
      review(5, 4, { kind: "issue" }),
    ]);
    const numbers = async (q: string) =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + q, as("person")),
      ).reviews.map((r) => r.number);
    expect(await numbers("&parent=1")).toEqual([3, 2]);
    expect(await numbers("&type=bug")).toEqual([1]);
    expect(await numbers("&parent=1&type=Task")).toEqual([2]);
    // has: and no: parent-issue, type and sub-issues.
    expect(await numbers("&hasParent=true")).toEqual([3, 2]);
    expect(await numbers("&hasParent=false")).toEqual([4, 1]);
    expect(await numbers("&subIssues=true")).toEqual([1]);
    expect(await numbers("&subIssues=false")).toEqual([4, 3, 2]);
    expect(await numbers("&typed=true")).toEqual([2, 1]);
    expect(await numbers("&typed=false")).toEqual([4, 3]);
    // A rename is the org's one row: search follows it.
    await ok(t, "PUT", "/issue-types/2", as("person"), {
      name: "Defect",
      is_enabled: true,
    });
    expect(await numbers("&type=bug")).toEqual([]);
    expect(await numbers("&type=defect")).toEqual([1]);
    // A type the org deletes is none.
    await ok(t, "DELETE", "/issue-types/1", as("person"));
    expect(await numbers("&typed=false")).toEqual([4, 3, 2]);
    expect(
      (await call(t, "GET", "/reviews?state=all&type=", as("person"))).status,
    ).toBe(400);
  });

  it("narrows by created, closed and merged times, and places each queued pull in its base's queue", async () => {
    const t = tenantName("org");
    const queue = (
      base: string,
      seq: number,
      state: Reviews.Queue["state"] = "queued",
    ): Reviews.Queue => ({ base, seq, state, enqueuedAt: T0 + seq });
    await deliver(t, orgStream, [
      review(2, 1, { kind: "issue", createdAt: T0 - 300 }),
      review(3, 2, {
        state: "merged",
        createdAt: T0 - 200,
        closedAt: T0 - 50,
        mergedAt: T0 - 50,
      }),
      review(4, 3, {
        createdAt: T0 - 100,
        queue: queue("main", 5, "building"),
      }),
      review(5, 4, { createdAt: T0 - 90, queue: queue("main", 9) }),
      review(6, 5, { createdAt: T0 - 80, queue: queue("dev", 7) }),
    ]);
    const listed = async (q: string) =>
      reviewsOf(await ok(t, "GET", "/reviews?state=all" + q, as("person")))
        .reviews;
    const numbers = async (q: string) => (await listed(q)).map((r) => r.number);
    expect(await numbers("&created=" + String(T0 - 250) + "..")).toEqual([
      5, 4, 3, 2,
    ]);
    expect(await numbers("&created=.." + String(T0 - 100))).toEqual([3, 2, 1]);
    expect(await numbers("&closed=" + String(T0 - 60) + "..")).toEqual([2]);
    expect(await numbers("&mergedAt=.." + String(T0))).toEqual([2]);
    const all = await listed("");
    expect(
      all.map((r) => [r.number, r.queue?.position, r.queue?.state]),
    ).toEqual([
      [5, 1, "queued"],
      [4, 2, "queued"],
      [3, 1, "building"],
      [2, undefined, undefined],
      [1, undefined, undefined],
    ]);
    expect(all.find((r) => r.number === 2)).toMatchObject({
      createdAt: T0 - 200,
      closedAt: T0 - 50,
      mergedAt: T0 - 50,
      queue: null,
    });
    // #3 leaves the queue: the one behind it moves up with nothing sent for it.
    await deliver(t, orgStream, [review(7, 3, { createdAt: T0 - 100 })]);
    expect(
      (await listed("")).map((r) => [r.number, r.queue?.position ?? null]),
    ).toEqual([
      [3, null],
      [5, 1],
      [4, 1],
      [2, null],
      [1, null],
    ]);
    expect(
      (await call(t, "GET", "/reviews?state=all&created=x", as("person")))
        .status,
    ).toBe(400);
  });

  it("lists only pull requests or only issues, with a pull's own state, the reader's verdict and role", async () => {
    const t = tenantName("org");
    const pull: Reviews.Pull = {
      baseRef: "main",
      draft: true,
      reviewState: "changes_requested",
      mergeable: "conflicting",
      waitingOn: { kind: "author", accounts: [A.person] },
      failingRequired: [],
      failingUrls: [],
      checks: null,
      additions: 12,
      deletions: 3,
      changedFiles: 2,
      revision: 2,
      verdicts: [
        { accountId: A.member, state: "changes_requested", revision: 2 },
        { accountId: A.person, state: "approved", revision: 1 },
      ],
    };
    await deliver(t, orgStream, [
      review(2, 1, { kind: "issue", comments: 4 }),
      review(3, 2, { pull, comments: 1 }),
    ]);
    const pulls = reviewsOf(
      await ok(t, "GET", "/reviews?kind=pull", as("member")),
    );
    // A reader sees their own verdict, not everyone's.
    const { verdicts: _all, ...listed } = pull;
    expect(pulls.reviews).toEqual([
      expect.objectContaining({
        number: 2,
        kind: "pull",
        comments: 1,
        pull: {
          ...listed,
          myVerdict: { state: "changes_requested", current: true },
        },
        role: "read",
      }),
    ]);
    const asPerson = reviewsOf(
      await ok(t, "GET", "/reviews?kind=pull", as("person")),
    );
    expect(asPerson.reviews[0]?.pull?.myVerdict).toEqual({
      state: "approved",
      current: false,
    });
    const asStranger = reviewsOf(
      await ok(t, "GET", "/reviews?kind=pull&filter=all", as("stranger")),
    );
    expect(asStranger.reviews.map((r) => r.pull?.myVerdict ?? null)).toEqual(
      asStranger.reviews.map(() => null),
    );
    // A later entry carries 30 other reviewers' verdicts and a new revision: member's, given
    // earlier, is still found, and no longer current.
    await deliver(t, orgStream, [
      review(4, 2, {
        pull: {
          ...pull,
          revision: 3,
          verdicts: Array.from({ length: 30 }, (_, i) => ({
            accountId: 700_000 + i,
            state: "approved" as const,
            revision: 3,
          })),
        },
        comments: 1,
      }),
    ]);
    const later = reviewsOf(
      await ok(t, "GET", "/reviews?kind=pull", as("member")),
    );
    expect(later.reviews[0]?.pull?.myVerdict).toEqual({
      state: "changes_requested",
      current: false,
    });
    const issues = reviewsOf(
      await ok(t, "GET", "/reviews?kind=issue", as("member")),
    );
    expect(issues.reviews).toEqual([
      expect.objectContaining({
        number: 1,
        kind: "issue",
        comments: 4,
        pull: null,
      }),
    ]);
    // The merge's pull narrows to one repository the same way.
    const inRepo = async (repoId: number): Promise<number[]> =>
      reviewsOf(
        await ok(
          t,
          "GET",
          "/feed/pull?kind=reviews&filter=all&repoId=" + String(repoId),
          as("member"),
        ),
      ).reviews.map((r) => r.number);
    expect(await inRepo(REPOS.orgRepo)).toEqual([2, 1]);
    expect(await inRepo(REPOS.orgRepo + 999)).toEqual([]);
    expect(
      (await call(t, "GET", "/reviews?kind=epic", as("member"))).status,
    ).toBe(400);
  });

  it("searches titles: every word, as the index follows each write, with FTS syntax only text", async () => {
    const t = tenantName("org");
    await deliver(t, orgStream, [
      review(2, 1, { kind: "issue", title: "Login fails on Safari" }),
      review(3, 2, { title: "Fix login redirect" }),
      review(4, 3, { title: "Faster merges", state: "closed" }),
    ]);
    const found = async (q: string, state = "all"): Promise<number[]> =>
      reviewsOf(
        await ok(
          t,
          "GET",
          "/reviews?filter=all&state=" + state + "&q=" + encodeURIComponent(q),
          as("member"),
        ),
      ).reviews.map((r) => r.number);
    expect(await found("login")).toEqual([2, 1]);
    expect(await found("LOGIN safari")).toEqual([1]);
    expect(await found("login", "open")).toEqual([2, 1]);
    expect(await found("merges", "open")).toEqual([]);
    expect(await found('"( login* OR')).toEqual([]);
    // Blank searches nothing: the list as it is.
    expect(await found("   ")).toEqual([3, 2, 1]);
    // A retitle moves the entry's index entry with it; an older delivery leaves both alone.
    await deliver(t, orgStream, [
      review(5, 2, { title: "Redirect after sign-in" }),
      review(6, 1, { title: "Stale", updatedAt: T0 }),
    ]);
    expect(await found("login")).toEqual([1]);
    expect(await found("redirect")).toEqual([2]);
    expect(await found("stale")).toEqual([]);
    await deliver(t, orgStream, [
      {
        type: "review/removed",
        seq: 7,
        at: T0 + 7,
        repoId: REPOS.orgRepo,
        number: 1,
      },
    ]);
    expect(await found("login")).toEqual([]);
    // The merge's pull searches the same way.
    expect(
      reviewsOf(
        await ok(
          t,
          "GET",
          "/feed/pull?kind=reviews&filter=all&state=all&q=redirect",
          as("member"),
        ),
      ).reviews.map((r) => r.number),
    ).toEqual([2]);
  });

  it("keeps each wiki page its repository streams, its words replaced by a rewrite and gone with the page or the repository", async () => {
    const t = tenantName("org");
    const page = (
      seq: number,
      path: string,
      title: string,
      text: string,
    ): Ingest.WikiPageEvent => ({
      type: "wiki/page",
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      path,
      title,
      text,
      updatedAt: null,
      updatedBy: null,
    });
    const found = (q: string): Promise<string[]> =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ path: string }>(
              "SELECT w.path FROM wiki_text_fts f JOIN wiki_text w ON w.id = f.rowid " +
                "WHERE wiki_text_fts MATCH ? ORDER BY w.path",
              q,
            )
            .toArray()
            .map((r) => r.path),
      );
    await deliver(t, orgStream, [
      page(2, "Home.md", "Home", "Deploying the site"),
      page(3, "Ops/Backups.md", "Backups", "Restore a backup by hand"),
    ]);
    expect(await found("backup")).toEqual(["Ops/Backups.md"]);
    // Words as typed: one wiki's own search finds forms, this doesn't.
    expect(await found("deploy")).toEqual([]);
    expect(await found("deploying")).toEqual(["Home.md"]);
    // A rewrite replaces the page's words; a removal takes them.
    await deliver(t, orgStream, [
      page(4, "Home.md", "Home", "Releasing the site"),
      {
        type: "wiki/page-removed",
        seq: 5,
        at: T0 + 5,
        repoId: REPOS.orgRepo,
        path: "Ops/Backups.md",
      },
    ]);
    expect(await found("deploying")).toEqual([]);
    expect(await found("releasing")).toEqual(["Home.md"]);
    expect(await found("backup")).toEqual([]);
    // The repository leaving takes its wiki's pages.
    await deliver(t, orgStream, [
      {
        type: "repo/removed",
        seq: 6,
        at: T0 + 6,
        repoId: REPOS.orgRepo,
        why: "repository-purged",
        cause: null,
      },
    ]);
    expect(await found("releasing")).toEqual([]);
    expect(
      await runInDurableObject(
        env.TenantDomain.getByName(t),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql.exec("SELECT 1 FROM wiki_text").toArray().length,
      ),
    ).toBe(0);
  });

  it("lists open pull requests the longest waiting first; a wait restarts only when whom it waits on changes", async () => {
    const t = tenantName("org");
    const pull = (
      kind: Reviews.Pull["waitingOn"]["kind"],
      accounts: number[],
    ): Reviews.Pull => ({
      baseRef: "main",
      draft: false,
      reviewState: "none",
      mergeable: "clean",
      waitingOn: { kind, accounts },
      failingRequired: [],
      failingUrls: [],
      checks: null,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      revision: 1,
      verdicts: [],
    });
    await deliver(t, orgStream, [
      review(2, 1, { pull: pull("reviewers", [A.member]) }),
      review(3, 2, { pull: pull("reviewers", [A.member]) }),
      review(4, 3, { pull: pull("author", [A.person]) }),
      review(5, 4, { kind: "issue" }),
      // Pull 1 changes again but still waits on member: its wait goes on from seq 2.
      review(6, 1, { pull: pull("reviewers", [A.member]), comments: 3 }),
      // Pull 2 now waits on its author: its wait restarts at seq 7.
      review(7, 2, { pull: pull("author", [A.person]) }),
    ]);
    const waiting = async (
      path: string,
    ): Promise<{
      numbers: number[];
      since: (number | null)[];
      cursor: string | null;
    }> => {
      const a = reviewsOf(await ok(t, "GET", path, as("member")));
      return {
        numbers: a.reviews.map((r) => r.number),
        since: a.reviews.map((r) => r.waitingSince),
        cursor: a.cursor,
      };
    };
    const all = await waiting("/reviews?sort=waiting");
    expect(all.numbers).toEqual([1, 3, 2]);
    expect(all.since).toEqual([T0 + 2, T0 + 4, T0 + 7]);
    // A page at a time, in the same order; an update-order cursor isn't one of its.
    const first = await waiting("/reviews?sort=waiting&limit=2");
    expect(first.numbers).toEqual([1, 3]);
    const rest = await waiting(
      "/reviews?sort=waiting&limit=2&cursor=" +
        encodeURIComponent(String(first.cursor)),
    );
    expect(rest.numbers).toEqual([2]);
    const wrong = await call(
      t,
      "GET",
      "/reviews?sort=waiting&cursor=" + encodeURIComponent(String(T0) + ".1.1"),
      as("member"),
    );
    expect(wrong.status).toBe(400);
    await wrong.text();
    // The merge's pull reads the same order.
    expect(
      reviewsOf(
        await ok(t, "GET", "/feed/pull?kind=waiting&filter=all", as("member")),
      ).reviews.map((r) => r.number),
    ).toEqual([1, 3, 2]);
  });

  it("searches bodies and comments too, as each update carries them, up to 16,000 characters", async () => {
    const t = tenantName("org");
    const withText = (
      seq: number,
      number: number,
      text: string,
      over: Partial<Reviews.Entry> = {},
    ): Ingest.StreamEvent => {
      const e = review(seq, number, over);
      if (e.type !== "review/upsert") throw new Error("not a review");
      return { ...e, text };
    };
    await deliver(t, orgStream, [
      withText(2, 1, "The token expires\nSeen on staging too", {
        kind: "issue",
        title: "Login fails",
      }),
      withText(3, 2, "x ".repeat(8_000) + "zeppelin"),
      // An older sender sends no text: its title alone is found.
      review(4, 3, { title: "Quiet one" }),
    ]);
    const found = async (q: string, more = ""): Promise<number[]> =>
      reviewsOf(
        await ok(
          t,
          "GET",
          "/reviews?filter=all&state=all&q=" + encodeURIComponent(q) + more,
          as("member"),
        ),
      ).reviews.map((r) => r.number);
    expect(await found("token")).toEqual([1]);
    // Words are whole, unless the last may be the start of one (Add item's picker, as it's typed).
    expect(await found("login tok")).toEqual([]);
    expect(await found("login tok", "&prefix=1")).toEqual([1]);
    expect(await found("staging login")).toEqual([1]);
    expect(await found("quiet")).toEqual([3]);
    // Past 16,000 characters the text isn't kept.
    expect(await found("zeppelin")).toEqual([]);
    // A new comment arrives as the item's next update: its words replace the old text's.
    await deliver(t, orgStream, [
      withText(5, 1, "The token expires\nFixed by rotating keys"),
    ]);
    expect(await found("rotating")).toEqual([1]);
    expect(await found("staging")).toEqual([]);
  });

  it("lists an invitee's own pending invitations at the org, and no one else's", async () => {
    const t = tenantName("org");
    const mine = await ok(t, "GET", "/reach/invitations", as("stranger"));
    expect(mine).toEqual({
      invitations: [
        expect.objectContaining({
          inviteId: 1,
          kind: "org",
          inviteeId: A.stranger,
          invitedBy: A.person,
          answerable: true,
        }),
      ],
      more: false,
      omitted: false,
      administers: false,
    });
    expect(await ok(t, "GET", "/reach/invitations", as("member"))).toEqual({
      invitations: [],
      more: false,
      omitted: false,
      administers: false,
    });
  });

  it("answers the org's own invitations to someone outside with none of theirs as 404", async () => {
    const t = tenantName("org");
    const list = "/reach/invitations?kind=org";
    // Invited, the outsider sees their own; declined, the list isn't theirs to read.
    expect(await ok(t, "GET", list, as("stranger"))).toMatchObject({
      invitations: [{ inviteeId: A.stranger }],
    });
    await ok(t, "DELETE", "/reach/invitations/1", as("stranger"));
    const after = await call(t, "GET", list, as("stranger"));
    expect(after.status).toBe(404);
    await after.text();
    // A member reads it: none they may see is an empty list.
    expect(await ok(t, "GET", list, as("member"))).toMatchObject({
      invitations: [],
    });
  });

  it("answers one repository's invitations to whoever can't read it as if it weren't there", async () => {
    const t = tenantName("org");
    const of = "/reach/invitations?kind=repo&repoId=" + String(REPOS.orgRepo);
    const missing =
      "/reach/invitations?kind=repo&repoId=" + String(REPOS.orgRepo + 999);
    // The stranger's own org invitation doesn't make the private repository theirs to see.
    for (const path of [of, missing]) {
      const r = await call(t, "GET", path, as("stranger"));
      expect(r.status).toBe(404);
      await r.text();
    }
    // A member reads it by the org's base role: an empty list, not an absence.
    expect(await ok(t, "GET", of, as("member"))).toEqual({
      invitations: [],
      more: false,
      omitted: false,
      administers: false,
    });
    // Invited to it, the stranger sees their own invitation.
    await ok(t, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.stranger,
      role: "read",
    });
    expect(await ok(t, "GET", of, as("stranger"))).toMatchObject({
      invitations: [{ inviteeId: A.stranger, answerable: true }],
      // Theirs, but not the repository's list: REST answers them 404 (docs/api/v3.md, members:admin).
      administers: false,
    });
    // The org's owner administers it.
    expect(await ok(t, "GET", of, as("person"))).toMatchObject({
      administers: true,
    });
  });

  it("changes a repository's reach only within the caller's chain, token and grant", async () => {
    const t = tenantName("org");
    const sealed = async (
      p: Principal,
      method: string,
      path: string,
      body: unknown,
    ): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: p,
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
      await res.text();
      return res.status;
    };
    const invite = (p: Principal): Promise<number> =>
      sealed(p, "POST", "/reach/invitations", {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId: A.stranger,
        role: "admin",
      });
    const token = (
      repos: readonly number[] | "all",
      scopes: Readonly<Record<string, "read" | "write">>,
    ): Principal["token"] => ({
      id: "t1",
      scopes,
      repos,
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    });
    // Agents hold their owner's repositories by explicit grants (A-339).
    await ok(
      t,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    // The org's agent ranks admin by its grant, but one a member made is capped by them.
    expect(await invite({ ...principal("orgAgent"), chain: [A.member] })).toBe(
      403,
    );
    // An owner's token limited to another repository: as if this one weren't there.
    const owner = principal("person");
    expect(
      await invite({
        ...owner,
        token: token([REPOS.personRepo], { administration: "write" }),
      }),
    ).toBe(404);
    // …or without administration:write: refused.
    expect(
      await invite({
        ...owner,
        token: token([REPOS.orgRepo], { contents: "read" }),
      }),
    ).toBe(403);
    // A restricted token can't change the org as a whole.
    expect(
      await sealed(
        {
          ...owner,
          token: token([REPOS.orgRepo], { administration: "write" }),
        },
        "PUT",
        "/reach/base",
        { base: "write" },
      ),
    ).toBe(403);
    // Within all three, it goes through.
    expect(
      await invite({
        ...owner,
        token: token([REPOS.orgRepo], { administration: "write" }),
      }),
    ).toBeLessThan(300);
  });

  it("keeps the org's writes to its owners' full credentials, its teams' names and ids its own, and its invitations to a day's", async () => {
    const t = tenantName("org");
    const send = async (
      p: Principal,
      method: string,
      path: string,
      body: unknown = null,
    ): Promise<{ readonly status: number; readonly body: unknown }> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: p,
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            ...(body === null ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
        },
      );
      const text = await res.text();
      return {
        status: res.status,
        body: text === "" ? null : JSON.parse(text),
      };
    };
    const tokened = (
      who: Account,
      repos: readonly number[] | "all",
      scopes: Readonly<Record<string, "read" | "write">>,
    ): Principal => ({
      ...principal(who),
      token: {
        id: "t1",
        scopes,
        repos,
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    });
    // Every org-level write refuses a fine-grained token, however wide (main's fineGrainedWrite).
    const wide = tokened("person", "all", {
      administration: "write",
      metadata: "read",
    });
    expect(
      (await send(wide, "PUT", "/reach/base", { base: "read" })).status,
    ).toBe(403);
    expect(
      (await send(wide, "POST", "/reach/teams", { slug: "x", name: "x" }))
        .status,
    ).toBe(403);
    // …and leaving the org takes the member's own full credential.
    const leaving = tokened("member", "all", { metadata: "read" });
    expect(
      (await send(leaving, "DELETE", "/reach/members/" + String(A.member)))
        .status,
    ).toBe(403);
    // A team's grant is the owners' to give, not a repository admin's.
    const core = String(
      Reflect.get(
        Object(
          await ok(t, "POST", "/reach/teams", as("person"), {
            slug: "core",
            name: "Core",
          }),
        ),
        "teamId",
      ),
    );
    await ok(
      t,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.member),
      as("person"),
      { role: "admin" },
    );
    const byAdmin = await call(
      t,
      "PUT",
      "/reach/teams/" + core + "/grants/" + String(REPOS.orgRepo),
      as("member"),
      { role: "write" },
    );
    expect(byAdmin.status).toBe(403);
    await byAdmin.text();
    // A repository admin lists its invitations only on administration:write (main's
    // can(members:admin)).
    await ok(t, "POST", "/reach/invitations", as("member"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.stranger,
      role: "read",
    });
    const listed = async (p: Principal): Promise<number> => {
      const v: unknown = Reflect.get(
        Object((await send(p, "GET", "/reach/invitations")).body),
        "invitations",
      );
      return Array.isArray(v)
        ? v.filter((x) => Reflect.get(Object(x), "repoId") === REPOS.orgRepo)
            .length
        : -1;
    };
    expect(
      await listed(tokened("member", [REPOS.orgRepo], { metadata: "read" })),
    ).toBe(0);
    expect(
      await listed(
        tokened("member", [REPOS.orgRepo], {
          administration: "write",
          metadata: "read",
        }),
      ),
    ).toBe(1);
    // A team takes no agent's name: `@org/x` names either.
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'Scout', 'scout')",
      )
      .bind(A.orgAgent, A.org)
      .run();
    const named = await call(t, "POST", "/reach/teams", as("person"), {
      slug: "scout",
      name: "Scout",
    });
    expect(named.status).toBe(409);
    await named.text();
    // A team's id is never handed out twice, and none is chosen.
    const temp = Number(
      Reflect.get(
        Object(
          await ok(t, "POST", "/reach/teams", as("person"), {
            slug: "temp",
            name: "Temp",
          }),
        ),
        "teamId",
      ),
    );
    await ok(t, "DELETE", "/reach/teams/" + String(temp), as("person"));
    const again = Number(
      Reflect.get(
        Object(
          await ok(t, "POST", "/reach/teams", as("person"), {
            slug: "temp",
            name: "Temp",
          }),
        ),
        "teamId",
      ),
    );
    expect(again).toBeGreaterThan(temp);
    const chosen = await call(
      t,
      "PUT",
      "/reach/teams/" + String(temp),
      as("person"),
      {
        slug: "temp-two",
        name: "Temp",
      },
    );
    expect(chosen.status).toBe(404);
    await chosen.text();
    const long = await call(t, "POST", "/reach/teams", as("person"), {
      slug: "long",
      name: "x".repeat(101),
    });
    expect(long.status).toBe(400);
    await long.text();
    // Fifty invitations a day from the org, and fifty from each repository.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_i: TenantDomain, state: DurableObjectState) => {
        for (let i = 0; i < 50; i++) {
          state.storage.sql.exec(
            "INSERT INTO invitations_made (scope, at) VALUES (0, ?)",
            Date.now(),
          );
          state.storage.sql.exec(
            "INSERT INTO invitations_made (scope, at) VALUES (?, ?)",
            REPOS.orgRepo,
            Date.now(),
          );
        }
      },
    );
    const toOrg = await call(
      t,
      "PUT",
      "/reach/members/" + String(A.stranger),
      as("person"),
      { role: "member" },
    );
    expect(toOrg.status).toBe(422);
    expect(await toOrg.json()).toMatchObject({ type: "invitation-limit" });
    const toRepo = await call(t, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.agent,
      role: "read",
    });
    expect(toRepo.status).toBe(422);
    expect(await toRepo.json()).toMatchObject({ type: "invitation-limit" });
  });

  it("holds at most 100 invitations waiting for one account at its home", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("person")),
      (_i: TenantDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const invitation = (n: number): Reach.Invitation => ({
          inviteId: n,
          kind: "repo",
          repoId: 70_000 + n,
          inviteeId: A.person,
          role: "read",
          invitedBy: A.stranger,
          createdAt: 1,
          expiresAt: Date.now() + 60_000,
          refs: null,
          paths: null,
        });
        for (let n = 1; n <= 101; n++)
          ViewsSql.putReceived(sql, A.person, 9_000 + n, invitation(n));
        expect(
          sql
            .exec<{ readonly n: number }>(
              "SELECT COUNT(*) AS n FROM received_invitations WHERE account_id = ?",
              A.person,
            )
            .one().n,
        ).toBe(100);
      },
    );
  });

  it("untrims a repository's people for a writer only on a token that writes contents, and lists only the repositories its token reaches", async () => {
    const t = tenantName("org");
    await grantByInvitation(t, REPOS.orgRepo, "stranger", { role: "write" });
    const people = async (p: Principal): Promise<unknown> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: p,
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local/reach/people?repoId=" + String(REPOS.orgRepo),
        { headers: { Authorization: "Bearer " + seal } },
      );
      return Reflect.get(Object(await res.json()), "trimmed");
    };
    const token = (
      scopes: Readonly<Record<string, "read" | "write">>,
    ): Principal => ({
      ...principal("stranger"),
      token: {
        id: "t1",
        scopes,
        repos: [REPOS.orgRepo],
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    });
    expect(await people(token({ metadata: "read" }))).toBe(true);
    expect(await people(token({ metadata: "read", contents: "write" }))).toBe(
      false,
    );
    // The Users list names a grant only on a repository the viewer's token reaches (main's only()).
    const users = async (
      repos: readonly number[] | "all",
    ): Promise<unknown[]> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal("person"),
          token: {
            id: "t2",
            scopes: { metadata: "read" },
            repos,
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local/reach/users",
        { headers: { Authorization: "Bearer " + seal } },
      );
      const v: unknown = Reflect.get(Object(await res.json()), "users");
      return Array.isArray(v)
        ? v.map((u): unknown => Reflect.get(Object(u), "accountId"))
        : [];
    };
    expect(await users("all")).toContain(A.stranger);
    expect(await users([REPOS.personRepo])).not.toContain(A.stranger);
  });

  it("reads and answers reach only within the caller's token and grant, as main did", async () => {
    const t = tenantName("org");
    const send = async (
      p: Principal,
      method: string,
      path: string,
      body: unknown = null,
    ): Promise<{ readonly status: number; readonly body: unknown }> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: p,
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            ...(body === null ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
        },
      );
      const text = await res.text();
      return {
        status: res.status,
        body: text === "" ? null : JSON.parse(text),
      };
    };
    const person = principal("person");
    const elsewhere: Principal = {
      ...person,
      token: {
        id: "t1",
        scopes: { metadata: "read", administration: "write" },
        repos: [REPOS.personRepo],
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    };
    const repo = String(REPOS.orgRepo);
    // A token for another repository: the org's repository's people and assignees are not its.
    expect(
      (await send(elsewhere, "GET", "/reach/people?repoId=" + repo)).status,
    ).toBe(404);
    expect(
      (await send(elsewhere, "GET", "/reach/assignable?repoId=" + repo)).status,
    ).toBe(404);
    // Nor its invitations, though the person owns the org.
    await ok(t, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.stranger,
      role: "write",
    });
    const listed = (body: unknown): unknown[] => {
      const v: unknown = Reflect.get(Object(body), "invitations");
      return Array.isArray(v) ? v : [];
    };
    const ours = (body: unknown): unknown[] =>
      listed(body).filter(
        (v) => Reflect.get(Object(v), "repoId") === REPOS.orgRepo,
      );
    const all = await send(person, "GET", "/reach/invitations");
    const mine = listed(all.body).find(
      (v) =>
        Reflect.get(Object(v), "repoId") === REPOS.orgRepo &&
        Reflect.get(Object(v), "inviteeId") === A.stranger,
    );
    expect(mine).toBeDefined();
    const narrowed = await send(elsewhere, "GET", "/reach/invitations");
    expect(narrowed.status).toBe(200);
    expect(ours(narrowed.body)).toEqual([]);
    // The invitee answers on their own credential, never a token's.
    const id = String(Reflect.get(Object(mine), "inviteId"));
    const strangerToken: Principal = {
      ...principal("stranger"),
      token: {
        id: "t2",
        scopes: { metadata: "read", administration: "write" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    };
    expect(
      (
        await send(
          strangerToken,
          "POST",
          "/reach/invitations/" + id + "/accept",
        )
      ).status,
    ).toBe(403);
    expect(
      (await send(strangerToken, "DELETE", "/reach/invitations/" + id)).status,
    ).toBe(403);
    await ok(t, "POST", "/reach/invitations/" + id + "/accept", as("stranger"));
    // An org's base role is its members' to know.
    await ok(t, "PUT", "/reach/base", as("person"), { base: "read" });
    expect(await ok(t, "GET", "/", as("member"))).toMatchObject({
      base: "read",
    });
    expect(await ok(t, "GET", "/", as("stranger"))).toMatchObject({
      base: null,
    });
  });

  it("names who can be assigned to the org's members and to whoever may assign, never to a reader from outside", async () => {
    const t = tenantName("org");
    await deliver(t, { kind: "repo", id: REPOS.orgRepo }, [
      {
        type: "repo/visibility",
        seq: 2,
        at: 0,
        repoId: REPOS.orgRepo,
        visibility: "public",
      },
    ]);
    const assignable = (who: Account): Promise<unknown> =>
      ok(
        t,
        "GET",
        "/reach/assignable?repoId=" + String(REPOS.orgRepo),
        as(who),
      );
    const everyone = { ids: [A.person, A.member], more: false };
    expect(await assignable("member")).toEqual(everyone);
    // A stranger reads the public repository, but the list would name the org's members.
    expect(await assignable("stranger")).toEqual({ ids: [], more: false });
    // Given triage (an accepted invitation's row), the stranger may assign, so it reads who can be.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          state.storage.sql.exec(
            "INSERT INTO access (repo_id, account_id, role, refs, paths) VALUES (?, ?, 'triage', NULL, NULL)",
            REPOS.orgRepo,
            A.stranger,
          );
        });
      },
    );
    expect(await assignable("stranger")).toEqual(everyone);
  });

  it("ranks at most 2,000 assignable candidates, and says more only when some are left", async () => {
    const t = tenantName("org");
    // Read-only collaborators: candidates the scan ranks, none of them assignable.
    const readers = async (from: number, to: number): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName(t),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            for (let i = from; i < to; i++)
              state.storage.sql.exec(
                "INSERT INTO access (repo_id, account_id, role, refs, paths) VALUES (?, ?, 'read', NULL, NULL)",
                REPOS.orgRepo,
                800_000 + i,
              );
          });
        },
      );
    };
    const assignable = async (): Promise<unknown> =>
      ok(
        t,
        "GET",
        "/reach/assignable?repoId=" + String(REPOS.orgRepo),
        as("member"),
      );
    await readers(0, 1_900);
    expect(await assignable()).toEqual({
      ids: [A.person, A.member],
      more: false,
    });
    await readers(1_900, 2_050);
    expect(await assignable()).toEqual({
      ids: [A.person, A.member],
      more: true,
    });
  });

  it("finds a viewer's own invitation past 100 others; an owner reads 100 and more; the 1,001st is refused", async () => {
    const t = tenantName("org");
    const far = Date.now() + 86_400_000;
    // 150 invitations to others, ahead of the stranger's (made in the world, id 1, now moved last).
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: TenantDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        sql.exec(
          "UPDATE invitations SET invite_id = 10000 WHERE invite_id = 1",
        );
        seeded(state, () => {
          for (let i = 0; i < 150; i++)
            sql.exec(
              "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) " +
                "VALUES (?, 'org', NULL, ?, 'member', ?, 0, ?)",
              i + 2,
              900_000 + i,
              A.person,
              far,
            );
        });
      },
    );
    const mine = await ok(t, "GET", "/reach/invitations", as("stranger"));
    expect(mine).toEqual({
      invitations: [
        expect.objectContaining({
          inviteId: 10000,
          inviteeId: A.stranger,
          answerable: true,
        }),
      ],
      more: false,
      omitted: false,
      administers: false,
    });
    const all: unknown = await ok(t, "GET", "/reach/invitations", as("person"));
    expect(Reflect.get(Object(all), "more")).toBe(true);
    expect(Reflect.get(Object(all), "invitations")).toHaveLength(100);
    // Up to the cap: 151 live now, 849 more fill it; the next is refused, a replacement isn't.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          for (let i = 150; i < 999; i++)
            state.storage.sql.exec(
              "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) " +
                "VALUES (?, 'org', NULL, ?, 'member', ?, 0, ?)",
              i + 2,
              900_000 + i,
              A.person,
              far,
            );
        });
      },
    );
    const full = await call(t, "POST", "/reach/invitations", as("person"), {
      kind: "org",
      repoId: null,
      inviteeId: 990_000,
      role: "member",
    });
    expect(full.status).toBe(422);
    expect(await full.json()).toMatchObject({ type: "too-many-invitations" });
    const again = await call(t, "POST", "/reach/invitations", as("person"), {
      kind: "org",
      repoId: null,
      inviteeId: A.stranger,
      role: "member",
    });
    expect(again.status).toBe(201);
  });

  it("tells the invitee's home what it received, and that it's gone once declined", async () => {
    const org = tenantName("org");
    const home = tenantName("stranger");
    await ok(home, "POST", "/", auth("construct"), {
      tenantId: A.stranger,
      kind: "User",
      firstOwner: null,
    });
    const drain = async (): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName(org),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        },
      );
    };
    await drain();
    const received = async (): Promise<unknown> =>
      Reflect.get(
        Object(await ok(home, "GET", "/views/invitations", as("stranger"))),
        "invitations",
      );
    expect(await received()).toEqual([
      expect.objectContaining({
        tenantId: A.org,
        inviteId: 1,
        kind: "org",
        repoId: null,
        role: "member",
        inviteeId: A.stranger,
        invitedBy: A.person,
      }),
    ]);
    // Only the invitee's own: another account at the same home reads none.
    expect(await ok(home, "GET", "/views/invitations", as("person"))).toEqual({
      invitations: [],
      cursor: null,
    });
    await ok(org, "DELETE", "/reach/invitations/1", as("stranger"));
    await drain();
    expect(await received()).toEqual([]);
    const bad = await call(
      home,
      "GET",
      "/views/invitations?cursor=x",
      as("stranger"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("counts the owner's agents' events, pushes and grants at any Tenant, for whoever's inside", async () => {
    const t = tenantName("person");
    await deliver(t, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "feed/event",
        seq: 2,
        at: T0,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "pulls.opened",
        payload: {},
        involved: [],
        subject: null,
        title: null,
      },
    ]);
    expect(await ok(t, "GET", "/feed/agents", as("person"))).toEqual({
      agents: [
        {
          agentId: A.agent,
          events: 1,
          lastAt: T0,
          lastPushAt: null,
          repos: 0,
          shared: [],
          sharedMore: false,
          now: null,
        },
      ],
    });
    // A grant and a push show; asked for a page of ids, any that isn't the owner's agent is left out.
    await ok(
      t,
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "write" },
    );
    await deliver(t, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "feed/event",
        seq: 3,
        at: T0 + 5,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "refs.pushed",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
    ]);
    expect(
      await ok(
        t,
        "GET",
        "/feed/agents?ids=" + String(A.person) + "," + String(A.agent),
        as("person"),
      ),
    ).toEqual({
      agents: [
        {
          agentId: A.agent,
          events: 2,
          lastAt: T0 + 5,
          lastPushAt: T0 + 5,
          repos: 1,
          // Named, with its grant, where the reader sees it (main's /agents rows).
          shared: [
            { repoId: REPOS.personRepo, name: "mona/kiosk", role: "writer" },
          ],
          sharedMore: false,
          now: null,
        },
      ],
    });
    // A grant another Tenant told this home of counts too (received_grants, views' granted).
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO received_grants (account_id, repo_id, tenant_id, role) VALUES (?, ?, ?, ?)",
          A.agent,
          REPOS.orgRepo,
          A.org,
          "read",
        );
      },
    );
    // The directory's copy for the site administrators' list: written from the home's queue once
    // its grants change (views/agent-reach), its own agents only, here and elsewhere counted.
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, created_at) VALUES (?, ?, 'bot', 'bot', 1)",
      )
      .bind(A.agent, A.person)
      .run();
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      async (instance: TenantDomain, state: DurableObjectState) => {
        expect(
          state.storage.sql
            .exec(
              "SELECT type FROM actor_queue WHERE type = 'views/agent-reach'",
            )
            .toArray().length,
        ).toBe(1);
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
        expect(
          state.storage.sql.exec("SELECT * FROM agent_reach_marks").toArray(),
        ).toEqual([]);
      },
    );
    expect(
      await env.directory
        .prepare("SELECT repos FROM agent_reach WHERE id = ?")
        .bind(A.agent)
        .first("repos"),
    ).toBe(2);
    // Counted, but not named: it isn't here.
    expect(await ok(t, "GET", "/feed/agents", as("person"))).toMatchObject({
      agents: [
        { agentId: A.agent, repos: 2, shared: [{ name: "mona/kiosk" }] },
      ],
    });
    expect(
      (await call(t, "GET", "/feed/agents?ids=x", as("person"))).status,
    ).toBe(400);
    expect((await call(t, "GET", "/feed/agents", as("stranger"))).status).toBe(
      404,
    );
    // The person through their Claude connector reads it as they do: a connector acts as them.
    const connector = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("person"),
        kind: "connector",
        credential: { kind: "connector", app: "Claude (claude.ai)" },
      },
    });
    const viaConnector = await env.TenantDomain.getByName(t).fetch(
      "https://tenant.local/feed/agents",
      { headers: { Authorization: "Bearer " + connector } },
    );
    expect(viaConnector.status).toBe(200);
    expect(await viaConnector.json()).toMatchObject({
      agents: [{ agentId: A.agent }],
    });
    // An org's members read its agents' page, as they read its people; outside it, nothing.
    const org = tenantName("org");
    expect(await ok(org, "GET", "/feed/agents", as("member"))).toMatchObject({
      agents: [{ agentId: A.orgAgent, events: 0 }],
    });
    const outside = await call(org, "GET", "/feed/agents", as("stranger"));
    expect(outside.status).toBe(404);
    await outside.text();
  });

  it("tells an org's agent with a grant for some repositories where the agents it reads stand", async () => {
    const org = tenantName("org");
    await runInDurableObject(
      env.TenantDomain.getByName(org),
      (_i: TenantDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE agent_grants SET limits = ? WHERE account_id = ?",
            JSON.stringify({ ...ORG_AGENT_GRANT, repos: [REPOS.orgRepo] }),
            A.orgAgent,
          )
          .toArray();
      },
    );
    // The whole feed stays those inside's: its grant doesn't read every repository (and this 404
    // is what MCP's `agents` read as no session known, for every agent).
    const feed = await call(
      org,
      "GET",
      "/feed/agents?ids=" + String(A.orgAgent),
      as("orgAgent"),
    );
    expect(feed.status).toBe(404);
    await feed.text();
    const asked = await call(
      org,
      "GET",
      "/feed/agents/now?ids=" + String(A.orgAgent),
      as("orgAgent"),
    );
    expect(asked.status).toBe(200);
    expect(await asked.json()).toEqual({
      agents: [{ agentId: A.orgAgent, now: null }],
      refused: [],
    });
    // A member who isn't in its chain reads its statuses no more than this: refused, by name.
    expect(
      await ok(
        org,
        "GET",
        "/feed/agents/now?ids=" + String(A.orgAgent),
        as("member"),
      ),
    ).toEqual({ agents: [], refused: [A.orgAgent] });
  });
});

describe("retention", () => {
  beforeEach(async () => {
    await buildWorld();
    // The world's change of owners is told to the directory first, as the org's next alarm would,
    // so each runDue below starts with the prune at the head of the queue.
    await runDurableObjectAlarm(env.TenantDomain.getByName(tenantName("org")));
  });

  const DAY = 24 * 3600_000;
  const orgStream = { kind: "repo" as const, id: REPOS.orgRepo };

  /** Run `fn` against the org Tenant's storage, then its alarm with everything due now. */
  async function inOrg<T>(fn: (sql: SqlStorage) => T): Promise<T> {
    return runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (_i: unknown, state: DurableObjectState) => fn(state.storage.sql),
    );
  }

  async function runDue(): Promise<void> {
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
  }

  it("queues a prune a day after something prunable arrives, and only one", async () => {
    const t = tenantName("org");
    const before = Date.now();
    await deliver(t, orgStream, [
      {
        type: "feed/event",
        seq: 2,
        at: before,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.opened",
        payload: {},
        involved: [],
        subject: null,
        title: null,
      },
      {
        type: "feed/event",
        seq: 3,
        at: before,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.closed",
        payload: {},
        involved: [],
        subject: null,
        title: null,
      },
    ]);
    const queued = await inOrg((sql) =>
      sql
        .exec<{ type: string; scheduled: number }>(
          "SELECT type, scheduled FROM actor_queue WHERE type LIKE 'retention/%'",
        )
        .toArray(),
    );
    expect(queued.map((q) => q.type)).toEqual(["retention/prune"]);
    expect(queued[0]?.scheduled).toBeGreaterThanOrEqual(before + DAY);
  });

  it("prunes what's older than 90 days, moves the window, and keeps open reviews", async () => {
    const t = tenantName("org");
    const old = Date.now() - 100 * DAY;
    const fresh = Date.now();
    await deliver(t, orgStream, [
      {
        type: "feed/event",
        seq: 2,
        at: old,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.opened",
        payload: {},
        involved: [],
        subject: null,
        title: null,
      },
      {
        type: "feed/event",
        seq: 3,
        at: fresh,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.closed",
        payload: {},
        involved: [],
        subject: null,
        title: null,
      },
      {
        type: "review/upsert",
        added: { mentioned: [A.member], commenter: null },
        seq: 4,
        at: old,
        entry: {
          repoId: REPOS.orgRepo,
          number: 1,
          kind: "issue",
          state: "closed",
          title: "old and closed",
          authorId: A.person,
          involved: [A.person],
          assignees: [A.person],
          requested: [],
          labelIds: [],
          parent: null,
          typeId: null,
          createdAt: 0,
          closedAt: null,
          mergedAt: null,
          queue: null,
          updatedAt: old,
          comments: 0,
          pull: null,
        },
      },
      {
        type: "review/upsert",
        added: { mentioned: [], commenter: null },
        seq: 5,
        at: old,
        entry: {
          repoId: REPOS.orgRepo,
          number: 2,
          kind: "issue",
          state: "open",
          title: "old and open",
          authorId: A.person,
          involved: [],
          assignees: [],
          requested: [],
          labelIds: [],
          parent: null,
          typeId: null,
          createdAt: 0,
          closedAt: null,
          mergedAt: null,
          queue: null,
          updatedAt: old,
          comments: 0,
          pull: null,
        },
      },
    ]);
    await runDue();
    const left = await inOrg((sql) => ({
      events: sql
        .exec<{ kind: string }>("SELECT kind FROM feed_events ORDER BY seq")
        .toArray()
        .map((r) => r.kind),
      reviews: sql
        .exec<{ title: string }>("SELECT title FROM reviews")
        .toArray()
        .map((r) => r.title),
      // The search index lets go of what was pruned.
      indexed: sql
        .exec<{ title: string }>("SELECT title FROM reviews_fts")
        .toArray()
        .map((r) => r.title),
      // And so do the people of what was pruned.
      people: sql
        .exec<{ number: number }>("SELECT number FROM review_people")
        .toArray()
        .map((r) => r.number),
      queued: sql
        .exec<{ type: string }>(
          "SELECT type FROM actor_queue WHERE type LIKE 'retention/%'",
        )
        .toArray()
        .map((r) => r.type),
    }));
    expect(left).toEqual({
      events: ["issues.closed"],
      reviews: ["old and open"],
      indexed: ["old and open"],
      people: [],
      // Something's still held: the next prune is a day away.
      queued: ["retention/prune"],
    });
    const gone = await call(t, "GET", "/feed/events?cursor=2", as("person"));
    expect(gone.status).toBe(410);
    expect(
      (await call(t, "GET", "/feed/events?cursor=3", as("person"))).status,
    ).toBe(200);
  });

  it("prunes in bounded steps, each queuing the next, until one comes up short", async () => {
    const t = tenantName("org");
    const old = Date.now() - 100 * DAY;
    // 2,500 old events: three steps of at most 1,000 each, the last short. A trigger records
    // where each step left the window.
    await inOrg((sql) => {
      sql.exec(
        "CREATE TABLE test_steps (low_seq INTEGER); " +
          "CREATE TRIGGER test_step_insert AFTER INSERT ON feed_window " +
          "BEGIN INSERT INTO test_steps VALUES (NEW.low_seq); END; " +
          "CREATE TRIGGER test_step_update AFTER UPDATE ON feed_window " +
          "BEGIN INSERT INTO test_steps VALUES (NEW.low_seq); END;",
      );
      for (let i = 0; i < 2500; i++)
        sql.exec(
          "INSERT INTO feed_events (at, repo_id, actor_id, kind, payload, involved) " +
            "VALUES (?, ?, ?, 'issues.opened', '{}', '[]')",
          old,
          REPOS.orgRepo,
          A.person,
        );
    });
    await deliver(t, orgStream, [
      {
        type: "feed/event",
        seq: 2,
        at: Date.now(),
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.closed",
        payload: {},
        involved: [],
        subject: null,
        title: null,
      },
    ]);
    // The first step can't take more than 1,000; seeing it full, it queues the next for now.
    await runDue();
    const after = await inOrg((sql) => ({
      events: sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM feed_events")
        .one().n,
      steps: sql
        .exec<{ lowSeq: number }>(
          "SELECT low_seq AS lowSeq FROM test_steps ORDER BY rowid",
        )
        .toArray()
        .map((r) => r.lowSeq),
      queued: sql
        .exec<{ type: string }>(
          "SELECT type FROM actor_queue WHERE type LIKE 'retention/%'",
        )
        .toArray()
        .map((r) => r.type),
    }));
    // The alarm drained the steps it queued, a thousand at a time: all 2,500 old rows went, the
    // fresh one stays, and only the next day's look is left.
    expect(after).toEqual({
      events: 1,
      steps: [1001, 2001, 2501],
      queued: ["retention/prune"],
    });
  });

  it("keeps an event it couldn't apply, acked past", async () => {
    const t = tenantName("org");
    expect(
      await deliver(t, orgStream, [
        { type: "repo/renamed", seq: 2, at: 0, repoId: 999, name: "elsewhere" },
      ]),
    ).toEqual({ acked: 2, refused: [2] });
    const rejected = await inOrg((sql) =>
      sql
        .exec<{ seq: number; event: string }>("SELECT seq, event FROM rejected")
        .toArray(),
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.event).toContain('"elsewhere"');
  });
});

describe("the fed-views pull, and the reader's signature", () => {
  beforeEach(buildWorld);

  const t = (): string => tenantName("org");

  /** A pull's signature, epoch and how many rows it carried of its kind. */
  async function pulled(
    caller: Caller,
    query: string,
  ): Promise<{ sig: string; epoch: number; rows: number }> {
    const v: unknown = await ok(t(), "GET", "/feed/pull?" + query, caller);
    if (typeof v !== "object" || v === null) throw new Error("not a pull");
    const sig: unknown = Reflect.get(v, "sig");
    const epoch: unknown = Reflect.get(v, "epoch");
    const kind = new URLSearchParams(query).get("kind") ?? "events";
    const rows: unknown = Reflect.get(v, kind);
    if (
      typeof sig !== "string" ||
      typeof epoch !== "number" ||
      !Array.isArray(rows)
    )
      throw new Error("not a pull");
    return { sig, epoch, rows: rows.length };
  }

  it("signs readers the rule ranks alike with one signature, and others apart", async () => {
    const member = await pulled(as("member"), "kind=repos");
    expect(member.rows).toBe(1);
    expect(member.sig).not.toBe(Feed.NO_SIG);
    // The org's owner ranks differently: its own signature, still a cacheable one.
    const owner = await pulled(as("person"), "kind=repos");
    expect(owner.sig).not.toBe(member.sig);
    expect(owner.sig).not.toBe(Feed.NO_SIG);
    // stranger joins as a member: the same inputs, so the same signature.
    await ok(t(), "POST", "/reach/invitations/1/accept", as("stranger"));
    expect((await pulled(as("stranger"), "kind=repos")).sig).toBe(member.sig);
    // member joins a team: its inputs change, and only its signature with them.
    const team = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    const inTeam = await pulled(as("member"), "kind=repos");
    expect(inTeam.sig).not.toBe(member.sig);
    expect((await pulled(as("stranger"), "kind=repos")).sig).toBe(member.sig);
  });

  it("never signs a page that's the reader's alone", async () => {
    // A direct grant: an outside collaborator's page is theirs.
    await grantByInvitation(t(), REPOS.orgRepo, "stranger", { role: "write" });
    expect(await pulled(as("stranger"), "kind=repos")).toMatchObject({
      sig: Feed.NO_SIG,
      rows: 1,
    });
    // The org's own agent with no grant: ownership gives it nothing (A-339), so its page is what
    // any non-member's is, and shared.
    expect((await pulled(as("orgAgent"), "kind=repos")).sig).not.toBe(
      Feed.NO_SIG,
    );
    // The reader's own reviews.
    expect(
      (await pulled(as("member"), "kind=reviews&filter=involved")).sig,
    ).toBe(Feed.NO_SIG);
    expect(
      (await pulled(as("member"), "kind=reviews&filter=all")).sig,
    ).not.toBe(Feed.NO_SIG);
  });

  it("answers the Tenant's epoch, which a rule input's change moves", async () => {
    const before = await pulled(as("member"), "kind=events");
    await ok(t(), "PUT", "/reach/base", as("person"), { base: "write" });
    const after = await pulled(as("member"), "kind=events");
    expect(after.epoch).toBeGreaterThan(before.epoch);
    // The base role is an input too: the signature moves with it.
    expect(after.sig).not.toBe(before.sig);
  });

  it("pages events as the feed does, and refuses an unknown kind", async () => {
    await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
      {
        type: "feed/event",
        seq: 2,
        at: 1,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "push",
        payload: {},
        involved: [],
        subject: null,
        title: null,
      },
    ]);
    const page: unknown = await ok(
      t(),
      "GET",
      "/feed/pull?kind=events&limit=10",
      as("member"),
    );
    const feed: unknown = await ok(
      t(),
      "GET",
      "/feed/events?limit=10",
      as("member"),
    );
    expect(Reflect.get(Object(page), "events")).toEqual(
      Reflect.get(Object(feed), "events"),
    );
    expect(
      (await call(t(), "GET", "/feed/pull?kind=teams", as("member"))).status,
    ).toBe(400);
  });
});

describe("team mentions, expanded live", () => {
  beforeEach(buildWorld);

  const t = (): string => tenantName("org");
  const notify: Caller = {
    kind: "service",
    iss: "repo",
    purpose: "teams",
    for: null,
  };

  async function team(slug: string): Promise<string> {
    const made = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug,
      name: slug,
    });
    return String(Reflect.get(Object(made), "teamId"));
  }

  const expand = (slugs: readonly string[], actorId: number, after?: number) =>
    ok(t(), "POST", "/reach/teams/expand", notify, {
      slugs,
      actorId,
      ...(after === undefined ? {} : { after }),
    });

  it("answers a team's members as they stand, a member who just joined included", async () => {
    const core = await team("core");
    await team("empty");
    expect(await expand(["core", "empty", "nobody"], A.person)).toEqual({
      members: [],
      next: null,
    });
    // Joined, then mentioned at once: the next expansion has them, with nothing to wait for.
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + core + "/members/" + String(A.member),
      as("person"),
    );
    expect(await expand(["core"], A.member)).toEqual({
      members: [A.member],
      next: null,
    });
    // Someone outside the org mentions no team (main's readersOf).
    expect(await expand(["core"], A.stranger)).toEqual({
      members: [],
      next: null,
    });
  });

  it("answers whom the teams hold between them, 100 a page and each once, and refuses more than 10 teams", async () => {
    const big = await team("big");
    const also = await team("also");
    // Written directly: the routes would take hundreds of calls to make them.
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) => {
        seeded(state, () => {
          const join = (id: string, account: number) =>
            state.storage.sql.exec(
              "INSERT INTO team_members (team_id, account_id) VALUES (?, ?)",
              Number(id),
              account,
            );
          for (let i = 1; i <= 200; i++) {
            state.storage.sql.exec(
              "INSERT INTO members (account_id, role) VALUES (?, 'member')",
              9000 + i,
            );
            if (i <= 150) join(big, 9000 + i);
            if (i > 90) join(also, 9000 + i);
          }
        });
      },
    );
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => 9000 + from + i);
    expect(await expand(["big", "also"], A.person)).toEqual({
      members: ids(1, 100),
      next: 9100,
    });
    expect(await expand(["big", "also"], A.person, 9100)).toEqual({
      members: ids(101, 200),
      next: null,
    });
    const tooMany = await call(t(), "POST", "/reach/teams/expand", notify, {
      slugs: Array.from({ length: 11 }, (_, i) => "t" + String(i)),
      actorId: A.person,
    });
    expect(tooMany.status).toBe(422);
    // A principal can't ask: it's notify's.
    expect(
      (
        await call(t(), "POST", "/reach/teams/expand", as("person"), {
          slugs: ["big"],
          actorId: A.person,
        })
      ).status,
    ).toBe(401);
  });
});

describe("repository facts, and the updated and pushed orders", () => {
  beforeEach(buildWorld);

  const t = (): string => tenantName("org");
  const OTHER = 777;
  const facts = (
    seq: number,
    repoId: number,
    pushedAt: number | null,
    updatedAt: number,
  ): Ingest.RepoFactsEvent => ({
    type: "repo/facts",
    seq,
    at: updatedAt,
    repoId,
    description: "about " + String(repoId),
    defaultBranch: "main",
    parentId: null,
    updatedAt,
    pushedAt,
    lastPush: null,
    refs: 0,
    openPulls: 0,
  });

  /** The names of person's page of the org's repositories, and its next cursor. */
  async function page(
    query: string,
  ): Promise<{ ids: number[]; next: string | null; first: unknown }> {
    const v: unknown = await ok(
      t(),
      "GET",
      "/directory/repos?" + query,
      as("person"),
    );
    const repos: unknown = Reflect.get(Object(v), "repos");
    const next: unknown = Reflect.get(Object(v), "next");
    if (!Array.isArray(repos) || !(next === null || typeof next === "string"))
      throw new Error("not a list");
    return {
      ids: repos.map((r): number => Number(Reflect.get(Object(r), "repoId"))),
      next,
      first: repos[0],
    };
  }

  it("counts an org's repositories as they come and go: all for who sees them all, public for anyone else", async () => {
    const counted = async (who: keyof typeof A): Promise<unknown> =>
      Reflect.get(
        Object(
          await ok(
            t(),
            "GET",
            "/directory/repos?limit=1&ownerId=" + String(A.org),
            as(who),
          ),
        ),
        "count",
      );
    const all0 = await counted("person");
    const public0 = await counted("stranger");
    if (
      !(typeof all0 === "object" && all0 !== null) ||
      !(typeof public0 === "object" && public0 !== null)
    )
      throw new Error("no count");
    const n = (v: object): number => Number(Reflect.get(v, "n"));
    expect(all0).toMatchObject({ of: "all" });
    expect(public0).toMatchObject({ of: "public" });
    const stream = { kind: "repo" as const, id: OTHER };
    await deliver(t(), stream, [
      {
        type: "repo/created",
        seq: 1,
        at: 5,
        repoId: OTHER,
        name: "atlas",
        ownerId: A.org,
        visibility: "public",
      },
    ]);
    expect(await counted("person")).toEqual({ n: n(all0) + 1, of: "all" });
    // A member under the org's base role sees them all.
    expect(await counted("member")).toEqual({ n: n(all0) + 1, of: "all" });
    expect(await counted("stranger")).toEqual({
      n: n(public0) + 1,
      of: "public",
    });
    await deliver(t(), stream, [
      {
        type: "repo/visibility",
        seq: 2,
        at: 6,
        repoId: OTHER,
        visibility: "private",
      },
    ]);
    expect(await counted("stranger")).toEqual({ n: n(public0), of: "public" });
    expect(await counted("person")).toEqual({ n: n(all0) + 1, of: "all" });
    // Without a base role a member counts only what anyone may.
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    expect(await counted("member")).toEqual({ n: n(public0), of: "public" });
    await deliver(t(), stream, [
      { type: "repo/deleted", seq: 3, at: 7, repoId: OTHER },
    ]);
    expect(await counted("person")).toEqual({ n: n(all0), of: "all" });
  });

  it("shows Repo's facts, and pages by pushed and updated, newest first", async () => {
    await deliver(t(), { kind: "repo", id: OTHER }, [
      {
        type: "repo/created",
        seq: 1,
        at: 5,
        repoId: OTHER,
        name: "atlas",
        ownerId: A.org,
        visibility: "private",
      },
      facts(2, OTHER, 100, 300),
    ]);
    await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
      {
        ...facts(2, REPOS.orgRepo, 200, 50),
        lastPush: { accountId: A.person, ref: "refs/heads/topic" },
        refs: 3,
        openPulls: 2,
      },
    ]);
    const pushed = await page("sort=pushed&limit=1");
    expect(pushed.ids).toEqual([REPOS.orgRepo]);
    expect(pushed.first).toMatchObject({
      description: "about " + String(REPOS.orgRepo),
      defaultBranch: "main",
      parentId: null,
      updatedAt: 50,
      pushedAt: 200,
      lastPush: { accountId: A.person, ref: "refs/heads/topic" },
      refs: 3,
      openPulls: 2,
    });
    expect(pushed.next).not.toBeNull();
    const rest = await page(
      "sort=pushed&limit=1&cursor=" + String(pushed.next),
    );
    expect(rest.ids).toEqual([OTHER]);
    // Never pushed by anyone: no last push, and nothing counted.
    expect(rest.first).toMatchObject({ lastPush: null, refs: 0, openPulls: 0 });
    expect((await page("sort=updated")).ids).toEqual([OTHER, REPOS.orgRepo]);
    expect((await page("sort=updated&direction=asc")).ids).toEqual([
      REPOS.orgRepo,
      OTHER,
    ]);
  });

  it("keeps whether the default branch passes as its Repo says it, for a reader who may read checks", async () => {
    const checks: DefaultChecks.Val = {
      state: "failing",
      since: 7,
      commit: "a".repeat(40),
      check: { name: "ci/test", url: null, run: 3 },
      newer: "checking",
      on: { number: 4, title: "Main is red", isPull: false },
    };
    const named = async (
      who: keyof typeof A,
    ): Promise<readonly Directory.NamedEntry[]> =>
      (
        (await ok(t(), "POST", "/directory/repos/by-name", as(who), {
          names: ["vault"],
        })) as Directory.ByNameAnswer
      ).repos;
    expect((await named("person"))[0]?.checks).toBeNull();
    expect(
      await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
        { type: "repo/checks", seq: 2, at: 8, repoId: REPOS.orgRepo, checks },
        facts(3, REPOS.orgRepo, 9, 9),
      ]),
    ).toEqual({ acked: 3, refused: [] });
    expect((await named("person"))[0]?.checks).toEqual(checks);
    expect(await named("stranger")).toEqual([]);
  });

  it("answers null for a push that hasn't happened, and keeps no facts for a repository it doesn't list", async () => {
    expect((await page("sort=pushed")).first).toMatchObject({
      repoId: REPOS.orgRepo,
      pushedAt: null,
      description: null,
      // A new row is as updated as it is created.
      updatedAt: 0,
    });
    expect(
      await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
        { type: "repo/deleted", seq: 2, at: 1, repoId: REPOS.orgRepo },
        facts(3, REPOS.orgRepo, 9, 9),
      ]),
    ).toEqual({ acked: 3, refused: [] });
    expect((await page("sort=pushed")).ids).toEqual([]);
  });
});

describe("search facts", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("person");
  // The write waits COALESCE_MS for more changes; here it's due at once.
  const settle = async (): Promise<void> => {
    const stub = env.TenantDomain.getByName(t());
    for (let i = 0; i < 6; i++) {
      await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "UPDATE actor_queue SET scheduled = 0 WHERE type = 'facts/write' RETURNING messageId",
          )
          .toArray(),
      );
      if (!(await runDurableObjectAlarm(stub))) return;
    }
  };
  const row = () =>
    env.facts
      .prepare(
        "SELECT id, tenant, name, full_name AS fullName, public, description, state_v AS stateV FROM repo_facts WHERE id = ?",
      )
      .bind(REPOS.personRepo)
      .first();
  const stream = { kind: "repo" as const, id: REPOS.personRepo };
  const facts = (seq: number, description: string) => ({
    type: "repo/facts" as const,
    seq,
    at: 0,
    repoId: REPOS.personRepo,
    description,
    defaultBranch: "main",
    parentId: null,
    updatedAt: 1,
    pushedAt: null,
    lastPush: null,
    refs: 1,
    openPulls: 0,
  });

  it("writes a Tenant's public repositories to its fact store, and follows them", async () => {
    // The backfill's first write records the store and sends the repository ingest saw.
    await settle();
    expect(await row()).toMatchObject({
      id: REPOS.personRepo,
      tenant: A.person,
      fullName: "mona/kiosk",
      public: 1,
    });
    await deliver(t(), stream, [facts(2, "A kiosk")]);
    await settle();
    expect(await row()).toMatchObject({ description: "A kiosk", stateV: 2 });
    // Ranked on D1's own FTS5: the row's token counts are its index's, and fts_stats sums them.
    expect(
      await env.facts
        .prepare(
          "SELECT f.name_tokens AS n, f.description_tokens AS d FROM repos_fts " +
            "JOIN repo_facts f ON f.id = repos_fts.rowid WHERE repos_fts MATCH 'kiosk' AND f.id = ?",
        )
        .bind(REPOS.personRepo)
        .first(),
    ).toEqual({ n: 1, d: 2 });
    const sums = () =>
      env.facts
        .prepare(
          "SELECT (SELECT docs FROM fts_stats) - count(*) AS docs, " +
            "(SELECT name_tokens FROM fts_stats) - coalesce(sum(name_tokens), 0) AS names, " +
            "(SELECT description_tokens FROM fts_stats) - coalesce(sum(description_tokens), 0) AS descriptions " +
            "FROM repo_facts WHERE public = 1",
        )
        .first();
    expect(await sums()).toEqual({ docs: 0, names: 0, descriptions: 0 });
    // The owner renamed: no repository version moves, and its rows are written afresh.
    await deliver(t(), { kind: "account", id: A.person }, [
      {
        type: "account/renamed",
        seq: 3,
        at: 0,
        accountId: A.person,
        login: "octo",
      },
    ]);
    await settle();
    expect(await row()).toMatchObject({ fullName: "octo/kiosk", stateV: 2 });
    expect(await sums()).toEqual({ docs: 0, names: 0, descriptions: 0 });
    // Made private: the row stays as the mark, with nothing search shows.
    await deliver(t(), stream, [
      {
        type: "repo/visibility",
        seq: 3,
        at: 0,
        repoId: REPOS.personRepo,
        visibility: "private",
      },
    ]);
    await settle();
    expect(await row()).toMatchObject({
      public: 0,
      description: null,
      name: "",
      fullName: "/",
    });
    // Renamed while private: the shared store never learns the name.
    await deliver(t(), stream, [
      {
        type: "repo/renamed",
        seq: 4,
        at: 0,
        repoId: REPOS.personRepo,
        name: "secret-plans",
      },
    ]);
    await settle();
    expect(await row()).toMatchObject({ name: "", fullName: "/", stateV: 4 });
    expect(await sums()).toEqual({ docs: 0, names: 0, descriptions: 0 });
    // Removed from this Tenant: its row goes.
    await deliver(t(), stream, [
      {
        type: "repo/removed",
        seq: 5,
        at: 0,
        repoId: REPOS.personRepo,
        why: "repository-purged",
        cause: null,
      },
    ]);
    await settle();
    expect(await row()).toBeNull();
    // Nothing left to write.
    const left = await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM facts_out")
          .one().n,
    );
    expect(left).toBe(0);
  });

  it("runs a restarted backfill at the next wake, with no change to start it", async () => {
    await settle();
    const entry = () =>
      env.facts
        .prepare("SELECT entry FROM repo_facts WHERE id = ?")
        .bind(REPOS.personRepo)
        .first<{ entry: string | null }>();
    expect((await entry())?.entry).not.toBeNull();
    // A row from before the stores kept entries, and the migration that restarts the backfill
    // (tenant-facts 0002), on a Tenant that then hears of nothing.
    await env.facts
      .prepare("UPDATE repo_facts SET entry = NULL WHERE id = ? RETURNING id")
      .bind(REPOS.personRepo)
      .all();
    const queued = await runInDurableObject(
      env.TenantDomain.getByName(t()),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec("UPDATE facts_state SET backfill_after = 0 RETURNING id")
          .toArray();
        // A fresh instance's wake, and the alarm a fetch or an alarm arms after it.
        instance.context = undefined;
        const context = instance.initContext();
        if (context !== undefined)
          await QueueOps.scheduleNextAlarm(context, Date.now());
        return state.storage.sql
          .exec<{ queued: number }>("SELECT queued FROM facts_state")
          .one().queued;
      },
    );
    expect(queued).toBe(1);
    await settle();
    expect(JSON.parse((await entry())?.entry ?? "null")).toMatchObject({
      ownerId: A.person,
    });
  });
});

describe("a person's agent in their organization, on its own seal", () => {
  const mine = 2 ** 41 + BLOCK_SIZE;
  const member = (id: number) => "/reach/members/" + String(id);
  /** The status a read in the org answers `mine`, acting on `chain`. */
  const status = async (
    path: string,
    chain: readonly number[] = [A.person],
    version = 0,
  ): Promise<number> => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent", version),
        id: mine,
        login: "mine",
        chain,
      },
    });
    const res = await env.TenantDomain.getByName(tenantName("org")).fetch(
      "https://tenant.local" + path,
      { headers: { Authorization: "Bearer " + seal } },
    );
    await res.text();
    return res.status;
  };
  const people = "/reach/members";
  const repo = "/reach/assignable?repoId=" + String(REPOS.orgRepo);

  it("reads the people and the repository while it, its chain and its person are members, and neither once they leave", async () => {
    const org = tenantName("org");
    const home = tenantName("person");
    const events = { kind: "account", id: mine } as const;
    await ownedBy(mine, A.person);
    await deliver(home, events, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: mine,
        login: "mine",
        kind: "Bot",
        ownerId: A.person,
        name: "mine",
      },
      grantEvent(2, mine, 0, null),
    ]);
    await ok(org, "PUT", "/reach/base", as("person"), { base: "read" });
    // Its person is a member, so it reads who's here (#64); it isn't one, so not the repository.
    expect([await status(people), await status(repo)]).toEqual([200, 404]);
    await ok(org, "PUT", member(mine), as("person"), { role: "member" });
    expect([await status(people), await status(repo)]).toEqual([200, 200]);
    // A person in its chain who isn't a member.
    const through = [A.stranger, A.person];
    expect([
      await status(people, through),
      await status(repo, through),
    ]).toEqual([404, 404]);
    // Its grant narrowed to one repository: that one, and not who's in the organization.
    await deliver(home, events, [
      grantEvent(3, mine, 1, {
        scopes: { metadata: "read" },
        repos: [REPOS.orgRepo],
        refs: null,
        paths: null,
        expiresAt: null,
        makesRepos: false,
      }),
    ]);
    expect([
      await status(people, [A.person], 1),
      await status(repo, [A.person], 1),
    ]).toEqual([404, 200]);
    await deliver(home, events, [grantEvent(4, mine, 2, null)]);
    expect(await status(people, [A.person], 2)).toBe(200);
    // Its person leaves.
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await ok(org, "PUT", member(A.member), as("person"), { role: "owner" });
    await ok(org, "DELETE", member(A.person), as("member"));
    expect([
      await status(people, [A.person], 2),
      await status(repo, [A.person], 2),
    ]).toEqual([404, 404]);
  });

  it("the organization's own agent leaves its members when it retires, and not when it's revoked", async () => {
    const org = tenantName("org");
    const isMember = async () =>
      field(
        await ok(org, "POST", "/reach/members/which", repoSvc("members"), {
          ids: [A.orgAgent],
        }),
        "members",
      );
    await ok(org, "PUT", member(A.orgAgent), as("member"), { role: "member" });
    const stream = { kind: "account", id: A.orgAgent } as const;
    await deliver(org, stream, [
      { type: "account/revoked", seq: 3, at: 0, accountId: A.orgAgent },
    ]);
    expect(await isMember()).toEqual([A.orgAgent]);
    await deliver(org, stream, [
      { type: "account/retired", seq: 4, at: 0, accountId: A.orgAgent },
    ]);
    expect(await isMember()).toEqual([]);
  });
});

describe("a person's agent that retires", () => {
  const mine = 2 ** 41 + BLOCK_SIZE;
  const member = (id: number) => "/reach/members/" + String(id);
  beforeEach(buildWorld);
  /** What each Tenant has queued for the other, delivered. */
  const drain = async (...names: readonly string[]): Promise<void> => {
    for (const name of names)
      for (let i = 0; i < 6; i++)
        if (!(await runDurableObjectAlarm(env.TenantDomain.getByName(name))))
          break;
  };

  it("a person's agent leaves the organization's members when it retires, told only by its own home", async () => {
    const org = tenantName("org");
    const home = tenantName("person");
    const isMember = async () =>
      field(
        await ok(org, "POST", "/reach/members/which", repoSvc("members"), {
          ids: [mine],
        }),
        "members",
      );
    await ownedBy(mine, A.person);
    await deliver(home, { kind: "account", id: mine }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: mine,
        login: "mine",
        kind: "Bot",
        ownerId: A.person,
        name: "mine",
      },
      grantEvent(2, mine, 0, null),
    ]);
    await ok(org, "PUT", member(mine), as("person"), { role: "member" });
    await drain(org, home);
    // Another Tenant can't say so.
    await ok(org, "POST", "/views/receive", repoSvc("views"), {
      from: A.stranger,
      first: 1,
      items: [{ kind: "retired", accountId: mine }],
    });
    expect(await isMember()).toEqual([mine]);
    await deliver(home, { kind: "account", id: mine }, [
      { type: "account/retired", seq: 3, at: 0, accountId: mine },
    ]);
    await drain(home, org);
    expect(await isMember()).toEqual([]);
  });
});

describe("roles given on agents: write", () => {
  beforeEach(buildWorld);

  /** The token's limits: a grant's, but for makesRepos, which a token's are not given. */
  const TOKEN_LIMITS: Omit<Reach.AgentGrant, "makesRepos"> = {
    scopes: { contents: "write", metadata: "read" },
    repos: [REPOS.orgRepo],
    refs: null,
    paths: null,
    expiresAt: null,
  };
  const LIMITS: Reach.AgentGrant = { ...TOKEN_LIMITS, makesRepos: false };

  /** The person's token that manages org's agents, changed as the test needs. */
  async function managing(
    who: Account,
    change: Partial<NonNullable<Principal["token"]>> = {},
  ): Promise<string> {
    return await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal(who),
        token: { id: "t-enroll", ...TOKEN_LIMITS, agentsOrg: A.org, ...change },
        credential: { kind: "token", id: "t-enroll", expiresAt: null },
      },
    });
  }

  /** PUT /reach/access for `account` on `seal`: its status. */
  async function give(
    seal: string,
    account: number,
    role: Reach.Role,
    tenant: Account = "org",
    repoId: number = REPOS.orgRepo,
  ): Promise<number> {
    const r = await env.TenantDomain.getByName(tenantName(tenant)).fetch(
      "https://tenant.local/reach/access/" +
        String(repoId) +
        "/" +
        String(account),
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role, refs: null, paths: null }),
      },
    );
    await r.text();
    return r.status;
  }

  /** auth tells org's Tenant the agent's grant. */
  let version = 0;
  async function granted(limits: Reach.AgentGrant | null): Promise<void> {
    version += 1;
    await deliver(tenantName("org"), { kind: "account", id: A.orgAgent }, [
      grantEvent(2 + version, A.orgAgent, version, limits),
    ]);
  }
  beforeEach(() => {
    version = 0;
  });

  it("go up to maintain, to an agent whose grant is inside the token", async () => {
    await granted(LIMITS);
    const seal = await managing("person");
    for (const role of ["read", "write", "maintain"] as const)
      expect(await give(seal, A.orgAgent, role), role).toBeLessThan(300);
    expect(await give(seal, A.orgAgent, "admin")).toBe(403);
  });

  it("reach an agent that may make agents: the token has that for its organization", async () => {
    await granted({ ...LIMITS, scopes: { ...LIMITS.scopes, agents: "write" } });
    const seal = await managing("person");
    expect(await give(seal, A.orgAgent, "write")).toBeLessThan(300);
  });

  it("reach an agent that goes on after the token ends", async () => {
    const seal = await managing("person", { expiresAt: Date.now() + 60_000 });
    await granted({ ...LIMITS, expiresAt: null });
    expect(await give(seal, A.orgAgent, "write")).toBeLessThan(300);
  });

  it("never reach an agent with no grant, a wider one, or a revoked agent's empty one", async () => {
    const seal = await managing("person");
    // As the world has it: no grant.
    expect(await give(seal, A.orgAgent, "read")).toBe(403);
    await granted({ ...LIMITS, scopes: { ...LIMITS.scopes, issues: "read" } });
    expect(await give(seal, A.orgAgent, "read")).toBe(403);
    await granted({ ...LIMITS, repos: "all" });
    expect(await give(seal, A.orgAgent, "read")).toBe(403);
    await granted({ ...LIMITS, scopes: {}, repos: [] });
    expect(await give(seal, A.orgAgent, "read")).toBe(403);
    await granted(LIMITS);
    expect(await give(seal, A.orgAgent, "read")).toBeLessThan(300);
  });

  it("never bring in a person or another owner's agent, nor change an admin", async () => {
    await granted(LIMITS);
    const seal = await managing("person");
    for (const other of [A.member, A.stranger, A.person, A.agent])
      expect(await give(seal, other, "read")).toBe(403);
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    expect(await give(seal, A.orgAgent, "read")).toBe(403);
  });

  it("need the repository in the token, its own organization, and its person an owner there now", async () => {
    await granted(LIMITS);
    expect(
      await give(
        await managing("person", { repos: [REPOS.personRepo] }),
        A.orgAgent,
        "read",
      ),
    ).toBeGreaterThanOrEqual(403);
    // A member, and an owner whose token is for another organization's agents.
    expect(await give(await managing("member"), A.orgAgent, "read")).toBe(403);
    expect(
      await give(
        await managing("person", { agentsOrg: A.newOrg }),
        A.orgAgent,
        "read",
      ),
    ).toBe(403);
    // Their own repository, which they run: the token still gives no role there.
    expect(
      await give(
        await managing("person", {
          repos: "all",
          scopes: { administration: "write" },
        }),
        A.agent,
        "read",
        "person",
        REPOS.personRepo,
      ),
    ).toBe(403);
    expect(
      await give(
        await managing("person", {
          repos: "all",
          scopes: { administration: "write" },
          agentsOrg: A.person,
        }),
        A.agent,
        "read",
        "person",
        REPOS.personRepo,
      ),
    ).toBe(403);
    // While they own it, it works; the same token stops once they don't.
    const seal = await managing("person");
    expect(await give(seal, A.orgAgent, "read")).toBeLessThan(300);
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (_: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          state.storage.sql.exec(
            "UPDATE members SET role = 'member' WHERE account_id = ?",
            A.person,
          );
        });
      },
    );
    expect(await give(seal, A.orgAgent, "write")).toBe(403);
  });
});

describe("an agent an agent made", () => {
  beforeEach(buildWorld);

  /** person's private repository; the worker's maker (person's agent) is given a role on it. */
  const DESK = 505;
  const WORKER = 2 ** 40 + 900;
  const home = tenantName("person");
  const org = tenantName("org");

  /** The worker's own request: its seal as auth makes one, with its chain. */
  async function asWorker(
    object: string,
    path: string,
    id = WORKER,
    chain: readonly number[] = [A.agent, A.person],
  ): Promise<{ readonly status: number; readonly body: unknown }> {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent", 0),
        id,
        login: "mona/worker-" + String(id),
        chain: [...chain],
      },
    });
    const res = await env.TenantDomain.getByName(object).fetch(
      "https://tenant.local" + path,
      { headers: { Authorization: "Bearer " + seal } },
    );
    return { status: res.status, body: await res.json() };
  }

  async function made(
    id: number,
    chain: readonly number[],
    grant: Reach.AgentGrant | null = null,
  ): Promise<void> {
    await deliver(home, { kind: "account", id }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: id,
        login: "mona/worker-" + String(id),
        kind: "Bot",
        ownerId: A.person,
        name: "worker",
      },
      grantEvent(2, id, 0, grant),
      { type: "account/chain", seq: 3, at: 0, accountId: id, chain },
    ]);
  }

  async function desk(): Promise<void> {
    await deliver(home, { kind: "repo", id: DESK }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId: DESK,
        name: "desk",
        ownerId: A.person,
        visibility: "private",
      },
    ]);
  }

  const give = (
    object: string,
    repoId: number,
    id: number,
    role: Reach.Role,
  ): Promise<unknown> =>
    ok(
      object,
      "PUT",
      "/reach/access/" + String(repoId) + "/" + String(id),
      as("person"),
      { role, refs: null, paths: null },
    );
  const takeOff = (
    object: string,
    repoId: number,
    id: number,
  ): Promise<unknown> =>
    ok(
      object,
      "DELETE",
      "/reach/access/" + String(repoId) + "/" + String(id),
      as("person"),
    );

  /** What can() is told for one of its requests. */
  const answered = (
    object: string,
    repoId: number,
    id: number,
    chain: readonly number[],
  ): Promise<unknown> =>
    ok(
      object,
      "GET",
      "/reach/role?repoId=" +
        String(repoId) +
        "&accountId=" +
        String(id) +
        "&chain=" +
        chain.join(",") +
        "&homeId=" +
        String(A.person),
      repoSvc("authorize"),
    );
  const role = async (
    object: string,
    repoId: number,
    id = WORKER,
    chain: readonly number[] = [A.agent, A.person],
  ): Promise<unknown> =>
    Reflect.get(Object(await answered(object, repoId, id, chain)), "role");

  /** What a list that has only its id is told. */
  async function listed(
    object: string,
    repoId: number,
    extra: object = {},
  ): Promise<unknown> {
    const answer = await ok(
      object,
      "POST",
      "/reach/roles",
      repoSvc("authorize"),
      { repos: [repoId], accounts: [WORKER], ...extra },
    );
    const rows: unknown = Reflect.get(Object(answer), "roles");
    return Array.isArray(rows) && rows.length > 0
      ? Reflect.get(Object(rows[0]), "role")
      : null;
  }

  const people = (object: string, repoId: number): Promise<unknown> =>
    ok(
      object,
      "GET",
      "/reach/people?affiliation=direct&repoId=" + String(repoId),
      as("person"),
    );

  /** The org's queued deliveries, run now. */
  async function drainOrg(): Promise<void> {
    await runInDurableObject(
      env.TenantDomain.getByName(org),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
  }

  /** The worker's row among a repository's people. */
  async function rowOf(object: string, repoId: number): Promise<unknown> {
    const rows: unknown = Reflect.get(
      Object(await people(object, repoId)),
      "people",
    );
    const all: readonly unknown[] = Array.isArray(rows) ? rows : [];
    return all.find((r) => Reflect.get(Object(r), "accountId") === WORKER);
  }

  it("acts with its maker's role with none of its own, and follows it down and away", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    expect(await role(home, DESK)).toBe(null);
    await give(home, DESK, A.agent, "maintain");
    expect(await role(home, DESK)).toBe("maintain");
    expect(await listed(home, DESK)).toBe("maintain");
    await give(home, DESK, A.agent, "read");
    expect(await role(home, DESK)).toBe("read");
    expect(await listed(home, DESK)).toBe("read");
    await takeOff(home, DESK, A.agent);
    expect(await role(home, DESK)).toBe(null);
    expect(await listed(home, DESK)).toBe(null);
  });

  it("gives an agent a person made nothing through that person", async () => {
    await desk();
    await made(WORKER, [A.person]);
    expect(await role(home, DESK, WORKER, [A.person])).toBe(null);
    expect(await listed(home, DESK)).toBe(null);
  });

  it("counts the lower of its own role and its maker's", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await give(home, DESK, A.agent, "write");
    await give(home, DESK, WORKER, "triage");
    expect(await role(home, DESK)).toBe("triage");
    await give(home, DESK, WORKER, "admin");
    expect(await role(home, DESK)).toBe("write");
    expect(await rowOf(home, DESK)).toMatchObject({
      accountId: WORKER,
      role: "write",
      sources: [{ kind: "direct", role: "admin" }],
      limitedBy: { accountId: A.agent, role: "write" },
    });
  });

  it("is listed with its maker, shut out without touching it, and let back in", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await give(home, DESK, A.agent, "write");
    expect(await rowOf(home, DESK)).toMatchObject({
      accountId: WORKER,
      role: "write",
      sources: [{ kind: "maker", maker: A.agent, role: "write" }],
      limitedBy: null,
    });
    await takeOff(home, DESK, WORKER);
    expect(await role(home, DESK)).toBe(null);
    expect(await listed(home, DESK)).toBe(null);
    expect(await role(home, DESK, A.agent, [A.person])).toBe("write");
    const after = await people(home, DESK);
    expect(after).toMatchObject({
      shutOut: [{ accountId: WORKER, maker: A.agent }],
    });
    expect(JSON.stringify(Reflect.get(Object(after), "people"))).not.toContain(
      String(WORKER),
    );
    // What the shut-out one made is out with it.
    await made(WORKER + 1, [WORKER, A.agent, A.person]);
    expect(
      await role(home, DESK, WORKER + 1, [WORKER, A.agent, A.person]),
    ).toBe(null);
    await give(home, DESK, WORKER, "admin");
    expect(await role(home, DESK)).toBe("write");
  });

  it("is kept out by a restored shut-out, with its maker still in", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await give(home, DESK, A.agent, "write");
    expect(await role(home, DESK)).toBe("write");
    const r = await call(
      home,
      "PUT",
      "/reach/restore/" + String(DESK) + "/" + String(WORKER),
      { kind: "service", iss: "api", purpose: "admin", for: "person" },
      { role: null },
    );
    expect(r.status).toBe(204);
    expect(await role(home, DESK)).toBe(null);
    expect(await role(home, DESK, A.agent, [A.person])).toBe("write");
  });

  it("tells only an administrator who is shut out", async () => {
    await made(WORKER, [A.agent, A.person]);
    await give(org, REPOS.orgRepo, A.agent, "write");
    await role(org, REPOS.orgRepo);
    await takeOff(org, REPOS.orgRepo, WORKER);
    expect(await people(org, REPOS.orgRepo)).toMatchObject({
      shutOut: [{ accountId: WORKER, maker: A.agent }],
    });
    expect(
      await ok(
        org,
        "GET",
        "/reach/people?affiliation=direct&repoId=" + String(REPOS.orgRepo),
        as("member"),
      ),
    ).toMatchObject({ shutOut: [] });
  });

  it("is known away from its home once it has been there, within its grant", async () => {
    await made(WORKER, [A.agent, A.person], {
      ...AGENT_GRANT,
      repos: [REPOS.orgRepo],
    });
    await give(org, REPOS.orgRepo, A.agent, "write");
    // Before it comes, only a caller that knows its chain is told (its own inbox).
    expect(await listed(org, REPOS.orgRepo)).toBe(null);
    expect(
      await listed(org, REPOS.orgRepo, {
        chains: [{ accountId: WORKER, chain: [A.agent, A.person] }],
      }),
    ).toBe("write");
    expect(await role(org, REPOS.orgRepo)).toBe("write");
    expect(await listed(org, REPOS.orgRepo)).toBe("write");
    expect(await rowOf(org, REPOS.orgRepo)).toMatchObject({
      accountId: WORKER,
      sources: [{ kind: "maker", maker: A.agent, role: "write" }],
    });
  });

  it("leaves a public repository's visitors out of its collaborators", async () => {
    await made(WORKER, [A.agent, A.person]);
    expect(await role(home, REPOS.personRepo)).toBe(null);
    expect(JSON.stringify(await people(home, REPOS.personRepo))).not.toContain(
      String(WORKER),
    );
  });

  it("lists what it really reaches: its maker's repositories, within its grant, less where it's shut out", async () => {
    await desk();
    await give(home, DESK, A.agent, "write");
    await give(home, REPOS.personRepo, A.agent, "write");
    await give(org, REPOS.orgRepo, A.agent, "read");
    await drainOrg();
    await made(WORKER, [A.agent, A.person]);
    const repos = async (): Promise<unknown> => {
      const { body } = await asWorker(
        home,
        "/views/repos?accountId=" + String(WORKER),
      );
      const rows: unknown = Reflect.get(Object(body), "repos");
      const all: readonly unknown[] = Array.isArray(rows) ? rows : [];
      return all.map((r): readonly unknown[] => [
        Reflect.get(Object(r), "repoId"),
        Reflect.get(Object(r), "role"),
      ]);
    };
    const all = [
      [REPOS.personRepo, "write"],
      [REPOS.orgRepo, "read"],
      [DESK, "write"],
    ].sort((a, b) => Number(a[0]) - Number(b[0]));
    expect(await repos()).toEqual(all);
    expect((await asWorker(home, "/views/sources")).body).toMatchObject({
      sources: [{ sourceId: A.org }],
      total: 1,
    });
    await takeOff(home, DESK, WORKER);
    expect(await repos()).toEqual(all.filter(([id]) => id !== DESK));
    await deliver(home, { kind: "account", id: WORKER }, [
      grantEvent(4, WORKER, 1, { ...AGENT_GRANT, repos: [REPOS.orgRepo] }),
    ]);
    expect(
      await ok(
        home,
        "GET",
        "/views/repos?accountId=" + String(WORKER),
        as("person"),
      ),
    ).toMatchObject({ repos: [{ repoId: REPOS.orgRepo, role: "read" }] });
  });

  it("keeps what it made shut out once it retires, and leaves it no role of its own", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    const CHILD = WORKER + 1;
    await made(CHILD, [WORKER, A.agent, A.person]);
    await give(home, DESK, A.agent, "write");
    await give(home, REPOS.personRepo, A.agent, "write");
    await give(home, REPOS.personRepo, WORKER, "read");
    await takeOff(home, DESK, WORKER);
    const up = [A.agent, A.person];
    expect(
      await role(home, REPOS.personRepo, CHILD, [WORKER, A.agent, A.person]),
    ).toBe("read");
    const moved = (seq: number, chain: readonly number[]): Promise<unknown> =>
      deliver(home, { kind: "account", id: CHILD }, [
        { type: "account/chain", seq, at: 0, accountId: CHILD, chain },
      ]);
    await moved(4, up);
    expect(await role(home, DESK, CHILD, up)).toBe(null);
    // The departed one's role limits it no more: it has its maker's, for as long as its maker does.
    expect(await role(home, REPOS.personRepo, CHILD, up)).toBe("write");
    await takeOff(home, REPOS.personRepo, A.agent);
    expect(await role(home, REPOS.personRepo, CHILD, up)).toBe(null);
    // Up to a person: what it had through its makers is gone, and nothing was left in its place.
    await moved(5, [A.person]);
    expect(await role(home, REPOS.personRepo, CHILD, [A.person])).toBe(null);
  });

  it("counts in a required review as the nearest agent above it that was given a role, and as itself once it's given one", async () => {
    await desk();
    const CHILD = WORKER + 1;
    const chain = [WORKER, A.agent, A.person];
    await made(WORKER, [A.agent, A.person]);
    await made(CHILD, chain);
    const counted = async (
      id: number,
      above: readonly number[],
      repoId = DESK,
    ): Promise<number | null> =>
      Reach.countsAsOf(
        Reflect.get(
          Object(await answered(home, repoId, id, above)),
          "countsAs",
        ),
      )?.accountId ?? null;
    // Nobody in it holds a role: the topmost agent, never the person.
    expect(await counted(CHILD, chain)).toBe(A.agent);
    await give(home, DESK, A.agent, "write");
    expect(await counted(CHILD, chain)).toBe(A.agent);
    expect(await counted(WORKER, [A.agent, A.person])).toBe(A.agent);
    expect(await counted(A.agent, [A.person])).toBe(null);
    await give(home, DESK, WORKER, "write");
    expect(await counted(CHILD, chain)).toBe(WORKER);
    expect(await counted(WORKER, [A.agent, A.person])).toBe(null);
    await give(home, DESK, CHILD, "read");
    expect(await counted(CHILD, chain)).toBe(null);
    // What a public repository lets anyone read is no role given.
    expect(await counted(WORKER, [A.agent, A.person], REPOS.personRepo)).toBe(
      A.agent,
    );
  });

  /** Whom `id` counts as in a required review there; null, itself. */
  const countedOn = async (
    object: string,
    repoId: number,
    id: number,
    chain: readonly number[],
    homeId: number,
  ): Promise<number | null> =>
    Reach.countsAsOf(
      Reflect.get(
        Object(
          await ok(
            object,
            "GET",
            "/reach/role?repoId=" +
              String(repoId) +
              "&accountId=" +
              String(id) +
              "&chain=" +
              chain.join(",") +
              "&homeId=" +
              String(homeId),
            repoSvc("authorize"),
          ),
        ),
        "countsAs",
      ),
    )?.accountId ?? null;

  const unlimited = (scopes: Reach.AgentGrant["scopes"]): Reach.AgentGrant => ({
    scopes,
    repos: "all",
    refs: null,
    paths: null,
    expiresAt: null,
    makesRepos: false,
  });

  it("counts an organization's agent as its maker too, until a person gives it a role", async () => {
    const id = WORKER + 40;
    const chain = [A.orgAgent, A.person];
    await deliver(org, { kind: "account", id }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: id,
        login: "org/worker",
        kind: "Bot",
        ownerId: A.org,
        name: "worker",
      },
      grantEvent(2, id, 0, unlimited({ contents: "write" })),
      { type: "account/chain", seq: 3, at: 0, accountId: id, chain },
    ]);
    const counted = (): Promise<number | null> =>
      countedOn(org, REPOS.orgRepo, id, chain, A.org);
    expect(await counted()).toBe(A.orgAgent);
    // Its maker, which a person made, counts as itself.
    expect(
      await countedOn(org, REPOS.orgRepo, A.orgAgent, [A.person], A.org),
    ).toBe(null);
    await give(org, REPOS.orgRepo, id, "write");
    expect(await counted()).toBe(null);
  });

  it("counts as its maker still when an agent of its own tree gave it the role, and as itself when another's did", async () => {
    await desk();
    const SIBLING = WORKER + 41;
    const OTHER_LEAD = WORKER + 42;
    const chain = [A.agent, A.person];
    await made(WORKER, chain);
    await made(SIBLING, chain);
    await made(OTHER_LEAD, [A.person]);
    await give(home, DESK, A.agent, "admin");
    await give(home, DESK, OTHER_LEAD, "admin");
    const admin = unlimited({ administration: "write", metadata: "read" });
    for (const [id, seq] of [
      [A.agent, 3],
      [SIBLING, 4],
      [WORKER, 4],
      [OTHER_LEAD, 4],
    ] as const)
      await deliver(home, { kind: "account", id }, [
        grantEvent(seq, id, 9, admin),
      ]);
    const givenBy = async (
      id: number,
      above: readonly number[],
    ): Promise<void> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal("agent", 9),
          id,
          login: "mona/giver-" + String(id),
          chain: [...above],
        },
      });
      const res = await env.TenantDomain.getByName(home).fetch(
        "https://tenant.local/reach/access/" +
          String(DESK) +
          "/" +
          String(WORKER),
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ role: "write", refs: null, paths: null }),
        },
      );
      expect([id, res.status, await res.json()]).toEqual([
        id,
        200,
        expect.anything(),
      ]);
    };
    const counted = (): Promise<number | null> =>
      countedOn(home, DESK, WORKER, chain, A.person);
    for (const [id, above] of [
      // Itself first, while it's an administrator as its maker is.
      [WORKER, chain],
      [A.agent, [A.person]],
      [SIBLING, chain],
    ] as const) {
      await givenBy(id, above);
      expect([id, await counted()]).toEqual([id, A.agent]);
    }
    await givenBy(OTHER_LEAD, [A.person]);
    expect(await counted()).toBe(null);
  });

  it("finds who gave the roles that stand, whatever earlier code left, and changes no role", async () => {
    await desk();
    const chain = [A.agent, A.person];
    const SIBLING = WORKER + 50;
    const UNKNOWN = WORKER + 51;
    const CHAINLESS = WORKER + 52;
    const OTHER_LEAD = WORKER + 53;
    await made(WORKER, chain);
    await made(SIBLING, chain);
    await made(CHAINLESS, chain);
    await made(OTHER_LEAD, [A.person]);
    const agent = (
      id: number,
      above: readonly number[],
      owner: number = A.person,
    ): Audit.By => ({ kind: "agent", id, owner, chain: above });
    const person: Audit.By = {
      kind: "user",
      id: A.person,
      owner: null,
      chain: [],
    };
    // Each row as some writer left it: what its last entry says of the giver, and the root it's given.
    const shapes: readonly {
      readonly what: string;
      readonly by: readonly (Audit.By | null | "unlogged")[];
      readonly root: number | null;
    }[] = [
      { what: "a person gave it", by: [person], root: null },
      {
        what: "nobody named: there when the log began",
        by: [null],
        root: null,
      },
      { what: "no entry at all", by: ["unlogged"], root: null },
      {
        what: "its maker gave it",
        by: [agent(A.agent, [A.person])],
        root: A.agent,
      },
      { what: "a sibling gave it", by: [agent(SIBLING, chain)], root: A.agent },
      {
        what: "another lead did",
        by: [agent(OTHER_LEAD, [A.person])],
        root: OTHER_LEAD,
      },
      {
        what: "a giver with no account here",
        by: [agent(UNKNOWN, chain)],
        root: A.agent,
      },
      {
        what: "acting for an agent, which names no chain",
        by: [{ kind: "account", id: SIBLING, owner: null, chain: [] }],
        root: A.agent,
      },
      {
        what: "no chain in the entry or here",
        by: [{ kind: "account", id: UNKNOWN, owner: null, chain: [] }],
        root: UNKNOWN,
      },
      {
        what: "acting for an agent whose chain here isn't a list",
        by: [{ kind: "account", id: CHAINLESS, owner: null, chain: [] }],
        root: CHAINLESS,
      },
      {
        what: "an agent, then a person",
        by: [agent(A.agent, [A.person]), person],
        root: null,
      },
      {
        what: "a person, then an agent",
        by: [person, agent(A.agent, [A.person])],
        root: A.agent,
      },
    ];
    const first = WORKER + 60;
    for (const i of shapes.keys()) await made(first + i, chain);
    const { before, after, people } = await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const rows = (): unknown[] =>
          sql
            .exec(
              "SELECT repo_id, account_id, role, refs, paths FROM access ORDER BY repo_id, account_id",
            )
            .toArray();
        const trigger = sql
          .exec<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE name = 'audit_access_ai'",
          )
          .one().sql;
        sql.exec(
          "UPDATE accounts SET chain = '{}' WHERE account_id = ?",
          CHAINLESS,
        );
        shapes.forEach(({ by }, i) => {
          by.forEach((giver, turn) => {
            const write = (): void => {
              sql.exec(
                "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, ?) " +
                  "ON CONFLICT (repo_id, account_id) DO UPDATE SET role = excluded.role",
                DESK,
                first + i,
                turn === 0 ? "write" : "admin",
              );
            };
            if (giver === "unlogged") {
              sql.exec("DROP TRIGGER audit_access_ai");
              write();
              sql.exec(trigger);
              return;
            }
            AuditSql.act(
              state.storage,
              {
                actor: { by: giver, through: null, login: null },
                now: Date.now(),
              },
              write,
            );
          });
        });
        // An entry copied from another object names other rows, and is never read for these.
        sql.exec(
          "INSERT INTO audit_log (origin, origin_seq, entry) SELECT 'elsewhere', seq, " +
            "json_set(entry, '$.by', json(?)) FROM audit_log WHERE origin IS NULL AND " +
            "json_extract(entry, '$.who.id') = ?",
          JSON.stringify(agent(A.agent, [A.person])),
          first,
        );
        const standing = rows();
        sql.exec("ALTER TABLE access DROP COLUMN giver_root");
        sql.exec(roleGivers0001);
        return {
          before: standing,
          after: rows(),
          people: sql
            .exec(
              "SELECT 1 FROM access WHERE account_id < ? AND giver_root IS NOT NULL",
              AGENT_IDS,
            )
            .toArray(),
        };
      },
    );
    expect(after).toEqual(before);
    expect(people).toEqual([]);
    const roots = await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ root: number | null }>(
            "SELECT giver_root AS root FROM access WHERE repo_id = ? AND account_id >= ? ORDER BY account_id",
            DESK,
            first,
          )
          .toArray()
          .map((r) => r.root),
    );
    expect(shapes.map((s, i) => [s.what, roots[i]])).toEqual(
      shapes.map((s) => [s.what, s.root]),
    );
    // In a required review: its maker's where its own tree gave the role, else its own as before.
    for (const [i, s] of shapes.entries())
      expect([
        s.what,
        await countedOn(home, DESK, first + i, chain, A.person),
      ]).toEqual([s.what, s.root === A.agent ? A.agent : null]);
  });

  it("leaves the lists when it's retired", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await give(home, DESK, A.agent, "write");
    await deliver(home, { kind: "account", id: WORKER }, [
      { type: "account/retired", seq: 4, at: 0, accountId: WORKER },
    ]);
    expect(await listed(home, DESK)).toBe(null);
    expect(JSON.stringify(await people(home, DESK))).not.toContain(
      String(WORKER),
    );
  });

  it("ranks the deepest chain in every read that takes one (DO SQL binds 100 at most)", async () => {
    await desk();
    await give(home, DESK, A.agent, "write");
    // Six agents between it and person's agent: eight links, with its person.
    const between = [1, 2, 3, 4, 5, 6].map((i) => WORKER + i);
    const chain = [...between, A.agent, A.person];
    await made(WORKER, chain);
    expect(await role(home, DESK, WORKER, chain)).toBe("write");
    expect(await listed(home, DESK)).toBe("write");
    for (const path of [
      "/views/repos?accountId=" + String(WORKER),
      "/directory/repos?sort=name&ownerId=" + String(A.person) + "&limit=10",
      "/feed/pull?kind=repos&limit=10",
      "/feed/pull?kind=events&limit=10",
      "/feed/pull?kind=reviews&limit=10",
    ]) {
      const answer = await asWorker(home, path, WORKER, chain);
      expect([path, answer.status, answer.body]).toEqual([
        path,
        200,
        expect.anything(),
      ]);
    }
    await takeOff(home, DESK, between[3] ?? 0);
    expect(await role(home, DESK, WORKER, chain)).toBe(null);
  });
});

// repo/can.ts holds this Tenant's answer for a minute. Real Repos here, so what's tested is both
// halves: the change here, and the next read there.
describe("a role change holds on the next read of every repository that held the old one", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");

  /** A private repository of the org's, constructed as RepoService does, which lists it here. */
  async function repository(repoId: number): Promise<void> {
    const made = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/",
      {
        method: "POST",
        headers: {
          authorization:
            "Bearer " + String(await sealFor(repoSvc("construct"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          repoId,
          ownerId: A.org,
          tenantId: A.org,
          name: "held-" + String(repoId),
          visibility: "private",
        }),
      },
    );
    expect(made.status, await made.text()).toBe(201);
  }

  /** The status `who` gets reading the repository's issues, an answer a read may hold. */
  async function reads(repoId: number, who: Account): Promise<number> {
    const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/issues",
      {
        headers: { authorization: "Bearer " + String(await sealFor(as(who))) },
      },
    );
    await res.text();
    return res.status;
  }

  async function team(repoId: number): Promise<string> {
    const made = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "held",
      name: "held",
    });
    const path = "/reach/teams/" + String(Reflect.get(Object(made), "teamId"));
    await ok(t(), "PUT", path + "/grants/" + String(repoId), as("person"), {
      role: "read",
    });
    return path;
  }

  it("a status removed at its home, or in one repository that has a copy, is removed in every other, and asked again after one failed", async () => {
    const repos = [7101, 7102, 7103] as const;
    for (const id of repos) await repository(id);
    const say = async (): Promise<number> =>
      Number(
        Reflect.get(
          Object(
            await ok(t(), "POST", "/statuses", as("orgAgent"), {
              text: "The key is hunter2",
              issue: { repoId: repos[0], repo: "x/a", number: 1 },
              copies: [repos[1], repos[2]],
            }),
          ),
          "id",
        ),
      );
    const copies = (repoId: number, sql: string): Promise<unknown[]> =>
      runInDurableObject(
        env.RepoDomain.getByName("r" + String(repoId)),
        (_i: unknown, state: DurableObjectState) =>
          state.storage.sql.exec(sql).toArray(),
      );
    /** The repositories told that this one is removed. */
    const told = async (id: number): Promise<number[]> => {
      const found: number[] = [];
      for (const r of repos)
        if (
          (
            await copies(
              r,
              "SELECT 1 FROM said WHERE removed_at IS NOT NULL AND status_id = " +
                String(id),
            )
          ).length > 0
        )
          found.push(r);
      return found;
    };
    const remove = async (
      id: number,
      q: string,
      who: Caller,
    ): Promise<number> => {
      const r = await call(t(), "DELETE", "/statuses/" + String(id) + q, who);
      await r.text();
      return r.status;
    };
    const text = async (id: number): Promise<unknown> =>
      Reflect.get(
        Object(await ok(t(), "GET", "/statuses/" + String(id), as("orgAgent"))),
        "text",
      );
    const one = await say();
    expect(await remove(one, "", as("orgAgent"))).toBe(204);
    expect(await told(one)).toEqual([...repos]);
    const two = await say();
    const from = (repoId: number) =>
      "?repoId=" + String(repoId) + "&by=" + String(A.person) + "&at=5";
    expect(await remove(two, from(7199), repoSvc("status"))).toBe(404);
    expect(await told(two)).toEqual([]);
    // One can't take it now: the words stay at the home, so it's asked again.
    await copies(repos[2], "ALTER TABLE said RENAME TO away");
    expect(
      await remove(two, from(repos[1]), repoSvc("status")),
    ).toBeGreaterThanOrEqual(500);
    expect(await text(two)).toBe("The key is hunter2");
    await copies(repos[2], "ALTER TABLE away RENAME TO said");
    expect(await remove(two, from(repos[1]), repoSvc("status"))).toBe(204);
    // The one that asks empties its own.
    expect(await told(two)).toEqual([repos[0], repos[2]]);
    expect(await text(two)).toBe("");
  });

  it("a collaborator removed, and a role lowered below what the read needs", async () => {
    await repository(701);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    const access = "/reach/access/701/" + String(A.member);
    await ok(t(), "PUT", access, as("person"), { role: "admin" });
    expect(await reads(701, "member")).toBe(200);
    await ok(t(), "DELETE", access, as("person"));
    expect(await reads(701, "member")).toBe(404);
    // A read needs only the role read, so a lowered one shows in what the repository says it is.
    const permission = async (): Promise<unknown> => {
      const res = await env.RepoDomain.getByName("r701").fetch(
        "https://repo/",
        {
          headers: {
            authorization: "Bearer " + String(await sealFor(as("member"))),
          },
        },
      );
      const view: unknown = await res.json();
      return Reflect.get(Object(view), "permission");
    };
    await ok(t(), "PUT", access, as("person"), { role: "admin" });
    expect(await permission()).toBe("admin");
    await ok(t(), "PUT", access, as("person"), { role: "read" });
    expect(await permission()).toBe("read");
    expect(await reads(701, "member")).toBe(200);
  });

  it("someone taken off a team, a team's grant withdrawn, and a team deleted", async () => {
    await repository(702);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    const path = await team(702);
    const onTeam = path + "/members/" + String(A.member);
    const grant = path + "/grants/702";
    for (const [method, undo, redo] of [
      ["member", onTeam, null],
      ["grant", grant, { role: "read" }],
      ["team", path, null],
    ] as const) {
      await ok(t(), "PUT", onTeam, as("person"));
      expect(await reads(702, "member"), method).toBe(200);
      await ok(t(), "DELETE", undo, as("person"));
      expect(await reads(702, "member"), method).toBe(404);
      if (redo !== null) await ok(t(), "PUT", undo, as("person"), redo);
    }
  });

  it("a member leaving the organization, and its base role lowered", async () => {
    await repository(703);
    expect(await reads(703, "member")).toBe(200);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    expect(await reads(703, "member")).toBe(404);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: "read" });
    expect(await reads(703, "member")).toBe(200);
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("person"));
    expect(await reads(703, "member")).toBe(404);
  });

  it("a public repository made private, for a signed-in reader who asked while it was public", async () => {
    await repository(704);
    const at = (method: string, path: string, who: Account, body?: unknown) =>
      (async (): Promise<number> => {
        const res = await env.RepoDomain.getByName("r704").fetch(
          "https://repo" + path,
          {
            method,
            headers: {
              authorization: "Bearer " + String(await sealFor(as(who))),
              "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
        );
        await res.text();
        return res.status;
      })();
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("person"));
    expect(await at("PATCH", "/", "person", { visibility: "public" })).toBe(
      200,
    );
    // The view asks the Tenant for the exact role, and its answer is held.
    // The Tenant hears it's public, so only what it answers, not its lag, decides.
    const repo = env.RepoDomain.getByName("r704");
    for (let n = 0; n < 5 && (await runDurableObjectAlarm(repo)); n++);
    expect(
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_: TenantDomain, state: DurableObjectState) =>
          DirectorySql.selectRepo(state.storage.sql, 704)?.visibility,
      ),
    ).toBe("public");
    const view = await env.RepoDomain.getByName("r704").fetch("https://repo/", {
      headers: {
        authorization: "Bearer " + String(await sealFor(as("member"))),
      },
    });
    const seen: unknown = await view.json();
    expect(await at("GET", "/issues", "member")).toBe(200);
    expect(await at("PATCH", "/", "person", { visibility: "private" })).toBe(
      200,
    );
    expect(await at("GET", "/issues", "member")).toBe(404);
    expect(await at("GET", "/", "member")).toBe(404);
    // It had read as anyone does, not as someone with a role here.
    expect(seen).toMatchObject({ permission: "read", inside: false });
  });

  it("an agent stopped at its home, in another owner's repository it worked in", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      grantEvent(3, A.agent, 3, null),
    ]);
    for (const id of [706, 707, 708]) {
      await repository(id);
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            ReachSql.putAccess(state.storage.sql, id, A.agent, {
              role: "write",
              refs: null,
              paths: null,
            });
          });
        },
      );
    }
    const repo = (id: number): ReturnType<typeof env.RepoDomain.getByName> =>
      env.RepoDomain.getByName("r" + String(id));
    const opens = async (id: number): Promise<number> => {
      const res = await repo(id).fetch("https://repo/issues", {
        method: "POST",
        headers: {
          authorization: "Bearer " + String(await sealFor(as("agent"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "A thing", body: "" }),
      });
      expect(res.status, await res.text()).toBe(201);
      return res.status;
    };
    // It worked in two, one since deleted, and only read the third.
    expect([await opens(706), await opens(707)]).toEqual([201, 201]);
    expect(await reads(708, "agent")).toBe(200);
    // What it did reaches its home's record of it: from the repository, through the owner's Tenant.
    const worked = (): Promise<unknown> =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_: TenantDomain, state: DurableObjectState) =>
          ViewsSql.selectWorkedIn(state.storage.sql, A.agent, 10).toSorted(
            (x, y) => x - y,
          ),
      );
    await expect
      .poll(
        async () => {
          for (const object of [
            repo(706),
            repo(707),
            env.TenantDomain.getByName(t()),
          ])
            await runDurableObjectAlarm(object);
          return await worked();
        },
        { timeout: 5000 },
      )
      .toEqual([706, 707]);
    const deleted = await repo(707).fetch("https://repo/", {
      method: "DELETE",
      headers: {
        authorization: "Bearer " + String(await sealFor(as("person"))),
      },
    });
    expect(deleted.status, await deleted.text()).toBe(204);
    await runInDurableObject(repo(706), (_, state: DurableObjectState) => {
      const { sql } = state.storage;
      const actor = { accountId: A.agent, ownerId: A.person };
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        706,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        1,
      );
      for (const status of ["in_progress", "completed"] as const)
        CiRunsSql.insertRun(
          sql,
          706,
          {
            workflowId,
            title: null,
            event: "push",
            headOid: "a".repeat(40),
            headBranch: "main",
            actor,
            triggeringActor: actor,
            status,
            pulls: [],
            act: Acts.NOBODY,
            noSecrets: null,
          },
          1,
        );
    });
    const left = async (who: Account): Promise<unknown> => {
      const res = await env.TenantDomain.getByName(home).fetch(
        "https://tenant.local/stops/" + String(A.agent),
        {
          headers: {
            authorization: "Bearer " + String(await sealFor(as(who))),
          },
        },
      );
      return [res.status, await res.json()];
    };
    const missing = [404, expect.objectContaining({ type: "not-found" })];
    expect(await left("person")).toEqual(missing);
    await deliver(home, { kind: "account", id: A.agent }, [
      grantEvent(4, A.agent, 9, null, { at: 5, by: "mona" }),
    ]);
    // Each is asked as the page is opened, with nothing told of the stop; the deleted one holds nothing.
    expect(await left("person")).toEqual([
      200,
      {
        done: true,
        merging: 0,
        pulls: [],
        running: 1,
        runs: [{ repoId: 706, runId: 1, name: "CI" }],
      },
    ]);
    expect(await left("stranger")).toEqual(missing);
    // Started again, there's nothing to say; stopped again, what it has going now.
    await deliver(home, { kind: "account", id: A.agent }, [
      grantEvent(5, A.agent, 10, null),
    ]);
    expect(await left("person")).toEqual(missing);
    await deliver(home, { kind: "account", id: A.agent }, [
      grantEvent(6, A.agent, 11, null, { at: 6, by: "mona" }),
    ]);
    expect(await left("person")).toMatchObject([
      200,
      { done: true, running: 1 },
    ]);
  });

  it("an agent's grant replaced at this Tenant, for a seal that still names the old one", async () => {
    await repository(705);
    await ok(
      t(),
      "PUT",
      "/reach/access/705/" + String(A.orgAgent),
      as("person"),
      {
        role: "read",
      },
    );
    expect(await reads(705, "orgAgent")).toBe(200);
    await deliver(t(), { kind: "account", id: A.orgAgent }, [
      grantEvent(3, A.orgAgent, 1, null),
    ]);
    await runDurableObjectAlarm(env.TenantDomain.getByName(t()));
    // The seal names version 0: grant-stale, for the front to fetch a fresh one.
    expect(await reads(705, "orgAgent")).toBe(401);
  });

  it("notes a repository that asks, a minute apart, without a row (MECHANISMS.md §0)", async () => {
    // Rows of noting the asker alone, counted as Cloudflare bills them: a repository asks about once
    // a minute while it's active (repo/can.ts holds an answer ROLE_HELD_MS).
    const rows = await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (tenant: TenantDomain) => {
        const context = tenant.initContext();
        if (context === undefined) throw new Error("no Tenant");
        const cursors: ReturnType<SqlStorage["exec"]>[] = [];
        const exec = context.sql.exec.bind(context.sql);
        Object.defineProperty(context.sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          },
        });
        const now = Date.now();
        for (let minute = 1; minute <= 10; minute++)
          ReachAskersOps.asked(context, 730, now + minute * 61_000);
        Reflect.deleteProperty(context.sql, "exec");
        let read = 0;
        let written = 0;
        for (const c of cursors) {
          read += c.rowsRead;
          written += c.rowsWritten;
        }
        return { read, written };
      },
    );
    console.log(
      "role askers, rows per active repository-minute: " +
        String(rows.read / 10) +
        " read, " +
        String(rows.written / 10) +
        " written",
    );
    expect(rows).toEqual({ read: 0, written: 0 });
  });

  it("more repositories than one request tells: the one named at once, the rest from the queue", async () => {
    const ids = [711, 712, 713, 714, 715, 716, 717, 718, 719, 720];
    for (const id of ids) await repository(id);
    for (const id of ids) expect(await reads(id, "member")).toBe(200);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    const stub = env.TenantDomain.getByName(t());
    for (let i = 0; i < 10 && (await runDurableObjectAlarm(stub)); i++);
    for (const id of ids)
      expect(await reads(id, "member"), String(id)).toBe(404);
    // All told: nothing is left to tell (the askers are the Tenant's memory, never a row).
    const left = await runInDurableObject(stub, (tenant: TenantDomain) => {
      const context = tenant.context;
      if (context === undefined) return -1;
      return [...context.askers.values()].filter(
        (asker) => asker.epoch < context.entity.epoch,
      ).length;
    });
    expect(left).toBe(0);
  });
});

// Archived repositories leave the review lists that span repositories (directory 0011). Real Repos
// here: an archive's facts reach the Tenant, and the backfill asks each repository archived before.
describe("archived repositories, as the Tenant learns of them", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");

  async function repository(repoId: number): Promise<void> {
    const made = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/",
      {
        method: "POST",
        headers: {
          authorization:
            "Bearer " + String(await sealFor(repoSvc("construct"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          repoId,
          ownerId: A.org,
          tenantId: A.org,
          name: "kept-" + String(repoId),
          visibility: "private",
        }),
      },
    );
    expect(made.status, await made.text()).toBe(201);
  }

  async function archive(repoId: number, archived: boolean): Promise<void> {
    const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/",
      {
        method: "PATCH",
        headers: {
          authorization: "Bearer " + String(await sealFor(as("person"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({ settings: { archived } }),
      },
    );
    expect(res.status, await res.text()).toBe(200);
  }

  /** Every alarm due, on the Tenant and the repositories, until none is left. */
  async function drain(repoIds: readonly number[]): Promise<void> {
    const stubs = [
      env.TenantDomain.getByName(t()),
      ...repoIds.map((id) => env.RepoDomain.getByName("r" + String(id))),
    ];
    for (let i = 0; i < 10; i++) {
      let ran = false;
      for (const stub of stubs) {
        await runInDurableObject(
          stub,
          (_i: unknown, state: DurableObjectState) =>
            state.storage.sql
              .exec("UPDATE actor_queue SET scheduled = 0 RETURNING messageId")
              .toArray(),
        );
        if (await runDurableObjectAlarm(stub)) ran = true;
      }
      if (!ran) return;
    }
  }

  const tenantSql = <T>(fn: (sql: SqlStorage) => T): Promise<T> =>
    runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) => fn(state.storage.sql),
    );
  const archivedIds = (): Promise<number[]> =>
    tenantSql((sql) =>
      sql
        .exec<{ readonly id: number }>(
          "SELECT repo_id AS id FROM repos WHERE archived = 1 ORDER BY repo_id",
        )
        .toArray()
        .map((r) => r.id),
    );

  it("hears an archive and an unarchive through the repository's facts", async () => {
    await repository(721);
    await archive(721, true);
    await drain([721]);
    expect(await archivedIds()).toEqual([721]);
    await archive(721, false);
    await drain([721]);
    expect(await archivedIds()).toEqual([]);
  });

  it("asks every repository once, a page a message, and learns of those archived before facts carried it", async () => {
    // More than one page (4), the archived one on the last.
    const ids = [722, 723, 724, 725, 726, 727];
    for (const id of ids) await repository(id);
    await archive(727, true);
    await drain(ids);
    // As live data stood before directory 0011: the row doesn't know, and the backfill is pending.
    await tenantSql((sql) => {
      sql.exec("UPDATE repos SET archived = 0");
      sql.exec(
        "INSERT OR REPLACE INTO archived_backfill (id, after) VALUES (1, 0)",
      );
    });
    expect(await archivedIds()).toEqual([]);
    // A wake queues it (initContext), as a deploy's first request would; a second wake, no second.
    for (let wake = 0; wake < 2; wake++) {
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        async (instance: TenantDomain, state: DurableObjectState) => {
          await state.storage.deleteAlarm();
          // A wake holds nothing of the queue, nor of the alarm this deleted.
          QueueSql.forget(state.storage.sql);
          Reflect.set(instance, "context", undefined);
          instance.initContext();
        },
      );
    }
    expect(
      await tenantSql((sql) =>
        sql
          .exec(
            "SELECT messageId FROM actor_queue WHERE type = 'directory/archived'",
          )
          .toArray(),
      ),
    ).toHaveLength(1);
    await ok(t(), "GET", "/reviews", as("person"));
    await drain(ids);
    expect(await archivedIds()).toEqual([727]);
    expect(
      await tenantSql((sql) =>
        sql.exec("SELECT * FROM archived_backfill").toArray(),
      ),
    ).toEqual([]);
  });
});

describe("the record of who was given access", () => {
  beforeEach(buildWorld);
  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "stranger",
  };
  const t = (): string => tenantName("org");
  const log = async (object: string): Promise<Audit.Entry[]> =>
    runInDurableObject(
      env.TenantDomain.getByName(object),
      (_: TenantDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 1000).map((r) => r.entry),
    );
  /** What `act` adds to the log, in short: what, whose, to what, before, after. */
  const added = async (act: () => Promise<unknown>): Promise<Audit.Entry[]> => {
    const before = (await log(t())).length;
    await act();
    return (await log(t())).slice(before);
  };
  const short = (entries: readonly Audit.Entry[]): unknown[] =>
    entries.map((e) => [
      e.what,
      e.who?.kind,
      e.who?.id,
      e.on.kind,
      e.on.id,
      e.before,
      e.after,
    ]);
  const whole = (role: string): object => ({ role, refs: null, paths: null });

  it("says a team maintainer's joining, role changes and leaving, a member's as before", async () => {
    const team = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "keepers",
      name: "Keepers",
    });
    const teamId = Number(field(team, "teamId"));
    const at =
      "/reach/teams/" + String(teamId) + "/members/" + String(A.member);
    const entries = await added(async () => {
      await ok(t(), "PUT", at, as("person"), { role: "maintainer" });
      // The same role again changes nothing, and says nothing.
      await ok(t(), "PUT", at, as("person"), { role: "maintainer" });
      await ok(t(), "PUT", at, as("person"), { role: "member" });
      // A plain member's try writes nothing.
      await ok(t(), "PUT", at, as("member"), {}).catch(() => null);
      await ok(t(), "PUT", at, as("person"), { role: "maintainer" });
      await ok(t(), "DELETE", at, as("person"));
      await ok(t(), "PUT", at, as("person"));
    });
    const as_ = (role: string): object => ({ member: true, role });
    expect(short(entries)).toEqual([
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        null,
        as_("maintainer"),
      ],
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        as_("maintainer"),
        as_("member"),
      ],
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        as_("member"),
        as_("maintainer"),
      ],
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        as_("maintainer"),
        null,
      ],
      // A member joins as 0016 said it.
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        null,
        { member: true },
      ],
    ]);
  });

  it("says who, through what, whose, to what, and the whole grant before and after", async () => {
    const path =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.member);
    const given = await added(() =>
      ok(t(), "PUT", path, as("person"), { role: "write", paths: ["docs/"] }),
    );
    expect(given).toEqual([
      {
        v: 1,
        act: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
        at: expect.any(Number) as number,
        by: { kind: "user", id: A.person, owner: null, chain: [] },
        admin: false,
        through: { kind: "signed-in", id: null, session: null },
        from: null,
        what: "role",
        who: { kind: "account", id: A.member },
        on: { kind: "repository", id: REPOS.orgRepo },
        before: null,
        after: { role: "write", refs: null, paths: ["docs/"] },
      },
    ]);
    const changed = await added(() =>
      ok(t(), "PUT", path, as("person"), { role: "admin" }),
    );
    expect(changed.map((e) => [e.before, e.after])).toEqual([
      [
        { role: "write", refs: null, paths: ["docs/"] },
        { role: "admin", refs: null, paths: ["docs/"] },
      ],
    ]);
    // The same again changes nothing, and says nothing.
    expect(
      await added(() => ok(t(), "PUT", path, as("person"), { role: "admin" })),
    ).toEqual([]);
    const taken = await added(() => ok(t(), "DELETE", path, as("person")));
    expect(taken.map((e) => [e.before, e.after])).toEqual([
      [{ role: "admin", refs: null, paths: ["docs/"] }, null],
    ]);
  });

  it("has an organization from its start, and nothing for a refused change", async () => {
    const [first, base] = await log(t());
    expect(first).toMatchObject({
      by: { id: A.person },
      from: { act: null, why: "organization-made" },
      what: "member",
      who: { id: A.person },
      before: null,
      after: { role: "owner" },
    });
    expect(base).toMatchObject({
      act: first?.act,
      what: "base-role",
      who: { kind: "everyone", id: A.org },
      after: { role: "read" },
    });
    expect(
      await added(async () => {
        const res = await call(t(), "PUT", "/reach/base", as("member"), {
          base: "admin",
        });
        expect(res.status).toBe(403);
      }),
    ).toEqual([]);
  });

  it("covers invitations, members and teams, and one act says all it did", async () => {
    const invited = await added(() =>
      grantByInvitation(t(), REPOS.orgRepo, "newOrg", { role: "triage" }),
    );
    const expiresAt: unknown = expect.any(Number);
    expect(short(invited)).toEqual([
      [
        "invitation",
        "account",
        A.newOrg,
        "repository",
        REPOS.orgRepo,
        null,
        { ...whole("triage"), expiresAt },
      ],
      [
        "invitation",
        "account",
        A.newOrg,
        "repository",
        REPOS.orgRepo,
        { ...whole("triage"), expiresAt },
        null,
      ],
      [
        "role",
        "account",
        A.newOrg,
        "repository",
        REPOS.orgRepo,
        null,
        whole("triage"),
      ],
    ]);
    // The inviter asked; the invitee accepted, which gave the role.
    expect(invited.map((e) => e.by?.id)).toEqual([
      A.person,
      A.newOrg,
      A.newOrg,
    ]);
    expect(invited[1]?.act).toBe(invited[2]?.act);

    const team = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "door",
      name: "Door",
    });
    const teamId = Number(Reflect.get(Object(team), "teamId"));
    const at = "/reach/teams/" + String(teamId);
    const gone = await added(async () => {
      await ok(
        t(),
        "PUT",
        at + "/members/" + String(A.member),
        as("person"),
        {},
      );
      await ok(
        t(),
        "PUT",
        at + "/grants/" + String(REPOS.orgRepo),
        as("person"),
        { role: "maintain" },
      );
      await ok(t(), "DELETE", at, as("person"));
    });
    const isMember = { member: true };
    expect(short(gone)).toEqual([
      ["team-member", "account", A.member, "team", teamId, null, isMember],
      [
        "role",
        "team",
        teamId,
        "repository",
        REPOS.orgRepo,
        null,
        { role: "maintain" },
      ],
      ["team-member", "account", A.member, "team", teamId, isMember, null],
      [
        "role",
        "team",
        teamId,
        "repository",
        REPOS.orgRepo,
        { role: "maintain" },
        null,
      ],
    ]);
    expect(gone[2]?.act).toBe(gone[3]?.act);
    const left = await added(() =>
      ok(t(), "DELETE", "/reach/members/" + String(A.member), as("member")),
    );
    expect(left).toMatchObject([
      { what: "member", by: { id: A.member }, after: null },
    ]);
  });

  it("names the agent that made a repository, and its chain up to the person", async () => {
    const repoId = REPOS.orgRepo + 900;
    const above = [A.orgAgent + 60, A.orgAgent + 61, A.person];
    const given = await added(() =>
      deliver(t(), { kind: "repo", id: repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name: "made",
          ownerId: A.org,
          visibility: "private",
        },
        {
          type: "repo/made",
          seq: 2,
          at: 0,
          repoId,
          makers: [A.orgAgent, ...above],
          cause: null,
        },
      ]),
    );
    // Only this account's own agents get the role, never the person or an agent unknown here.
    expect(short(given)).toEqual([
      [
        "role",
        "account",
        A.orgAgent,
        "repository",
        repoId,
        null,
        whole("admin"),
      ],
    ]);
    expect(given[0]).toMatchObject({
      by: { kind: "agent", id: A.orgAgent, owner: A.org, chain: above },
      from: { act: null, why: "repository-made" },
    });
  });

  /** Two of the organization's agents, `lead` and the `maker` it started, each with a grant here. */
  const lead = A.orgAgent + 70;
  const maker = A.orgAgent + 71;
  const ADMIN_GRANT: Reach.AgentGrant = {
    scopes: { administration: "write", contents: "write" },
    repos: [REPOS.orgRepo],
    refs: null,
    paths: null,
    expiresAt: null,
    makesRepos: true,
  };
  const withAgents = (): Promise<void> =>
    runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        for (const [id, grant] of [
          [lead, ADMIN_GRANT],
          [maker, { ...ADMIN_GRANT, repos: [] }],
        ] satisfies [number, Reach.AgentGrant][]) {
          DirectorySql.putAccount(sql, {
            accountId: id,
            login: "octo-org/a" + String(id),
            kind: "Bot",
            name: "a" + String(id),
            ownerId: A.org,
          });
          ReachSql.putGrant(sql, id, {
            version: 1,
            limits: JSON.stringify(grant),
            given: null,
            stopped: null,
            stoppedBy: null,
            resumedAt: null,
            endedAt: null,
          });
        }
      },
    );
  const makeRepo = (repoId: number, person: number) =>
    deliver(t(), { kind: "repo", id: repoId }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId,
        name: "made-" + String(repoId),
        ownerId: A.org,
        visibility: "private",
      },
      {
        type: "repo/made",
        seq: 2,
        at: 0,
        repoId,
        makers: [maker, lead, person],
        cause: null,
      },
    ]);
  const rankOf = (repoId: number, accounts: readonly number[]) =>
    runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) =>
        ReachSql.chainRankOn(state.storage.sql, repoId, accounts, {
          public: false,
          direct: true,
        }),
    );
  const ADMIN = ReachSql.rankOf("admin");

  it("gives the agent that made a repository its role there, and the agents above it none", async () => {
    await withAgents();
    const repoId = REPOS.orgRepo + 901;
    const given = await added(() => makeRepo(repoId, A.person));
    // The maker alone, never its lead.
    expect(short(given)).toEqual([
      ["role", "account", maker, "repository", repoId, null, whole("admin")],
    ]);
    // The lead's grant names another repository, and administration: it has nothing here.
    expect(await rankOf(repoId, [lead, A.person])).toBe(0);
    // The maker keeps what it made, though the agent above it reaches none of it.
    expect(await rankOf(repoId, [maker, lead, A.person])).toBe(ADMIN);
    // Nowhere else: its own grant names no other repository.
    expect(await rankOf(REPOS.orgRepo, [maker, lead, A.person])).toBe(0);
  });

  it("takes what an agent made away once the person at its chain's root leaves", async () => {
    await withAgents();
    const repoId = REPOS.orgRepo + 902;
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: Date.now() },
          () => ReachSql.putMember(state.storage.sql, A.member, "owner"),
        );
      },
    );
    await makeRepo(repoId, A.member);
    expect(await rankOf(repoId, [maker, lead, A.member])).toBe(ADMIN);
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await rankOf(repoId, [maker, lead, A.member])).toBe(0);
  });

  it("removes what a making gave the agents above its maker, and keeps a role given since", async () => {
    await withAgents();
    const repoId = REPOS.orgRepo + 903;
    const other = REPOS.orgRepo + 904;
    // As made() was: the lead given admin and a made row with its maker, in the making's act.
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        for (const id of [repoId, other]) {
          sql.exec(
            "INSERT INTO repos (repo_id, owner_id, name, visibility) VALUES (?, ?, ?, 'private')",
            id,
            A.org,
            "old-" + String(id),
          );
          AuditSql.act(
            state.storage,
            {
              actor: {
                by: { kind: "agent", id: maker, owner: A.org, chain: [lead] },
                through: null,
                login: null,
              },
              now: Date.now(),
              from: { act: null, why: "repository-made" },
            },
            () => {
              for (const who of [maker, lead])
                ReachSql.putAccess(sql, id, who, {
                  role: "admin",
                  refs: null,
                  paths: null,
                });
              ReachSql.insertMadeRepo(sql, [maker, lead], id);
            },
          );
        }
        // On `other`, someone gave the lead its role since, for reasons of their own.
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: Date.now() },
          () =>
            ReachSql.putAccess(sql, other, lead, {
              role: "write",
              refs: null,
              paths: null,
            }),
        );
        sql.exec(MAKER_ONLY);
        const roles = sql
          .exec<{ repoId: number; accountId: number; role: string }>(
            "SELECT repo_id AS repoId, account_id AS accountId, role FROM access WHERE repo_id IN (?, ?) ORDER BY repo_id, account_id",
            repoId,
            other,
          )
          .toArray();
        expect(roles).toEqual([
          { repoId, accountId: maker, role: "admin" },
          { repoId: other, accountId: lead, role: "write" },
          { repoId: other, accountId: maker, role: "admin" },
        ]);
        expect(ReachSql.selectMadeRepos(sql, lead)).toEqual([]);
        expect(ReachSql.selectMadeRepos(sql, maker)).toEqual([repoId, other]);
        const gone = AuditSql.selectAfter(sql, 0, 1000)
          .map((r) => r.entry)
          .filter((e) => e.from?.why === "chain-roles-removed");
        // One role taken back, two made rows, all in one act nobody did by hand.
        expect(gone.map((e) => [e.what, e.who?.id, e.on.id, e.by])).toEqual([
          ["role", lead, repoId, null],
          ["grant", lead, repoId, null],
          ["grant", lead, other, null],
        ]);
        expect(new Set(gone.map((e) => e.act)).size).toBe(1);
      },
    );
  });

  it("removes what a making gave the agents above its maker where no audit entry says so (0020)", async () => {
    await withAgents();
    const repoId = REPOS.orgRepo + 905;
    const other = REPOS.orgRepo + 906;
    // An agent outside the maker's chain, given a role here before the audit: it stays.
    const outsider = A.orgAgent + 72;
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        // The maker's chain, as Ingest's account/chain writes it: its lead, then its person.
        sql.exec(
          "UPDATE accounts SET chain = ? WHERE account_id = ?",
          JSON.stringify([lead, A.person]),
          maker,
        );
        // Written before the audit existed: the log has none of it.
        const trigger = sql
          .exec<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE name = 'audit_access_ai'",
          )
          .one().sql;
        sql.exec("DROP TRIGGER audit_access_ai");
        for (const id of [repoId, other]) {
          sql.exec(
            "INSERT INTO repos (repo_id, owner_id, name, visibility) VALUES (?, ?, ?, 'private')",
            id,
            A.org,
            "older-" + String(id),
          );
          for (const who of [maker, lead, outsider])
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'admin')",
              id,
              who,
            );
          ReachSql.insertMadeRepo(sql, [maker, lead], id);
        }
        sql.exec(trigger);
        // On `other`, someone gave the lead its role since, for reasons of their own.
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: Date.now() },
          () =>
            ReachSql.putAccess(sql, other, lead, {
              role: "write",
              refs: null,
              paths: null,
            }),
        );
        // 0019 finds none of it.
        sql.exec(MAKER_ONLY);
        expect(ReachSql.selectMadeRepos(sql, lead)).toEqual([repoId, other]);
        const epoch = sql
          .exec<{ epoch: number }>("SELECT epoch FROM tenant")
          .one().epoch;
        sql.exec(CHAIN_ROLES);
        const roles = sql
          .exec<{ repoId: number; accountId: number; role: string }>(
            "SELECT repo_id AS repoId, account_id AS accountId, role FROM access WHERE repo_id IN (?, ?) ORDER BY repo_id, account_id",
            repoId,
            other,
          )
          .toArray();
        expect(roles).toEqual([
          { repoId, accountId: maker, role: "admin" },
          { repoId, accountId: outsider, role: "admin" },
          { repoId: other, accountId: lead, role: "write" },
          { repoId: other, accountId: maker, role: "admin" },
          { repoId: other, accountId: outsider, role: "admin" },
        ]);
        expect(ReachSql.selectMadeRepos(sql, lead)).toEqual([]);
        expect(ReachSql.selectMadeRepos(sql, maker)).toEqual([repoId, other]);
        expect(
          sql.exec<{ epoch: number }>("SELECT epoch FROM tenant").one().epoch,
        ).toBe(epoch + 1);
        const gone = AuditSql.selectAfter(sql, 0, 100000)
          .map((r) => r.entry)
          .filter((e) => e.from?.why === "chain-roles-removed");
        expect(gone.map((e) => [e.what, e.who?.id, e.on.id, e.by])).toEqual([
          ["role", lead, repoId, null],
          ["grant", lead, repoId, null],
          ["grant", lead, other, null],
        ]);
        expect(new Set(gone.map((e) => e.act)).size).toBe(1);
        // Run again, it finds nothing: no act, no epoch.
        sql.exec(CHAIN_ROLES);
        expect(
          sql.exec<{ epoch: number }>("SELECT epoch FROM tenant").one().epoch,
        ).toBe(epoch + 1);
      },
    );
  });

  it("says who shut an agent out again in a restore", async () => {
    const id = A.orgAgent + 50;
    const path = "/reach/restore/" + String(REPOS.orgRepo) + "/" + String(id);
    const shut = await added(() => ok(t(), "PUT", path, api, { role: null }));
    expect(shut).toMatchObject([
      {
        what: "shut-out",
        who: { kind: "account", id },
        on: { kind: "repository", id: REPOS.orgRepo },
        from: { act: null, why: "restored" },
      },
    ]);
    expect(shut[0]?.by).not.toBeNull();
    expect(
      await added(() => ok(t(), "PUT", path, api, { role: null })),
    ).toEqual([]);
  });

  it("drops a person's name once the directory no longer has them, not before it first did", async () => {
    // Nobody here is in the directory: as its copy may be, just behind an account's creation.
    const step = (): Promise<string | null> =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        async (instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
          return AuditSql.nameAt(sql, "account", A.person, Date.now() + 1000);
        },
      );
    await env.directory
      .prepare("DELETE FROM accounts WHERE id = ?")
      .bind(A.person)
      .run();
    expect(await step()).toBe("mona");
    // A day on, it was asked before, and still has no such account.
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE logins SET refreshed_at = 1");
      },
    );
    expect(await step()).toBeNull();
  });

  it("says what a purge took away, and that nobody did it by hand", async () => {
    const path =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.member);
    await ok(t(), "PUT", path, as("person"), { role: "write" });
    const gone = await added(() =>
      ok(
        t(),
        "DELETE",
        "/directory/repos/" + String(REPOS.orgRepo),
        repoSvc("unlist"),
        { cause: null },
      ),
    );
    expect(gone.length).toBeGreaterThan(0);
    for (const e of gone)
      expect(e).toMatchObject({
        by: null,
        from: { act: null, why: "repository-purged" },
        after: null,
      });
  });

  it("can't be edited or deleted, and fails a change nobody is named for", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        expect(() => sql.exec("UPDATE audit_log SET entry = '{}'")).toThrow(
          /never changed/,
        );
        expect(() => sql.exec("DELETE FROM audit_log")).toThrow(
          /never deleted/,
        );
        expect(() =>
          ReachSql.putAccess(sql, REPOS.orgRepo, A.member, {
            role: "admin",
            refs: null,
            paths: null,
          }),
        ).toThrow(/NOT NULL/);
        expect(
          ReachSql.selectAccess(sql, REPOS.orgRepo, A.member),
        ).toBeUndefined();
      },
    );
  });

  it("keeps names beside it: as they were then, and gone with their account", async () => {
    const name = (id: number, at: number): Promise<string | null> =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_: TenantDomain, state: DurableObjectState) =>
          AuditSql.nameAt(state.storage.sql, "account", id, at),
      );
    const before = Date.now();
    expect(await name(A.orgAgent, before)).toBe("octo-bot");
    // The person acting is named by their seal, though this Tenant doesn't hold their account.
    expect(await name(A.person, before)).toBe("mona");
    await new Promise((r) => setTimeout(r, 5));
    await deliver(t(), { kind: "account", id: A.orgAgent }, [
      {
        type: "account/renamed",
        seq: 3,
        at: 0,
        accountId: A.orgAgent,
        login: "octo-two",
      },
    ]);
    expect(await name(A.orgAgent, before)).toBe("octo-bot");
    expect(await name(A.orgAgent, Date.now() + 1000)).toBe("octo-two");
    const entries = await log(t());
    await deliver(t(), { kind: "account", id: A.orgAgent }, [
      { type: "account/deleted", seq: 4, at: 0, accountId: A.orgAgent },
    ]);
    expect(await name(A.orgAgent, before)).toBeNull();
    expect(await log(t())).toEqual(entries);
    // Both names left a mark, and a login heard late doesn't bring one back.
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        AuditSql.noteName(sql, "account", A.orgAgent, "octo-two", Date.now());
        expect(
          sql
            .exec(
              "SELECT name, gone_why FROM audit_names WHERE kind = 'account' AND id = ?",
              String(A.orgAgent),
            )
            .toArray(),
        ).toEqual([
          { name: null, gone_why: "account-deleted" },
          { name: null, gone_why: "account-deleted" },
        ]);
      },
    );
  });

  it("keeps what a repository sends it, once, with the names it came with, and only from Repo", async () => {
    const entry = JSON.stringify({ v: 1, what: "visibility" });
    const body = {
      origin: "r" + String(REPOS.orgRepo),
      copies: [{ seq: 4, entry, names: [{ id: 990, name: "gone-soon" }] }],
    };
    const send = (caller: Caller, sent: unknown): Promise<Response> =>
      call(t(), "POST", "/audit/copies", caller, sent);
    const kept = await added(async () => {
      expect((await send(repoSvc("audit"), body)).status).toBe(204);
      expect((await send(repoSvc("audit"), body)).status).toBe(204);
    });
    expect(kept).toEqual([JSON.parse(entry)]);
    expect(
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_: TenantDomain, state: DurableObjectState) =>
          AuditSql.nameAt(state.storage.sql, "account", 990, Date.now()),
      ),
    ).toBe("gone-soon");
    expect((await send(as("person"), body)).status).toBeGreaterThanOrEqual(401);
    for (const wrong of [
      { ...body, origin: "the repository" },
      { ...body, copies: [{ seq: 4, entry }] },
      { ...body, copies: Array.from({ length: 101 }, () => body.copies[0]) },
    ])
      expect((await send(repoSvc("audit"), wrong)).status).toBe(400);
  });

  it("sends copies to the Tenant each was written for, once, and waits for them", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { storage } = state;
        const { sql } = storage;
        const write = (...homes: number[]): void => {
          AuditSql.act(
            storage,
            { actor: Audit.NOBODY, now: 1, homes, act: "a1" },
            () => {
              AuditSql.entry(sql, {
                what: "key-use",
                who: { kind: "account", id: 5 },
                on: { kind: "key", id: "r7/k1" },
                before: null,
                after: { hosts: ["api.example.com"] },
              });
            },
          );
        };
        // Each keeps the owner it was written under, and a transfer's own goes to both.
        write(11);
        write(11, 12);
        const [copy, transfer] = AuditSql.selectOut(sql, 10);
        if (copy === undefined || transfer === undefined)
          throw new Error("no copy");
        expect([copy.home, transfer.home]).toEqual([11, 11]);
        // Its ids as whole numbers, though SQL is given every number as a real.
        expect(copy.entry).toContain('"who":{"kind":"account","id":5}');
        expect(JSON.parse(copy.entry)).toMatchObject({
          act: "a1",
          on: { kind: "key", id: "r7/k1" },
        });
        AuditSql.insertCopy(sql, "k7", copy, 1);
        AuditSql.insertCopy(sql, "k7", copy, 1);
        expect(
          sql.exec("SELECT 1 FROM audit_log WHERE origin = 'k7'").toArray(),
        ).toHaveLength(1);
        AuditSql.ackOut(sql, 11, transfer.seq);
        expect(AuditSql.drained(sql)).toBe(false);
        expect(AuditSql.selectOut(sql, 10).map((c) => c.home)).toEqual([12]);
        AuditSql.ackOut(sql, 12, Number.MAX_SAFE_INTEGER);
        expect(AuditSql.drained(sql)).toBe(true);
      },
    );
  });
});

/** A failed turn's raw words as older code kept them, and the cause each becomes. */
const RAW_CAUSES: readonly (readonly [string, string])[] = [
  [
    "API Error: 400 This agent's budget is spent, so the call wasn't made: whoever is above it can raise it",
    "this agent's budget is spent, so the call wasn't made: whoever is above it can raise it",
  ],
  [
    "You've hit your weekly limit · resets 2am (UTC)",
    "Claude's usage limit was reached",
  ],
  ["5-hour limit reached", "Claude's usage limit was reached"],
  ["API Error: 401 tgraw key", "Claude refused its sign-in"],
  ["API Error: 429 tgraw", "Claude was busy and asked it to wait"],
  ["API Error: 529 tgraw", "Claude was unavailable (529)"],
  [
    "API Error: 400 tgraw too long: 210000 > 200000",
    "Claude's API refused the turn (400)",
  ],
  ["context limit reached tgraw", "Claude's API refused the turn"],
  ["You've hit your context limit tgraw", "Claude's API refused the turn"],
  ["tgraw words nobody can place", "Claude's API refused the turn"],
  // Said by githostd already: as it is.
  ["Claude was unavailable (503)", "Claude was unavailable (503)"],
  [
    "Claude's API refused the turn (413)",
    "Claude's API refused the turn (413)",
  ],
  ["Claude's usage limit was reached", "Claude's usage limit was reached"],
  // Shapes nobody expected: every one still ends as a cause, with none of its own words.
  ["", "Claude's API refused the turn"],
  ["API Error: tgraw then API Error: 500", "Claude's API refused the turn"],
  ["API Error: 40", "Claude's API refused the turn"],
  ["api error: 500 tgraw", "Claude's API refused the turn"],
  [
    "tgraw 429\nAPI Error: 503\n{'a': \"%_*[0-9]\"} é🙂",
    "Claude was unavailable (503)",
  ],
  ["Claude was unavailable (503) tgraw", "Claude's API refused the turn"],
  ["tgraw ".repeat(5000), "Claude's API refused the turn"],
];
const GAVE_UP =
  "still on its owner's Claude usage limit after 24 waits in a row, so it isn't woken again until someone does";

describe("the migration of failed turns' raw words (timeline-causes 0001)", () => {
  it("turns each into its cause and leaves every other row and column as it was", async () => {
    const home = tenantName("person");
    await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("person"),
    );
    const rows = await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        const cases: readonly (readonly [
          string,
          string | null,
          string | null,
          string | null,
        ])[] = [
          ...RAW_CAUSES.map(
            ([raw, cause]) => ["failed", "turn", raw, cause] as const,
          ),
          [
            "failed",
            "wake-refused",
            GAVE_UP + " (its last turn failed: tgraw",
            GAVE_UP,
          ],
          [
            "failed",
            "wake-refused",
            "every container is in use",
            "every container is in use",
          ],
          ["ended", "stopped", "its words", "its words"],
          ["failed", "turn", null, null],
          [
            "ended",
            "start",
            "its last turn failed: kept",
            "its last turn failed: kept",
          ],
          ["started", null, null, null],
        ];
        cases.forEach(([moment, why, raw], i) => {
          sql.exec(
            "INSERT INTO timeline_session (account_id, session, moment, why, detail, at) VALUES (990001, ?, ?, ?, ?, ?)",
            "s" + String(i),
            moment,
            why,
            raw,
            1000 + i,
          );
        });
        const read = () =>
          sql
            .exec<Record<string, string | number | null>>(
              "SELECT * FROM timeline_session WHERE account_id = 990001 ORDER BY seq",
            )
            .toArray();
        const before = read();
        sql.exec(FAILED_CAUSES);
        const once = read();
        sql.exec(FAILED_CAUSES);
        return { cases, before, once, twice: read() };
      },
    );
    expect(rows.once).toEqual(
      rows.before.map((r, i) => ({ ...r, detail: rows.cases[i]?.[3] })),
    );
    expect(rows.twice).toEqual(rows.once);
  });
});
