// The Tenant Domain itself: every contract fixture replayed against it (the callee's half of
// test/tenant-client.test.ts), the one rule cross-checked against a model written from its
// statement, and the invariants its writes keep (ingest order, membership, grant versions).
//
// Each test builds the fixtures' world through the Domain's own routes: construction, Account's
// and Repo's streams, the base role, and an invitation accepted. Nothing is written behind its back
// except in the cross-test, which writes the rule's rows directly to reach worlds no route builds
// in a few calls.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { Claims, IssuerName } from "../src/lib/claims.ts";
import * as DirectorySql from "../src/tenant/directory/directory-sql.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type * as Usage from "../src/tenant/usage/usage.ts";
import {
  ACCOUNTS,
  REPOS,
  type Account,
  type Caller,
  type Fixture,
} from "./fixtures/fixture.ts";
import { AGENT_GRANT, TENANT_FIXTURES } from "./fixtures/tenant.ts";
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
};

/** The grant versions auth seals in the world: person's agent was narrowed to 3. */
const WORLD_GRANT_VERSIONS: Partial<Readonly<Record<Account, number>>> = {
  agent: 3,
  orgAgent: 0,
};

/** The principal claims auth would seal for a fixture account (`grantVersion`: an agent's, as auth holds it). */
function principal(as: Account, grantVersion?: number | null): Claims {
  const id = A[as];
  const agentOwner =
    as === "agent" ? A.person : as === "orgAgent" ? A.org : null;
  return {
    kind: agentOwner === null ? "user" : "agent",
    id,
    login: LOGINS[as],
    owner: agentOwner,
    chain: [],
    token: null,
    siteAdmin: false,
    grant: null,
    grantVersion:
      agentOwner === null
        ? null
        : (grantVersion ?? WORLD_GRANT_VERSIONS[as] ?? 0),
  };
}

async function sealFor(caller: Caller, object: string): Promise<string | null> {
  switch (caller.kind) {
    case "anonymous":
      return null;
    case "seal":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: principal(caller.as),
        aud: [object],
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
        aud: [object],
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
          for: caller.for === null ? null : A[caller.for],
        },
        aud: [object],
      });
    }
  }
}

const tenantName = (as: Account): string => "t" + String(A[as]);

async function call(
  object: string,
  method: string,
  path: string,
  caller: Caller,
  body: unknown = null,
): Promise<Response> {
  const seal = await sealFor(caller, object);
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

const limits: Usage.Limits = {
  unlimited: false,
  plan: "free",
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
): Ingest.StreamEvent {
  return { type: "account/grant", seq, at: 0, accountId, version, grant };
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

/** The fixtures' world (test/fixtures/tenant.ts), built through the routes. */
async function buildWorld(): Promise<void> {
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
  // org's Tenant: org, its agent (unrestricted, version 0, as auth delivers it at construction),
  // the people it knows, orgRepo; base read; member joined.
  await deliver(t104, { kind: "account", id: A.org }, [
    created("org", "Organization", null),
  ]);
  await deliver(t104, { kind: "account", id: A.orgAgent }, [
    created("orgAgent", "Bot", A.org),
    grantEvent(2, A.orgAgent, 0, null),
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
  // Owner: the owner; the person whose agent owns it; an agent of the owner.
  const owner = account(repo.ownerId);
  const self = account(accountId);
  if (repo.ownerId === accountId) ranks.push(5);
  if (
    owner?.kind === "Bot" &&
    owner.ownerId === accountId &&
    account(accountId)?.kind === "User"
  )
    ranks.push(5);
  if (self?.kind === "Bot" && self.ownerId === repo.ownerId) ranks.push(5);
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
          state.storage.transactionSync(() => {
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
              DirectorySql.putRepo(sql, { ...r, name: "r" + String(r.repoId) });
            for (const [id, role] of m.members)
              ReachSql.putMember(sql, id, role);
            ReachSql.putBase(sql, m.base);
            for (const [teamId, team] of m.teams) {
              ReachSql.insertTeam(
                sql,
                "team-" + String(teamId),
                "Team " + String(teamId),
              );
              for (const id of team.members)
                ReachSql.putTeamMember(sql, teamId, id);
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

  it("gives an owner's agents admin on its repositories, a person's and an org's alike", async () => {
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
    // person's agent, alone and acting for person, on person's repository.
    expect(
      await role(tenantName("person"), REPOS.personRepo, A.agent, [], A.person),
    ).toMatchObject({
      role: "admin",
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
    ).toMatchObject({ role: "admin" });
    // org's agent on org's private repository, alone and with an org member in its chain (capped
    // at the member's base read).
    expect(
      await role(tenantName("org"), REPOS.orgRepo, A.orgAgent, [], A.org),
    ).toMatchObject({
      role: "admin",
      grantVersion: 0,
    });
    expect(
      await role(
        tenantName("org"),
        REPOS.orgRepo,
        A.orgAgent,
        [A.member],
        A.org,
      ),
    ).toMatchObject({ role: "read" });
    // person's agent has nothing on org's repository by being person's.
    expect(
      await role(tenantName("org"), REPOS.orgRepo, A.agent, [], A.person),
    ).toMatchObject({
      role: null,
      grantVersion: 3,
    });
  });
});

// ---- ingest ----

describe("ingest", () => {
  beforeEach(buildWorld);

  it("acks a resend again without applying it, and asks for a gap to be resent", async () => {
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
    expect(await deliver(t, stream, [renamed(4, "too-far")])).toEqual({
      resendFrom: 3,
    });
    const list = await ok(
      t,
      "GET",
      "/directory/repos?after=0&limit=100",
      auth("list"),
    );
    expect(list).toMatchObject({ repos: [{ name: "kiosk-2" }] });
  });

  it("refuses an event that isn't its stream's, and acks past it", async () => {
    const t = tenantName("person");
    expect(
      await deliver(t, { kind: "repo", id: REPOS.personRepo }, [
        { type: "repo/renamed", seq: 2, at: 0, repoId: 999, name: "elsewhere" },
      ]),
    ).toEqual({ acked: 2, refused: [2] });
  });

  it("refuses a batch that isn't contiguous", async () => {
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
            seq: 2,
            at: 0,
            repoId: REPOS.personRepo,
            name: "a",
          },
          {
            type: "repo/renamed",
            seq: 4,
            at: 0,
            repoId: REPOS.personRepo,
            name: "b",
          },
        ],
      },
    );
    expect(res.status).toBe(400);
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
    expect(before).toMatchObject({ role: "read" });
    expect(after).toMatchObject({ role: null });
    expect(Reflect.get(Object(after), "epoch")).toBeGreaterThan(
      Number(Reflect.get(Object(before), "epoch")),
    );
  });
});

// ---- membership ----

describe("membership", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");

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
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await role()).toMatchObject({ role: null, teams: [] });
    expect(
      await ok(
        t(),
        "GET",
        "/reach/teams/" + String(teamId) + "/members",
        as("person"),
      ),
    ).toEqual({ accountIds: [], next: null });
  });

  it("refuses removing or demoting the last owner, and allows it once another owner exists", async () => {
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

  it("refuses an org invitation accepted with an agent's seal", async () => {
    const inv = await ok(t(), "POST", "/reach/invitations", as("person"), {
      kind: "org",
      repoId: null,
      inviteeId: A.agent,
      role: "member",
    });
    const id = Number(Reflect.get(Object(inv), "inviteId"));
    const res = await call(
      t(),
      "POST",
      "/reach/invitations/" + String(id) + "/accept",
      as("agent"),
    );
    expect(res.status).toBe(422);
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

describe("agents' grants", () => {
  beforeEach(buildWorld);

  const grants = async (object: string, id: number): Promise<unknown> =>
    ok(object, "GET", "/reach/grants/" + String(id), repoSvc("authorize"));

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
    });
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
        aud: [object],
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

  it("accepts an unrestricted agent never narrowed, at version 0", async () => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: principal("orgAgent", 0),
      aud: [tenantName("org")],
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
