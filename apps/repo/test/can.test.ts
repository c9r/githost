// can()'s narrowing, as ported from the gateway's auth/can.ts: ref scopes from the Tenant's grants, a
// token and an agent's grant; an agent's ended work; review and merge-queue refs; branch protection;
// path grants; and the agent grant's version (grant-stale). Each case runs can() inside a constructed
// Repo DO with a fake Tenant whose answer the case sets.
import { actOf } from "./fixtures/acts.ts";
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { Claims, Token as ClaimsToken } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as ProtectionSql from "../src/protection/protection-sql.ts";
import { MIGRATED } from "../src/protection/protection.ts";
import type * as Protection from "../src/protection/protection.ts";
import type { Action } from "../src/repo/actions.ts";
import { can, type Params } from "../src/repo/can.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { NO_RUNNER } from "./fixtures/runner-fake.ts";

const OWNER = 11;
const PERSON = 22;
const AGENT = 33;
const AGENT_OWNER = 44;

/** What a case expects back: the role and bypass, or the refusal's status and type. */
type Outcome =
  | { readonly ok: true; readonly role: string; readonly bypass: string | null }
  | { readonly ok: false; readonly status: number; readonly type: string };

interface Case {
  readonly claims: Claims | undefined;
  readonly action: Action;
  readonly params?: Params;
  readonly reach?: Partial<Reach.RoleAnswer>;
  readonly rules?: readonly Protection.Rule[];
  readonly patterns?: readonly string[];
}

const person = (id: number, token: ClaimsToken | null = null): Claims => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token,
  grantVersion: null,
  session: null,
});

/** Each agent seal's grant, as its home Tenant holds it: decide() answers it in RoleAnswer.grant. */
const homeGrants = new WeakMap<Claims, Reach.AgentGrant>();

/** An agent's seal: its grant version only; the grant itself is its home Tenant's (homeGrants). */
const agent = (
  grant: Reach.AgentGrant | null = null,
  owner: number = AGENT_OWNER,
  grantVersion = 1,
): Claims => {
  const claims: Claims = {
    kind: "agent",
    id: AGENT,
    login: "builder-7",
    owner,
    chain: [owner],
    token: null,
    grantVersion,
    session: null,
  };
  if (grant !== null) homeGrants.set(claims, grant);
  return claims;
};

const grant = (over: Partial<Reach.AgentGrant> = {}): Reach.AgentGrant => ({
  scopes: { contents: "write" },
  repos: "all",
  refs: null,
  paths: null,
  expiresAt: null,
  ...over,
});

const writer: Partial<Reach.RoleAnswer> = { role: "write" };

let n = 0;

/** A fresh repository, then can() inside it with the case's Tenant answer and protection rows. */
async function decide(c: Case): Promise<Outcome> {
  const name = "can-" + String(n++);
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + seal,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId: 1,
      ownerId: OWNER,
      tenantId: OWNER,
      name,
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  return runInDurableObject(
    stub,
    async (instance: RepoDomain, state: DurableObjectState) => {
      const home =
        c.claims === undefined ? undefined : homeGrants.get(c.claims);
      const answer: Reach.RoleAnswer = {
        role: null,
        epoch: 1,
        refs: [],
        paths: [],
        grantVersion: null,
        teams: [],
        ...c.reach,
        grant:
          home === undefined
            ? null
            : { ...home, version: c.reach?.grantVersion ?? 0 },
      };
      const ports: Repo.Ports = {
        runner: NO_RUNNER,
        tenant: {
          role: async () => answer,
          reserve: async () => ({ ok: true, reservationId: "r" }),
          admitCi: () => Promise.resolve({ ok: true as const }),
          settle: async () => {},
          teamIds: async () => [],
          expandTeams: async () => [],
          deliver: async (_t, b) => ({
            acked: b.events.at(-1)?.seq ?? 0,
            refused: [],
          }),
          unlist: async () => {},
        },
        engine: noEngine,
        inbox: {
          deliver: async (_a, b) => ({
            acked: b.events.at(-1)?.seq ?? 0,
            refused: [],
          }),
        },
        directory: {
          markDeleted: async () => {},
          restore: async () => {},
          release: async () => {},
          codeOwners: async () => ({ owner: null, ids: new Map() }),
          logins: async () => new Map(),
          move: async () => "moved" as const,
          takenNames: async () => new Set<string>(),
          rename: () => Promise.resolve("renamed" as const),
        },
      };
      (c.patterns ?? []).forEach((pattern, i) => {
        ProtectionSql.put(
          state.storage.sql,
          pattern,
          c.rules?.[i] ?? null,
          OWNER,
          1,
        );
      });
      const built = instance.initContext();
      if (built === undefined) throw new Error("not constructed");
      const context = { ...built, ports };
      try {
        const a = await can(
          { context, claims: c.claims, iss: "auth" },
          c.action,
          c.params,
        );
        return { ok: true, role: a.role, bypass: a.bypass };
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return { ok: false, status: error.status, type: error.type ?? "" };
      }
    },
  );
}

const push = (ref: string, more: Params = {}): Params => ({ ref, ...more });
const refused = (status: number, type: string): Outcome => ({
  ok: false,
  status,
  type,
});

describe("can: ref scopes", () => {
  it("narrows a writer to its collaborator grant's patterns, as the Tenant answers them", async () => {
    const reach = {
      role: "write" as const,
      refs: [
        { accountId: PERSON, login: "u22", patterns: ["refs/heads/agent/*"] },
      ],
    };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("refs/heads/main"),
        reach,
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("refs/heads/agent/x"),
        reach,
      }),
    ).toEqual({ ok: true, role: "write", bypass: null });
  });

  it("narrows by a token's refs and an agent grant's refs too", async () => {
    const token: ClaimsToken = {
      id: "t",
      scopes: { contents: "write" },
      repos: "all",
      refs: ["release/*"],
      paths: null,
    };
    expect(
      await decide({
        claims: person(PERSON, token),
        action: "contents:write",
        params: push("main"),
        reach: writer,
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: person(PERSON, token),
        action: "contents:write",
        params: push("release/1"),
        reach: writer,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await decide({
        claims: agent(grant({ refs: ["refs/heads/b7/*"] })),
        action: "contents:write",
        params: push("main"),
        reach: { ...writer, grantVersion: 1 },
      }),
    ).toEqual(refused(403, "forbidden"));
  });

  it("lets any writer propose under refs/for/, and no one write refs/reviews/", async () => {
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("refs/for/main"),
        reach: writer,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await decide({
        claims: person(OWNER),
        action: "contents:write",
        params: push("refs/reviews/1/head"),
      }),
    ).toEqual(refused(403, "forbidden"));
  });
});

describe("can: an agent's ended work", () => {
  const scoped = grant({ refs: ["refs/heads/b7/*"] });
  const reach = { ...writer, grantVersion: 1 };
  it("creates its own ended ref outside its ref scope, never updates or another's", async () => {
    expect(
      await decide({
        claims: agent(scoped),
        action: "contents:write",
        params: push("refs/heads/ended/builder-7/20261213T2315Z", {
          create: true,
        }),
        reach,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await decide({
        claims: agent(scoped),
        action: "contents:write",
        params: push("refs/heads/ended/builder-7/20261213T2315Z"),
        reach,
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: agent(scoped),
        action: "contents:write",
        params: push("refs/heads/ended/other/20261213T2315Z", { create: true }),
        reach,
      }),
    ).toEqual(refused(403, "forbidden"));
  });
});

describe("can: branch protection", () => {
  const admin = { role: "admin" as const };
  it("refuses a direct push to a protected branch, admins included under the migrated rule", async () => {
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: writer,
        patterns: ["main"],
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: person(OWNER),
        action: "contents:write",
        params: push("main"),
        patterns: ["main"],
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("topic"),
        reach: writer,
        patterns: ["main"],
      }),
    ).toMatchObject({ ok: true, bypass: null });
  });

  it("lets an admin through when admins aren't enforced, and a named account, reporting the bypass", async () => {
    const loose: Protection.Rule = { ...MIGRATED, enforceAdmins: false };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: admin,
        patterns: ["main"],
        rules: [loose],
      }),
    ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/main" });
    const named: Protection.Rule = { ...MIGRATED, bypass: [PERSON] };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: writer,
        patterns: ["main"],
        rules: [named],
      }),
    ).toEqual({ ok: true, role: "write", bypass: "refs/heads/main" });
  });

  it("lets a member of an allowed team through, and no other team", async () => {
    const teamRule: Protection.Rule = {
      ...MIGRATED,
      bypassTeams: [{ id: 7, slug: "release" }],
    };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: { ...writer, teams: [7] },
        patterns: ["main"],
        rules: [teamRule],
      }),
    ).toEqual({ ok: true, role: "write", bypass: "refs/heads/main" });
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: { ...writer, teams: [8] },
        patterns: ["main"],
        rules: [teamRule],
      }),
    ).toEqual(refused(403, "forbidden"));
  });

  it("refuses deleting unless allowed, any write to a locked branch, and the merge queue's refs", async () => {
    const owner = person(OWNER);
    expect(
      await decide({
        claims: owner,
        action: "contents:write",
        params: push("main", { delete: true }),
        patterns: ["main"],
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: owner,
        action: "contents:write",
        params: push("main", { delete: true }),
        patterns: ["main"],
        rules: [{ ...MIGRATED, deletions: true }],
      }),
    ).toMatchObject({ ok: true });
    expect(
      await decide({
        claims: owner,
        action: "contents:write",
        params: push("main"),
        patterns: ["main"],
        rules: [{ ...MIGRATED, enforceAdmins: false, lock: true }],
      }),
    ).toEqual(refused(403, "forbidden"));
    const queued: Protection.Rule = {
      ...MIGRATED,
      mergeQueue: {
        timeout: 60,
        grouping: "ALLGREEN",
        maxBuild: 5,
        maxMerge: 5,
        minMerge: 1,
        minWait: 0,
        method: "MERGE",
      },
    };
    expect(
      await decide({
        claims: owner,
        action: "contents:write",
        params: push("refs/heads/gh-readonly-queue/main/pr-1"),
        patterns: ["main"],
        rules: [queued],
      }),
    ).toEqual(refused(403, "forbidden"));
  });
});

describe("can: an agent's grant", () => {
  it("refuses a seal older than the home Tenant's version, and accepts a fresh one with no grant", async () => {
    expect(
      await decide({
        claims: agent(grant(), AGENT_OWNER, 1),
        action: "contents:read",
        reach: { role: "read", grantVersion: 2 },
      }),
    ).toEqual(refused(401, "grant-stale"));
    expect(
      await decide({
        claims: agent(grant(), AGENT_OWNER, 2),
        action: "contents:read",
        reach: { role: "read", grantVersion: 2 },
      }),
    ).toMatchObject({ ok: true });
  });

  it("refuses an unrestricted agent's seal from before its token was revoked, and accepts the fresh one", async () => {
    // No grant at all; revoking a token bumped the home Tenant's version from 0 to 1.
    const revoked = { role: "read" as const, grantVersion: 1 };
    expect(
      await decide({
        claims: agent(null, AGENT_OWNER, 0),
        action: "contents:read",
        reach: revoked,
      }),
    ).toEqual(refused(401, "grant-stale"));
    expect(
      await decide({
        claims: agent(null, AGENT_OWNER, 1),
        action: "contents:read",
        reach: revoked,
      }),
    ).toMatchObject({ ok: true });
  });

  it("asks the Tenant even for the owner's own agent, so a narrowing reaches it", async () => {
    expect(
      await decide({
        claims: agent(grant(), OWNER, 1),
        action: "contents:read",
        reach: { role: "admin", grantVersion: 3 },
      }),
    ).toEqual(refused(401, "grant-stale"));
  });

  it("hides a repository outside the grant and refuses a permission it lacks", async () => {
    expect(
      await decide({
        claims: agent(grant({ repos: [2] })),
        action: "contents:read",
        reach: { role: "read", grantVersion: 1 },
      }),
    ).toEqual(refused(404, "not-found"));
    expect(
      await decide({
        claims: agent(grant({ scopes: { contents: "read" } })),
        action: "contents:write",
        params: push("topic"),
        reach: { ...writer, grantVersion: 1 },
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: agent(grant({ expiresAt: 1 })),
        action: "contents:read",
        reach: { role: "read", grantVersion: 1 },
      }),
    ).toEqual(refused(401, "grant-expired"));
  });
});

describe("can: who may act at all", () => {
  it("lets anyone read a public repository, and asks a signed-out writer to sign in", async () => {
    expect(
      await decide({ claims: undefined, action: "contents:read" }),
    ).toMatchObject({ ok: true, role: "read" });
    expect(
      await decide({
        claims: undefined,
        action: "contents:write",
        params: push("main"),
      }),
    ).toEqual(refused(401, "unauthenticated"));
  });
});

describe("can: path grants", () => {
  it("answers a gate that holds a path-limited writer to its folders, and the hooks to admins", async () => {
    const name = "can-paths";
    const stub = env.RepoDomain.getByName(
      name,
    ) as DurableObjectStub<RepoDomain>;
    const seal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "construct", anonymous: true },
    });
    await stub.fetch("https://repo/", {
      method: "POST",
      headers: {
        authorization: "Bearer " + seal,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repoId: 1,
        ownerId: OWNER,
        tenantId: OWNER,
        name,
        visibility: "private",
      }),
    });
    const verdicts = await runInDurableObject(
      stub,
      async (instance: RepoDomain) => {
        const reach = (paths: Reach.GrantScope[]): Reach.RoleAnswer => ({
          role: "write",
          epoch: 1,
          refs: [],
          paths,
          grantVersion: null,
          grant: null,
          teams: [],
        });
        const ports = (answer: Reach.RoleAnswer): Repo.Ports => ({
          runner: NO_RUNNER,
          tenant: {
            role: async () => answer,
            reserve: async () => ({ ok: true, reservationId: "r" }),
            admitCi: () => Promise.resolve({ ok: true as const }),
            settle: async () => {},
            teamIds: async () => [],
            expandTeams: async () => [],
            deliver: async (_t, b) => ({
              acked: b.events.at(-1)?.seq ?? 0,
              refused: [],
            }),
            unlist: async () => {},
          },
          engine: noEngine,
          inbox: {
            deliver: async (_a, b) => ({
              acked: b.events.at(-1)?.seq ?? 0,
              refused: [],
            }),
          },
          directory: {
            markDeleted: async () => {},
            restore: async () => {},
            release: async () => {},
            codeOwners: async () => ({ owner: null, ids: new Map() }),
            logins: async () => new Map(),
            move: async () => "moved" as const,
            takenNames: async () => new Set<string>(),
            rename: () => Promise.resolve("renamed" as const),
          },
        });
        const built = instance.initContext();
        if (built === undefined) throw new Error("not constructed");
        const context = {
          ...built,
          ports: ports(
            reach([{ accountId: PERSON, login: "u22", patterns: ["docs/"] }]),
          ),
        };
        const limited = await can(
          { context, claims: person(PERSON), iss: "auth" },
          "contents:write",
          { ref: "topic" },
        );
        const plain = await can(
          {
            context: { ...context, ports: ports(reach([])) },
            claims: person(PERSON),
            iss: "auth",
          },
          "contents:write",
          { ref: "topic" },
        );
        return {
          inside: limited.paths.check("topic", ["docs/a.md"], true).ok,
          outside: limited.paths.check("topic", ["src/a.ts"], true),
          capped: limited.paths.check("topic", ["docs/a.md"], false).ok,
          hooksNeeded: plain.paths.needed("main"),
          hooks: plain.paths.check("main", [".githost/register.ts"], true).ok,
          elsewhere: plain.paths.check("topic", [".githost/register.ts"], true)
            .ok,
        };
      },
    );
    expect(verdicts.inside).toBe(true);
    expect(verdicts.outside).toMatchObject({
      ok: false,
      path: "src/a.ts",
      source: "u22's grant",
    });
    expect(verdicts.capped).toBe(false);
    expect(verdicts.hooksNeeded).toBe(true);
    expect(verdicts.hooks).toBe(false);
    expect(verdicts.elsewhere).toBe(true);
  });
});
