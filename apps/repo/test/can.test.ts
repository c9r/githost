// can()'s narrowing, as ported from the gateway's auth/can.ts: ref scopes from the Tenant's grants, a
// token and an agent's grant; an agent's ended work; review and merge-queue refs; branch protection;
// path grants; and the agent grant's version (grant-stale). Each case runs can() inside a constructed
// Repo DO with a fake Tenant whose answer the case sets.
import { actOf } from "./fixtures/acts.ts";
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type {
  Claims,
  Principal as ClaimsPrincipal,
  Token as ClaimsToken,
} from "@githost/lib/claims";
import { AGENT_IDS } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import { roleOnce } from "../src/git/git-receive.ts";
import * as Rules from "./fixtures/rules.ts";
import { MIGRATED } from "../src/protection/protection.ts";
import type * as Protection from "../src/protection/protection.ts";
import { type Action, ACTIONS } from "../src/repo/actions.ts";
import {
  allows,
  can,
  canStill,
  type Answer,
  type Params,
} from "../src/repo/can.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { guideReaderOf } from "../src/record/record-http.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";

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
  /** What the act that armed queued work recorded of its credential; whole where it says nothing. */
  readonly armed?: Partial<Acts.Credential>;
  /** What the home answers of the agent besides its grant: stopped, or begun again. */
  readonly home?: Partial<Reach.GrantAnswer>;
  /** Sets the repository up before the decision, and answers whose claims it's made for: a job's. */
  readonly seed?: (sql: SqlStorage) => Claims;
  /** Told can()'s whole answer, for what an outcome leaves out. */
  readonly tell?: (answer: Answer) => void;
  /** Told the code of a refusal, and what it says the action would have taken. */
  readonly refusedAs?:
    | ((code: string | undefined, accepted: string | undefined) => void)
    | undefined;
  /** Told the refusal's words. */
  readonly refusedSaying?: ((message: string) => void) | undefined;
  /** The repository is the wiki (id 2) of this one (program#395): its roles are the parent's. */
  readonly wikiOf?: number | undefined;
}

const person = (id: number, token: ClaimsToken | null = null): Claims => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

/** Each agent seal's grant, as its home Tenant holds it: decide() answers it in RoleAnswer.grant. */
const homeGrants = new WeakMap<Claims, Reach.AgentGrant>();

/** An agent's seal: its grant version only; the grant itself is its home Tenant's (homeGrants). */
const agent = (
  grant: Reach.AgentGrant | null = null,
  owner: number = AGENT_OWNER,
  grantVersion: number | null = 1,
): ClaimsPrincipal => {
  const claims: ClaimsPrincipal = {
    kind: "agent",
    id: AGENT,
    login: "builder-7",
    owner,
    chain: [owner],
    token: null,
    credential: { kind: "token", id: "t-agent", expiresAt: null },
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
  makesRepos: false,
  ...over,
});

const writer: Partial<Reach.RoleAnswer> = { role: "write" };

let n = 0;

/** What each `/reach/role` of the last decision asked: about which repository, for which asker. */
const asked: { repoId: number; asker: number | undefined }[] = [];

/** A fresh repository, then can() inside it with the case's Tenant answer and protection rows. */
async function decide(c: Case): Promise<Outcome> {
  return (await decideCounted(c, "can")).outcome;
}

/** The Tenant calls a decision made: `/reach/role` at the owner's, `/reach/grants` at a home. */
interface Counted {
  readonly outcome: Outcome;
  readonly role: number;
  readonly grants: number[];
}

/**
 * decide(), by can() or allows() (whose outcome's role is "allowed"), counting the Tenant calls.
 * The agent's home answers its grant at version `c.reach.grantVersion` (0 without one), or none.
 */
async function decideCounted(
  c: Case,
  by: "can" | "allows" | "canStill" | "push" | "guide",
  visibility: "public" | "private" | "internal" = "public",
  more: readonly Action[] = [],
): Promise<Counted> {
  const calls = { role: 0, grants: [] as number[] };
  asked.length = 0;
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
    body: JSON.stringify(
      c.wikiOf === undefined
        ? { repoId: 1, ownerId: OWNER, tenantId: OWNER, name, visibility }
        : {
            repoId: 2,
            ownerId: OWNER,
            tenantId: OWNER,
            name: name + ".wiki",
            visibility,
            wikiOf: c.wikiOf,
          },
    ),
  });
  expect(made.status).toBe(201);
  return runInDurableObject(
    stub,
    async (instance: RepoDomain, state: DurableObjectState) => {
      const home =
        c.claims === undefined ? undefined : homeGrants.get(c.claims);
      const answer: Reach.RoleAnswer = {
        role: null,
        inside: false,
        epoch: 1,
        refs: [],
        paths: [],
        countsAs: null,
        cappedBy: null,
        grantVersion: null,
        stopped: null,
        teams: [],
        ...c.reach,
        grant:
          home === undefined
            ? null
            : { ...home, version: c.reach?.grantVersion ?? 0 },
      };
      const ports: Repo.Ports = {
        beacon: NO_BEACON,
        crossRefs: NO_CROSS_REFS,
        projectFacts: NO_PROJECTS,
        webhooks: NO_WEBHOOKS,
        forks: unusedForks,
        jobs: NO_JOBS,
        planner: NO_PLANNER,
        tenant: {
          role: async (_tenant, q) => {
            calls.role++;
            asked.push({ repoId: q.repoId, asker: q.asker });
            return answer;
          },
          roles: () => Promise.reject(new Error("no roles batch here")),
          grant: async (homeId, accountId) => {
            calls.grants.push(homeId);
            if (home === undefined && c.home === undefined)
              throw new HttpError({
                status: 404,
                type: "not-found",
                message: "no grant",
              });
            return {
              accountId,
              version: c.reach?.grantVersion ?? 0,
              grant: home ?? null,
              stopped: null,
              stoppedBy: null,
              resumedAt: null,
              retiredAt: null,
              ...c.home,
            };
          },
          reserve: async () => ({ ok: true, reservationId: "r" }),
          chargeCi: () => Promise.resolve(),
          places: () => Promise.reject(new Error("no places here")),
          admitCi: () => Promise.resolve({ ok: true as const }),
          settle: async () => {},
          usage: () =>
            Promise.resolve({
              limits: { unlimited: true as const, plan: "none" },
              usage: {
                storageBytes: 0,
                reservedBytes: 0,
                repoCount: 0,
                ciSeconds: 0,
                period: "",
                engineSeconds: 0,
              },
              warnings: [],
            }),
          teamIds: async () => [],
          expandTeams: async () => ({ members: [], next: null }),
          approvers: () => Promise.resolve([]),
          owns: async () => false,
          issueTypes: async () => [],
          deliver: async (_t, b) => ({
            acked: b.events.at(-1)?.seq ?? 0,
            refused: [],
          }),
          removeStatus: () => Promise.resolve(),
          audit: () => Promise.resolve(),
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
          claimWiki: () => Promise.reject(new Error("unused")),
          settle: () => Promise.reject(new Error("unused")),
          wikiOf: async () => null,
          markDeleted: async () => {},
          restore: async () => {},
          release: async () => {},
          placeholders: () => Promise.resolve(new Map()),
          codeOwners: async () => ({ owner: null, ids: new Map() }),
          logins: async () => new Map(),
          move: async () => "moved" as const,
          ended: async () => new Set<number>(),
          siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
          askHearers: () =>
            Promise.resolve({ owner: null, saver: null, people: [] }),
          takenNames: async () => new Set<string>(),
          ids: async () => new Map<string, number>(),
          rename: () => Promise.resolve("renamed" as const),
        },
      };
      (c.patterns ?? []).forEach((pattern, i) => {
        Rules.put(state.storage.sql, pattern, c.rules?.[i] ?? null, OWNER, 1);
      });
      const claims =
        c.seed === undefined ? c.claims : c.seed(state.storage.sql);
      const built = instance.initContext();
      if (built === undefined) throw new Error("not constructed");
      const context = { ...built, ports };
      const outcome = async (): Promise<Outcome> => {
        try {
          const ctx = { context, claims, iss: "auth" as const };
          if (by === "canStill") {
            // Queued work acting as the claims' account: no seal, only the act that armed it.
            if (
              c.claims === undefined ||
              (c.claims.kind !== "agent" && c.claims.kind !== "user")
            )
              throw new Error("canStill cases are an agent's or a person's");
            const act = actOf(c.claims.id, c.claims.owner, {
              chain: c.claims.chain,
            });
            const a = await canStill(
              { context, claims: undefined, iss: undefined },
              { ...act, credential: { ...act.credential, ...c.armed } },
              c.action,
              c.params,
            );
            c.tell?.(a);
            return { ok: true, role: a.role, bypass: a.bypass };
          }
          if (by === "guide") {
            // A session's guide read from auth's queue (record-http guideReaderOf): auth's claim
            // acting for the starter by id, and its owner in the query.
            if (c.claims === undefined || c.claims.kind !== "agent")
              throw new Error("guide cases are an agent's");
            const q = new URLSearchParams({ role: "lead" });
            if (c.claims.owner !== null) q.set("owner", String(c.claims.owner));
            const a = await guideReaderOf(
              {
                context,
                claims: {
                  kind: "service",
                  purpose: "session",
                  acting: { kind: "for", id: c.claims.id },
                },
                iss: "auth",
              },
              new URL("https://repo/record/guide?" + q.toString()),
            );
            return { ok: true, role: a.role, bypass: a.bypass };
          }
          if (by === "allows") {
            await allows(ctx, c.action, c.params);
            return { ok: true, role: "allowed", bypass: null };
          }
          if (by === "push") {
            // A push asks about each of its refs.
            const once = roleOnce(ctx);
            for (const ref of ["refs/tags/a", "refs/tags/b"])
              await can(once, c.action, push(ref));
            const a = await can(once, c.action, push("refs/tags/c"));
            return { ok: true, role: a.role, bypass: a.bypass };
          }
          const a = await can(ctx, c.action, c.params);
          c.tell?.(a);
          return { ok: true, role: a.role, bypass: a.bypass };
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          c.refusedAs?.(error.code, error.accepted);
          c.refusedSaying?.(error.message);
          return { ok: false, status: error.status, type: error.type ?? "" };
        }
      };
      let last = await outcome();
      // Later requests to the same object, by the same caller (can()): the Tenant calls add up.
      for (const action of more) {
        try {
          const a = await can(
            { context, claims: c.claims, iss: "auth" },
            action,
          );
          last = { ok: true, role: a.role, bypass: a.bypass };
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          last = { ok: false, status: error.status, type: error.type ?? "" };
        }
      }
      return { outcome: last, ...calls };
    },
  );
}

const push = (ref: string, more: Params = {}): Params => ({ ref, ...more });
const refused = (status: number, type: string): Outcome => ({
  ok: false,
  status,
  type,
});

describe("can: a person's push", () => {
  it("isn't taken as stopped when the role answer carries no stop at all (a person, or an answer from before stops were carried)", async () => {
    expect(
      await decide({
        action: "contents:write",
        claims: person(PERSON),
        params: push("refs/heads/main"),
        reach: { role: "write", stopped: undefined },
      }),
    ).toEqual({ ok: true, role: "write", bypass: null });
  });
});

describe("can: branch rules are an admin's", () => {
  it("refuses maintain branch protection and rulesets, as GitHub does, while it keeps the repository's settings", async () => {
    const at = (role: "maintain" | "admin", action: Action) =>
      decide({ action, claims: person(PERSON), reach: { role } });
    expect([
      await at("maintain", "rules:admin"),
      await at("maintain", "settings:write"),
      await at("admin", "rules:admin"),
    ]).toEqual([
      { ok: false, status: 403, type: "forbidden" },
      { ok: true, role: "maintain", bypass: null },
      { ok: true, role: "admin", bypass: null },
    ]);
  });
});

describe("can: which refusal it is", () => {
  it("names what's in the way: the role, the token, the grant, the branches given, protection, or a reserved ref", async () => {
    const codeOf = async (c: Parameters<typeof decide>[0]) => {
      let code: string | undefined;
      const { ok } = await decide({
        ...c,
        refusedAs: (told) => {
          code = told;
        },
      });
      return ok ? "allowed" : code;
    };
    const narrow: ClaimsToken = {
      id: "t",
      expiresAt: null,
      repos: "all",
      scopes: { contents: "read" },
      refs: null,
      paths: null,
      agentsOrg: null,
    };
    const write = { action: "contents:write" as const, reach: writer };
    const anyone = person(PERSON);
    expect([
      await codeOf({
        ...write,
        claims: anyone,
        reach: { role: "read" },
        params: push("topic"),
      }),
      await codeOf({
        ...write,
        claims: person(PERSON, narrow),
        params: push("topic"),
      }),
      await codeOf({
        ...write,
        claims: anyone,
        reach: {
          role: "write",
          refs: [
            { accountId: PERSON, login: "u22", patterns: ["refs/heads/a/*"] },
          ],
        },
        params: push("refs/heads/b"),
      }),
      await codeOf({
        ...write,
        claims: anyone,
        params: push("main"),
        patterns: ["main"],
      }),
      await codeOf({
        ...write,
        claims: anyone,
        params: push("refs/archive/x"),
      }),
    ]).toEqual([
      "role_required",
      "token_limit",
      "ref_limit",
      "branch_protected",
      "ref_reserved",
    ]);
  });

  it("names what the action takes, in GitHub's X-Accepted-GitHub-Permissions, when a token lacks it, and only then", async () => {
    const acceptedOf = async (c: Parameters<typeof decide>[0]) => {
      let told: [string | undefined, string | undefined] | undefined;
      await decide({
        ...c,
        refusedAs: (code, accepted) => {
          told = [code, accepted];
        },
      });
      return told;
    };
    const reader: ClaimsToken = {
      id: "t",
      expiresAt: null,
      repos: "all",
      scopes: { contents: "read", issues: "write" },
      refs: null,
      paths: null,
      agentsOrg: null,
    };
    expect([
      await acceptedOf({
        action: "contents:write",
        reach: writer,
        claims: person(PERSON, reader),
        params: push("topic"),
      }),
      await acceptedOf({
        action: "contents:write",
        reach: { role: "read" },
        claims: person(PERSON),
        params: push("topic"),
      }),
    ]).toEqual([
      ["token_limit", "contents=write"],
      ["role_required", undefined],
    ]);
  });
});

describe("can: workflows", () => {
  const PATHS = [
    ".github/workflows/x.yml",
    ".githost/workflows/x.yml",
    ".githost/register.ts",
    ".githost/config",
  ];
  /** What each path takes: GitHub's header value. */
  const TAKES = [
    "workflows=write",
    "workflows=write",
    "workflows=write",
    "administration=write",
  ];
  /** What can()'s path gate answers for each path, as [ok, code, accepted]. */
  const gated = async (claims: Claims) => {
    let told: Answer | undefined;
    await decide({
      claims,
      action: "contents:write",
      params: push("topic"),
      reach: writer,
      tell: (a) => {
        told = a;
      },
    });
    if (told === undefined) throw new Error("refused outright");
    const gate = told.paths;
    return [
      gate.check(["src/a.ts"], true).ok,
      ...PATHS.map((p) => {
        const r = gate.check([p], true);
        return r.ok ? "ok" : [r.code, r.accepted];
      }),
    ];
  };
  const token = (scopes: ClaimsToken["scopes"]): ClaimsToken => ({
    id: "t",
    expiresAt: null,
    repos: "all",
    scopes,
    refs: null,
    paths: null,
    agentsOrg: null,
  });

  it("holds a token or an agent grant with contents: write alone off every workflow, the hooks and the repository's config", async () => {
    const refusedAs = (code: string) => [
      true,
      ...TAKES.map((accepted) => [code, accepted]),
    ];
    expect(await gated(person(PERSON, token({ contents: "write" })))).toEqual(
      refusedAs("token_limit"),
    );
    expect(await gated(agent(grant()))).toEqual(refusedAs("agent_grant"));
  });

  it("lets each through with its permission, and a person's full credential or an unrestricted agent as before", async () => {
    const free = [true, ...PATHS.map(() => "ok")];
    const both: ClaimsToken["scopes"] = {
      contents: "write",
      workflows: "write",
      administration: "write",
    };
    expect(await gated(person(PERSON, token(both)))).toEqual(free);
    expect(await gated(agent(grant({ scopes: both })))).toEqual(free);
    // Workflows without administration: the config alone is refused.
    expect(
      await gated(
        person(PERSON, token({ contents: "write", workflows: "write" })),
      ),
    ).toEqual([
      true,
      "ok",
      "ok",
      "ok",
      ["token_limit", "administration=write"],
    ]);
    expect(await gated(person(PERSON))).toEqual(free);
    expect(await gated(agent())).toEqual(free);
  });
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
      expiresAt: null,
      agentsOrg: null,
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

  it("is an administrator's to update, force or delete, audited, and still no one's to make for another", async () => {
    const skipped: (readonly string[])[] = [];
    const tell = (a: Answer) => {
      skipped.push(a.skipped);
    };
    const asAdmin = { ...reach, role: "admin" as const };
    const ref = "refs/heads/ended/other/20261213T2315Z";
    for (const how of [{}, { force: true }, { delete: true }])
      expect(
        await decide({
          claims: agent(null),
          action: "contents:write",
          params: push(ref, how),
          reach: asAdmin,
          tell,
        }),
        JSON.stringify(how),
      ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/ended/*" });
    expect(skipped).toEqual([["ended_work"], ["ended_work"], ["ended_work"]]);
    // Its grant's ref limits hold there, as on any branch.
    expect(
      await decide({
        claims: agent(scoped),
        action: "contents:write",
        params: push(ref, { delete: true }),
        reach: asAdmin,
      }),
    ).toEqual(refused(403, "forbidden"));
    // Making another's ended work stays refused, admin or not.
    expect(
      await decide({
        claims: agent(null),
        action: "contents:write",
        params: push(ref, { create: true }),
        reach: asAdmin,
      }),
    ).toEqual(refused(403, "forbidden"));
    // A writer, and the agent whose ended work it is, still may only add.
    for (const who of [
      { claims: agent(null), ref },
      {
        claims: agent(scoped),
        ref: "refs/heads/ended/builder-7/20261213T2315Z",
      },
    ])
      for (const how of [{}, { force: true }, { delete: true }])
        expect(
          await decide({
            claims: who.claims,
            action: "contents:write",
            params: push(who.ref, how),
            reach,
          }),
        ).toEqual(refused(403, "forbidden"));
  });

  it("is no person's to make, update or delete, unless an administrator updates or deletes it", async () => {
    const ref = "refs/heads/ended/builder-7/20261213T2315Z";
    for (const how of [{ create: true }, {}, { force: true }, { delete: true }])
      expect(
        await decide({
          claims: person(PERSON),
          action: "contents:write",
          params: push(ref, how),
          reach: writer,
        }),
        JSON.stringify(how),
      ).toEqual(refused(403, "forbidden"));
    const skipped: (readonly string[])[] = [];
    const tell = (a: Answer) => {
      skipped.push(a.skipped);
    };
    const asAdmin = { ...writer, role: "admin" as const };
    for (const how of [{}, { force: true }, { delete: true }])
      expect(
        await decide({
          claims: person(PERSON),
          action: "contents:write",
          params: push(ref, how),
          reach: asAdmin,
          tell,
        }),
        JSON.stringify(how),
      ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/ended/*" });
    expect(skipped).toEqual([["ended_work"], ["ended_work"], ["ended_work"]]);
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push(ref, { create: true }),
        reach: asAdmin,
      }),
    ).toEqual(refused(403, "forbidden"));
  });
});

const isAction = (a: string): a is Action => Object.hasOwn(ACTIONS, a);

describe("can: a stopped agent", () => {
  const stopped = { ...agent(null), stopped: { at: 1, by: "mona" } };
  const reach = { ...writer, grantVersion: 1 };
  const ask = (action: Action, params: Params = {}) =>
    decide({ claims: stopped, action, params, reach });
  it("reads, and saves its work to its own new ended/ branch", async () => {
    expect(await ask("contents:read")).toMatchObject({ ok: true });
    expect(await ask("issues:read")).toMatchObject({ ok: true });
    expect(
      await ask(
        "contents:write",
        push("refs/heads/ended/builder-7/20261213T2315Z", { create: true }),
      ),
    ).toMatchObject({ ok: true });
  });
  it("does nothing else, whatever its role: no push, proposal, comment, review or merge", async () => {
    for (const ref of [
      "refs/heads/topic",
      "refs/tags/v1",
      "refs/for/main",
      "refs/heads/ended/other/20261213T2315Z",
    ])
      expect(
        await ask("contents:write", push(ref, { create: true })),
        ref,
      ).toEqual(
        // Another agent's saved work is closed to every agent, stopped or not.
        refused(
          403,
          ref.startsWith("refs/heads/ended/") ? "forbidden" : "agent-stopped",
        ),
      );
    const writes = Object.keys(ACTIONS)
      .filter(isAction)
      .filter((a) => !a.endsWith(":read") && a !== "contents:write");
    expect(writes.length).toBeGreaterThan(5);
    for (const action of writes)
      expect(
        await decide({
          claims: stopped,
          action,
          reach: { ...reach, role: "admin" },
        }),
        action,
      ).toEqual(refused(403, "agent-stopped"));
  });
});

describe("can: a job an agent's run started", () => {
  const AGENT_ID = AGENT_IDS + 33;
  const STARTED = 1000;
  /** A running job of repository 1's run 1, set going by `by` at STARTED. */
  const decideJob = async (
    by: Repo.Actor,
    action: Action,
    home: Partial<Reach.GrantAnswer> | undefined,
    how: "can" | "push" = "can",
    event = "push",
  ): Promise<Counted> => {
    return await decideCounted(
      {
        claims: undefined,
        action,
        params: action === "contents:write" ? push("refs/heads/x") : {},
        ...(home === undefined ? {} : { home }),
        seed: (sql) => {
          const { workflowId } = CiRunsSql.registerWorkflow(
            sql,
            1,
            { path: ".githost/workflows/ci.yml", name: "CI" },
            STARTED,
          );
          const headOid = "a".repeat(40);
          const run = CiRunsSql.insertRun(
            sql,
            1,
            {
              workflowId,
              title: null,
              event,
              headOid,
              headBranch: "main",
              actor: by,
              triggeringActor: by,
              status: "in_progress",
              pulls: [],
              act: Acts.NOBODY,
              noSecrets: null,
            },
            STARTED,
          );
          const { checkId } = CiSql.insertCheck(
            sql,
            1,
            {
              kind: "job",
              headOid,
              headBranch: "main",
              name: "build",
              creator: by,
              status: "in_progress",
              conclusion: null,
              detailsUrl: null,
              externalId: null,
              startedAt: STARTED,
              completedAt: null,
              output: null,
              job: {
                runId: run.runId,
                suiteId: run.suiteId,
                attempt: 1,
                key: "build",
                needs: [],
              },
            },
            STARTED,
          );
          return {
            kind: "job",
            repoId: 1,
            run: run.runId,
            job: checkId,
            attempt: 1,
            perms: { contents: "write" },
          };
        },
      },
      how,
    );
  };
  const agentsRun = (
    home: Partial<Reach.GrantAnswer>,
    action: Action = "contents:write",
  ): Promise<Counted> =>
    decideJob({ accountId: AGENT_ID, ownerId: AGENT_OWNER }, action, home);
  const allowed = { ok: true, role: "write", bypass: null };
  const stopped = { at: STARTED + 1, by: "mona" };

  it("writes while the agent may work, asking its home once", async () => {
    const r = await agentsRun({});
    expect(r).toEqual({ outcome: allowed, role: 0, grants: [AGENT_OWNER] });
  });

  it("asks its home once for a push of many refs", async () => {
    const by = { accountId: AGENT_ID, ownerId: AGENT_OWNER };
    const r = await decideJob(by, "contents:write", {}, "push");
    expect(r).toEqual({ outcome: allowed, role: 0, grants: [AGENT_OWNER] });
  });

  it("writes nothing once the agent is stopped or revoked, and still reads", async () => {
    const no = refused(403, "agent-stopped");
    expect((await agentsRun({ stopped })).outcome).toEqual(no);
    const none = grant({ repos: [] });
    expect((await agentsRun({ grant: none })).outcome).toEqual(no);
    const read = await agentsRun({ stopped }, "contents:read");
    expect(read).toEqual({ outcome: allowed, role: 0, grants: [] });
  });

  it("started before the agent was stopped, isn't brought back by starting it again; one started since writes", async () => {
    const before = await agentsRun({ resumedAt: STARTED + 1 });
    expect(before.outcome).toEqual(refused(403, "agent-stopped"));
    const since = await agentsRun({ resumedAt: STARTED - 1 });
    expect(since.outcome).toEqual(allowed);
  });

  it("finishes once the agent is retired, unless it was set going after, or cut off before", async () => {
    const none = grant({ repos: [] });
    const no = refused(403, "agent-stopped");
    const cut = { grant: none, stopped };
    const free = await agentsRun({ ...cut, retiredAt: STARTED + 1 });
    expect(free.outcome).toEqual(allowed);
    // What it saves while its session stops starts runs too.
    const after = await agentsRun({ ...cut, retiredAt: STARTED - 1 });
    expect(after.outcome).toEqual(no);
    const again = { resumedAt: STARTED + 1, retiredAt: STARTED + 2 };
    expect((await agentsRun({ ...cut, ...again })).outcome).toEqual(no);
  });

  it("goes on when a schedule started it after the agent retired, and stops when it was suspended first or revoked since", async () => {
    const by = { accountId: AGENT_ID, ownerId: AGENT_OWNER };
    const none = grant({ repos: [] });
    const decided = async (
      home: Partial<Reach.GrantAnswer>,
      event: string,
    ): Promise<unknown> =>
      (await decideJob(by, "contents:write", home, "can", event)).outcome;
    const no = refused(403, "agent-stopped");
    const retired = { grant: none, retiredAt: STARTED - 1 };
    expect(await decided(retired, "schedule")).toEqual(allowed);
    // Anything else it seems to set going after it retired writes nothing.
    for (const event of ["push", "workflow_dispatch", "issues"])
      expect(await decided(retired, event), event).toEqual(no);
    // Its home keeps no `retiredAt` for one suspended before it retired, and drops it on a revocation.
    expect(await decided({ grant: none, stopped }, "schedule")).toEqual(no);
    expect(await decided({ grant: none }, "schedule")).toEqual(no);
  });

  it("is left alone when a person started it, and refused when the agent's home isn't known", async () => {
    const write = "contents:write";
    const persons = await decideJob(
      { accountId: PERSON, ownerId: null },
      write,
      undefined,
    );
    expect(persons).toEqual({ outcome: allowed, role: 0, grants: [] });
    const unknown = await decideJob(
      { accountId: AGENT_ID, ownerId: null },
      write,
      undefined,
    );
    expect(unknown.outcome).toEqual(refused(403, "no-grant"));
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

  it("lets an admin through when admins aren't enforced, and a named account, reporting the bypass and what it skips", async () => {
    const skipped: (readonly string[])[] = [];
    const tell = (a: Answer) => {
      skipped.push(a.skipped);
    };
    const loose: Protection.Rule = { ...MIGRATED, enforceAdmins: false };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: admin,
        patterns: ["main"],
        rules: [loose],
        tell,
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
        tell,
      }),
    ).toEqual({ ok: true, role: "write", bypass: "refs/heads/main" });
    // A force push past the rule is the admin's alone, as on GitHub: the named bypass covers pull
    // requests only (rev-git's G-git-41).
    const force = { ...push("main"), force: true };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: force,
        reach: writer,
        patterns: ["main"],
        rules: [named],
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: force,
        reach: admin,
        patterns: ["main"],
        rules: [loose],
        tell,
      }),
    ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/main" });
    // A rule without a pull request requirement: an admin's force push past it is named too
    // (rev-authority).
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: force,
        reach: admin,
        patterns: ["main"],
        rules: [{ ...loose, reviews: null }],
        tell,
      }),
    ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/main" });
    // Written to the audit log with the move (audit-bypass.ts).
    expect(skipped).toEqual([
      ["pull_request"],
      ["pull_request"],
      ["pull_request", "non_fast_forward"],
      ["non_fast_forward"],
    ]);
  });

  it("lets a writer create a branch a rule covers, unless the rule refuses creating one; a change to it is held", async () => {
    const open: Protection.Rule = { ...MIGRATED, blockCreations: false };
    const ask = (rule: Protection.Rule, more: Params, who = PERSON) =>
      decide({
        claims: person(who),
        action: "contents:write",
        params: push("release/1", more),
        reach: who === PERSON ? writer : admin,
        patterns: ["release/*"],
        rules: [rule],
      });
    const no = refused(403, "forbidden");
    const create = { create: true };
    expect(await ask(open, create)).toEqual({
      ok: true,
      role: "write",
      bypass: null,
    });
    expect(await ask(open, {})).toEqual(no);
    expect(await ask(MIGRATED, create)).toEqual(no);
    // On its own, with nothing else asked of a change.
    const alone: Protection.Rule = { ...MIGRATED, reviews: null };
    expect(await ask(alone, create)).toEqual(no);
    expect(await ask(alone, {})).toMatchObject({ ok: true });
    // A locked branch isn't created either.
    expect(await ask({ ...open, lock: true }, create)).toEqual(no);
  });

  it("lets a bypass create a branch the rule refuses, named as that in the audit log", async () => {
    const skipped: (readonly string[])[] = [];
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("release/1", { create: true }),
        reach: writer,
        patterns: ["release/*"],
        rules: [{ ...MIGRATED, bypass: [PERSON] }],
        tell: (a) => {
          skipped.push(a.skipped);
        },
      }),
    ).toEqual({ ok: true, role: "write", bypass: "refs/heads/release/*" });
    expect(skipped).toEqual([["creation"]]);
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

  it("shows queued work (canStill) as done through the program it was armed through, and only then", async () => {
    const shown = async (armed: Partial<Acts.Credential>): Promise<unknown> => {
      const answers: Answer[] = [];
      const counted = await decideCounted(
        {
          claims: person(PERSON),
          action: "contents:read",
          reach: { role: "write" },
          armed,
          tell: (answer) => answers.push(answer),
        },
        "canStill",
      );
      const answer = answers[0];
      if (answer === undefined)
        throw new Error("it was refused: " + JSON.stringify(counted));
      const actor = Acts.actorOf(answer.act);
      return [
        answer.subject.via,
        answer.subject.viaApp,
        actor?.via ?? null,
        actor?.viaApp ?? null,
      ];
    };
    expect(await shown({ via: "deploys", viaApp: 4242 })).toEqual([
      "deploys",
      4242,
      "deploys",
      4242,
    ]);
    expect(await shown({})).toEqual([null, null, null, null]);
  });

  it("acts as an agent for queued work (canStill) as its grant stands now, within the credential it armed the work with", async () => {
    // A merge queue landing as the agent that enqueued: no seal now, only what its act recorded.
    const queued = (
      armed: Partial<Acts.Credential>,
      g = grant({ scopes: { contents: "write", issues: "write" } }),
      visibility: "public" | "private" = "public",
      action: Action = "contents:read",
      params: Params = {},
    ) =>
      decideCounted(
        {
          claims: agent(g, AGENT_OWNER, 1),
          action,
          params,
          // Its grant changed since it armed the work: what it says now is what counts.
          reach: { role: "write", grantVersion: 4 },
          armed,
        },
        "canStill",
        visibility,
      ).then((d) => d.outcome);
    const writes = (armed: Partial<Acts.Credential>, g?: Reach.AgentGrant) =>
      queued(armed, g, "private", "contents:write", push("topic"));
    expect(await queued({})).toMatchObject({ ok: true });
    expect(await writes({})).toMatchObject({ ok: true });
    // Narrowed since: its grant, read live, bounds it.
    expect(await queued({}, grant({ repos: [2] }), "private")).toEqual(
      refused(404, "not-found"),
    );
    expect(
      await writes({}, grant({ scopes: { contents: "read" } })),
    ).toMatchObject({ ok: false });
    // Widened since, it still does no more than the credential it armed the work with let it.
    expect(await writes({ scopes: { contents: "write" } })).toMatchObject({
      ok: true,
    });
    expect(await writes({ scopes: { contents: "read" } })).toMatchObject({
      ok: false,
    });
    expect(
      await writes({ refs: [["refs/heads/topic"], ["refs/heads/*"]] }),
    ).toMatchObject({ ok: true });
    expect(
      await writes({ refs: [["refs/heads/*"], ["refs/heads/agent/*"]] }),
    ).toMatchObject({ ok: false });
  });

  it("acts for an agent without a seal as its home has it now: stopped there, it writes nothing and still reads", async () => {
    // No seal carries a stop here, so the home's is the one that counts, on both of canStill's
    // paths: the owner's Tenant's answer, and the home asked alone where the floor is enough.
    const stop = { at: 1, by: "mona" };
    const acting = (
      action: Action,
      visibility: "public" | "private",
      stopped: Reach.AgentStop | null,
      params?: Params,
    ) =>
      decideCounted(
        {
          claims: agent(
            grant({ scopes: { contents: "write", issues: "write" } }),
            AGENT_OWNER,
            4,
          ),
          action,
          ...(params === undefined ? {} : { params }),
          reach: { role: "write", grantVersion: 4, stopped },
          home: { stopped },
        },
        "canStill",
        visibility,
      ).then((d) => d.outcome);
    for (const visibility of ["private", "public"] as const) {
      expect(
        await acting("contents:write", visibility, null, push("topic")),
      ).toMatchObject({ ok: true });
      expect(
        await acting("contents:write", visibility, stop, push("topic")),
      ).toEqual(refused(403, "agent-stopped"));
      expect(await acting("issues:write", visibility, stop)).toEqual(
        refused(403, "agent-stopped"),
      );
      // Asked with no ref, as a schedule asks before it runs: nothing names a ref after it.
      expect(await acting("contents:write", visibility, stop)).toEqual(
        refused(403, "agent-stopped"),
      );
      expect(await acting("contents:read", visibility, stop)).toMatchObject({
        ok: true,
      });
    }
    // Its role gone at the owner's, it's refused as it would be with a seal.
    expect(
      await decideCounted(
        {
          claims: agent(grant(), AGENT_OWNER, 4),
          action: "contents:write",
          params: push("topic"),
          reach: { role: null, grantVersion: 4 },
        },
        "canStill",
        "private",
      ).then((d) => d.outcome),
    ).toEqual(refused(404, "not-found"));
  });

  it("reads a session's guide from auth's queue as its agent starter, as the starter stands now (guideReaderOf)", async () => {
    // auth's claim acting for the starter by id says nothing of its owner: without the owner auth
    // records, every agent's start was refused (no-role, 2026-12-17).
    const read = (visibility: "public" | "private", g = grant()) =>
      decideCounted(
        {
          claims: agent(g, AGENT_OWNER, 4),
          action: "contents:read",
          reach: { role: "read", grantVersion: 4 },
        },
        "guide",
        visibility,
      ).then((d) => d.outcome);
    expect(await read("private")).toMatchObject({ ok: true });
    expect(await read("public")).toMatchObject({ ok: true });
    // Narrowed since it started the session: refused as queued work is.
    expect(await read("private", grant({ repos: [2] }))).toEqual(
      refused(404, "not-found"),
    );
  });

  it("refuses an agent whose owner isn't known, whose grant can't be read, however it arrives", async () => {
    // Its id says what it is; without the owner nothing says where its grant is.
    const claims: ClaimsPrincipal = {
      ...agent(),
      id: 2 ** 40 + 1,
      owner: null,
    };
    const c: Case = {
      claims,
      action: "contents:write",
      params: push("topic"),
      reach: writer,
    };
    for (const by of ["canStill", "can"] as const)
      expect((await decideCounted(c, by)).outcome).toEqual(
        refused(403, "no-grant"),
      );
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

  it("hides a private repository outside the grant and refuses a permission it lacks", async () => {
    const hidden = await decideCounted(
      {
        claims: agent(grant({ repos: [2] })),
        action: "contents:read",
        reach: { role: "read", grantVersion: 1 },
      },
      "can",
      "private",
    );
    expect(hidden.outcome).toEqual(refused(404, "not-found"));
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

describe("can: an agent its chain caps", () => {
  // product-head: one answer everywhere, and a refusal that names the cap.
  const capped = async (
    role: Reach.Role | null,
    cappedBy: Reach.CappedBy,
    repos: Reach.AgentGrant["repos"] = "all",
  ): Promise<{ outcome: Outcome; said: string }> => {
    let said = "";
    const { outcome } = await decideCounted(
      {
        claims: agent(grant({ repos })),
        action: "contents:write",
        params: push("topic"),
        reach: { role, inside: role !== null, grantVersion: 1, cappedBy },
        refusedSaying: (message) => {
          said = message;
        },
      },
      "can",
      "private",
    );
    return { outcome, said };
  };

  it("names who caps it when its role is too low", async () => {
    const { outcome, said } = await capped("read", {
      accountId: 9,
      login: "githost/sh-sysdog",
      role: "read",
    });
    expect(outcome).toEqual(refused(403, "forbidden"));
    expect(said).toContain(
      "needs the write role (you have read): builder-7 is capped by githost/sh-sysdog, who has only read here",
    );
  });

  it("names who caps it to nothing where its grant names the repository, and hides it otherwise", async () => {
    const sysdog = { accountId: 9, login: "githost/sh-sysdog", role: null };
    // A grant of every repository would let it probe for private names its chain can't see.
    expect((await capped(null, sysdog)).outcome).toEqual(
      refused(404, "not-found"),
    );
    expect((await capped(null, sysdog, [2])).outcome).toEqual(
      refused(404, "not-found"),
    );
    const { outcome, said } = await capped(null, sysdog, [1]);
    expect(outcome).toEqual(refused(403, "forbidden"));
    expect(said).toBe(
      "builder-7 is capped by githost/sh-sysdog, who has no role here (whoever gives githost/sh-sysdog a role here unblocks it)",
    );
  });
});

describe("can: who may act at all", () => {
  // An agent a person made counts as itself in a required review (Reach.RoleAnswer.countsAs), role
  // or none: so one nobody gave a role must never give a review, or a person's own agent could
  // approve for them.
  it("refuses a review by an agent that only reads a public repository", async () => {
    expect(
      await decide({ claims: agent(), action: "pulls:review" }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await decide({
        claims: agent(),
        action: "pulls:review",
        reach: { role: "write", inside: true, grantVersion: 1 },
      }),
    ).toMatchObject({ ok: true, role: "write" });
  });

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
  it("answers a gate that holds a path-limited writer to its folders, the hooks among them", async () => {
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
          inside: true,
          epoch: 1,
          refs: [],
          paths,
          countsAs: null,
          cappedBy: null,
          grantVersion: null,
          grant: null,
          stopped: null,
          teams: [],
        });
        const ports = (answer: Reach.RoleAnswer): Repo.Ports => ({
          beacon: NO_BEACON,
          crossRefs: NO_CROSS_REFS,
          projectFacts: NO_PROJECTS,
          webhooks: NO_WEBHOOKS,
          forks: unusedForks,
          jobs: NO_JOBS,
          planner: NO_PLANNER,
          tenant: {
            role: async () => answer,
            roles: () => Promise.reject(new Error("no roles batch here")),
            grant: () => Promise.reject(new Error("no grant reads here")),
            reserve: async () => ({ ok: true, reservationId: "r" }),
            chargeCi: () => Promise.resolve(),
            places: () => Promise.reject(new Error("no places here")),
            admitCi: () => Promise.resolve({ ok: true as const }),
            settle: async () => {},
            usage: () =>
              Promise.resolve({
                limits: { unlimited: true as const, plan: "none" },
                usage: {
                  storageBytes: 0,
                  reservedBytes: 0,
                  repoCount: 0,
                  ciSeconds: 0,
                  period: "",
                  engineSeconds: 0,
                },
                warnings: [],
              }),
            teamIds: async () => [],
            expandTeams: async () => ({ members: [], next: null }),
            approvers: () => Promise.resolve([]),
            owns: async () => false,
            issueTypes: async () => [],
            deliver: async (_t, b) => ({
              acked: b.events.at(-1)?.seq ?? 0,
              refused: [],
            }),
            removeStatus: () => Promise.resolve(),
            audit: () => Promise.resolve(),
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
            claimWiki: () => Promise.reject(new Error("unused")),
            settle: () => Promise.reject(new Error("unused")),
            wikiOf: async () => null,
            markDeleted: async () => {},
            restore: async () => {},
            release: async () => {},
            placeholders: () => Promise.resolve(new Map()),
            codeOwners: async () => ({ owner: null, ids: new Map() }),
            logins: async () => new Map(),
            move: async () => "moved" as const,
            ended: async () => new Set<number>(),
            siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
            askHearers: () =>
              Promise.resolve({ owner: null, saver: null, people: [] }),
            takenNames: async () => new Set<string>(),
            ids: async () => new Map<string, number>(),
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
          inside: limited.paths.check(["docs/a.md"], true).ok,
          outside: limited.paths.check(["src/a.ts"], true),
          capped: limited.paths.check(["docs/a.md"], false).ok,
          plain: plain.paths.limited,
          hooks: plain.paths.check([".githost/register.ts"], true).ok,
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
    // A mod is code in the repository: any writer's, as every other file is.
    expect(verdicts.plain).toBe(false);
    expect(verdicts.hooks).toBe(true);
  });
});

describe("can: a credential never sees less than a visitor with none", () => {
  const token = (over: Partial<ClaimsToken> = {}): ClaimsToken => ({
    id: "t1",
    scopes: { contents: "write", issues: "write", administration: "write" },
    repos: [2],
    refs: null,
    paths: null,
    expiresAt: null,
    agentsOrg: null,
    ...over,
  });
  const job = (
    over: Partial<Extract<Claims, { kind: "job" }>> = {},
  ): Claims => ({
    kind: "job",
    repoId: 2,
    run: 1,
    job: 1,
    attempt: 1,
    perms: { contents: "write" },
    ...over,
  });
  const admin: Partial<Reach.RoleAnswer> = {
    role: "admin",
    inside: true,
    grantVersion: 1,
  };
  /** Every credential that leaves repository 1 out, the owner's own among them. */
  const outside: readonly (readonly [string, Claims])[] = [
    ["the owner's token", person(OWNER, token())],
    ["an admin's token", person(PERSON, token())],
    ["an agent's grant", agent(grant({ repos: [2] }))],
    ["another repository's job", job()],
  ];
  /** can()'s whole answer, or the refusal. */
  async function answerOf(
    claims: Claims | undefined,
    action: Action,
    visibility: "public" | "private" | "internal" = "public",
  ): Promise<Answer | Outcome> {
    let told: Answer | undefined;
    const { outcome } = await decideCounted(
      {
        claims,
        action,
        // Granted admin, so inside.
        reach: { ...admin, inside: true },
        tell: (a) => {
          told = a;
        },
      },
      "can",
      visibility,
    );
    return told ?? outcome;
  }
  const facts = (a: Answer | Outcome) =>
    "subject" in a
      ? {
          subject: a.subject,
          role: a.role,
          inside: a.inside,
          pushes: a.pushes,
          bypass: a.bypass,
        }
      : a;

  it("reads a public repository it leaves out exactly as a visitor, whoever is behind it", async () => {
    for (const action of [
      "metadata:read",
      "contents:read",
      "issues:read",
    ] as const) {
      const visitor = await answerOf(undefined, action);
      expect(facts(visitor)).toMatchObject({
        subject: { accountId: null, kind: "anonymous" },
        role: "read",
        inside: false,
        pushes: false,
      });
      for (const [who, claims] of outside) {
        const a = await answerOf(claims, action);
        expect(facts(a), who + " " + action).toEqual(facts(visitor));
        expect(a, who).toMatchObject({ visitor: true });
      }
    }
  });

  it("refuses it every write, and every read a visitor wouldn't get, as forbidden: never a 401", async () => {
    for (const action of [
      "contents:write",
      "issues:write",
      "pulls:write",
      "members:admin",
      "hooks:admin",
      "secrets:write",
    ] as const)
      for (const [who, claims] of outside)
        expect(await answerOf(claims, action), who + " " + action).toEqual(
          refused(403, "forbidden"),
        );
  });

  it("hides a private or internal repository it leaves out, as before", async () => {
    for (const visibility of ["private", "internal"] as const)
      for (const [who, claims] of outside)
        for (const action of ["contents:read", "contents:write"] as const)
          expect(
            await answerOf(claims, action, visibility),
            [who, visibility, action].join(" "),
          ).toEqual(refused(404, "not-found"));
  });

  it("reads as a visitor what a listed public repository's token or grant has no permission for; a private one's is refused", async () => {
    const listed: readonly (readonly [string, Claims])[] = [
      [
        "a token",
        person(OWNER, token({ repos: [1], scopes: { contents: "read" } })),
      ],
      ["a grant", agent(grant({ repos: [1], scopes: { contents: "read" } }))],
    ];
    for (const [who, claims] of listed) {
      expect(facts(await answerOf(claims, "issues:read")), who).toEqual(
        facts(await answerOf(undefined, "issues:read")),
      );
      expect(await answerOf(claims, "issues:write"), who).toEqual(
        refused(403, "forbidden"),
      );
      expect(await answerOf(claims, "issues:read", "private"), who).toEqual(
        refused(403, "forbidden"),
      );
      // What it does have is still the caller's own.
      const own = await answerOf(claims, "contents:read");
      expect(own, who).toMatchObject({ role: "admin", inside: true });
      expect(own, who).not.toHaveProperty("visitor");
    }
  });

  it("still refuses a stale, expired or missing grant, and an ended job in its own repository", async () => {
    const at = async (claims: Claims, reach: Partial<Reach.RoleAnswer>) =>
      decide({ claims, action: "contents:read", reach });
    const away = { repos: [2] };
    expect(await at(agent(grant(away)), { grantVersion: 2 })).toEqual(
      refused(401, "grant-stale"),
    );
    expect(
      await at(agent(grant({ ...away, expiresAt: 1 })), { grantVersion: 1 }),
    ).toEqual(refused(401, "grant-expired"));
    const lost = await decideCounted(
      { claims: agent(), action: "contents:read" },
      "allows",
    );
    expect(lost.outcome).toEqual(refused(403, "no-grant"));
    expect(await at(job({ repoId: 1, perms: {} }), {})).toEqual(
      refused(404, "not-found"),
    );
  });
});

describe("allows(): a public repository's reads don't pass through its owner's Tenant", () => {
  const ok = { ok: true, role: "allowed", bypass: null };
  it("a signed-in stranger's read asks no Tenant; can() still asks the owner's for the role", async () => {
    const gate = await decideCounted(
      { claims: person(PERSON), action: "contents:read" },
      "allows",
    );
    expect(gate).toEqual({ outcome: ok, role: 0, grants: [] });
    const exact = await decideCounted(
      { claims: person(PERSON), action: "contents:read", reach: writer },
      "can",
    );
    expect(exact).toEqual({
      outcome: { ok: true, role: "write", bypass: null },
      role: 1,
      grants: [],
    });
  });

  it("an agent's read asks only its own home for its grant: one call, never the owner's Tenant", async () => {
    const r = await decideCounted(
      {
        claims: agent(grant({ scopes: { contents: "read" } })),
        action: "contents:read",
        reach: { grantVersion: 1 },
      },
      "allows",
    );
    expect(r).toEqual({ outcome: ok, role: 0, grants: [AGENT_OWNER] });
  });

  it("the agent's grant still bounds it there: stale or missing; outside its repos or scopes it reads as a visitor", async () => {
    const stale = await decideCounted(
      {
        claims: agent(grant()),
        action: "contents:read",
        reach: { grantVersion: 2 },
      },
      "allows",
    );
    expect(stale.outcome).toEqual(refused(401, "grant-stale"));
    const none = await decideCounted(
      { claims: agent(), action: "contents:read" },
      "allows",
    );
    expect(none.outcome).toEqual(refused(403, "no-grant"));
    const elsewhere = await decideCounted(
      {
        claims: agent(grant({ repos: [999] })),
        action: "contents:read",
        reach: { grantVersion: 1 },
      },
      "allows",
    );
    expect(elsewhere).toEqual({ outcome: ok, role: 0, grants: [AGENT_OWNER] });
    const unscoped = await decideCounted(
      {
        claims: agent(grant({ scopes: { issues: "read" } })),
        action: "contents:read",
        reach: { grantVersion: 1 },
      },
      "allows",
    );
    expect(unscoped).toEqual({ outcome: ok, role: 0, grants: [AGENT_OWNER] });
  });

  it("what the floor doesn't give still asks the owner's Tenant: a write, and any private read", async () => {
    const write = await decideCounted(
      { claims: person(PERSON), action: "contents:write", reach: writer },
      "allows",
    );
    expect([write.outcome.ok, write.role]).toEqual([true, 1]);
    const hidden = await decideCounted(
      { claims: person(PERSON), action: "contents:read" },
      "allows",
      "private",
    );
    expect([hidden.outcome, hidden.role]).toEqual([
      refused(404, "not-found"),
      1,
    ]);
  });
});

describe("can(): the owner's Tenant's answer is held for a minute for reads, never for writes", () => {
  it("a member's reads ask once; each write asks; a read after a write uses the write's answer", async () => {
    const r = await decideCounted(
      { claims: person(PERSON), action: "contents:read", reach: writer },
      "can",
      "private",
      [
        "contents:read",
        "pulls:read",
        "contents:write",
        "contents:write",
        "issues:read",
      ],
    );
    expect(r.outcome).toEqual({ ok: true, role: "write", bypass: null });
    // read (asks), read, read (held), write (asks), write (asks), read (held: the last write's).
    expect(r.role).toBe(3);
  });

  it("a refusal isn't held: each read of someone with no role asks, so one just granted reads at once", async () => {
    const r = await decideCounted(
      { claims: person(PERSON), action: "contents:read" },
      "can",
      "private",
      ["contents:read", "pulls:read"],
    );
    expect(r.outcome).toEqual(refused(404, "not-found"));
    // read (asks: no role), read (asks again), read (asks again).
    expect(r.role).toBe(3);
  });

  it("no role is held on a public repository, where everyone reads: its signed-in readers ask once", async () => {
    const r = await decideCounted(
      { claims: person(PERSON), action: "contents:read" },
      "can",
      "public",
      ["contents:read", "pulls:read"],
    );
    expect(r.outcome).toEqual({ ok: true, role: "read", bypass: null });
    expect(r.role).toBe(1);
  });

  it("an agent's reads are held too, while its seal names no newer grant than the answer", async () => {
    const r = await decideCounted(
      {
        claims: agent(grant({ scopes: { contents: "read" } })),
        action: "contents:read",
        reach: { ...writer, grantVersion: 1 },
      },
      "can",
      "private",
      ["contents:read"],
    );
    expect([r.outcome.ok, r.role]).toEqual([true, 1]);
    const newer = await decideCounted(
      {
        claims: agent(grant({ scopes: { contents: "read" } }), AGENT_OWNER, 2),
        action: "contents:read",
        reach: { ...writer, grantVersion: 1 },
      },
      "can",
      "private",
      ["contents:read"],
    );
    // The seal names version 2, the answer 1: each read asks again.
    expect(newer.role).toBe(2);
  });
});

describe("an archived repository", () => {
  it("is read-only to everyone, its admins too, in GitHub's words; its settings stay an admin's", async () => {
    const archive = (sql: SqlStorage): Claims => {
      sql.exec(
        "UPDATE repo SET settings = json_set(settings, '$.archived', json('true'))",
      );
      return person(OWNER);
    };
    const said: string[] = [];
    const as = (action: Action, params: Params = {}) =>
      decide({
        claims: person(OWNER),
        action,
        params,
        reach: { role: "admin" },
        seed: archive,
        refusedSaying: (m) => said.push(m),
      });
    for (const action of [
      "issues:write",
      "issues:triage",
      "pulls:write",
      "pulls:review",
      "pulls:merge",
      "actions:write",
    ] as const)
      expect(await as(action)).toEqual(refused(403, "forbidden"));
    expect(await as("contents:write", push("refs/heads/main"))).toEqual(
      refused(403, "forbidden"),
    );
    expect(new Set(said)).toEqual(
      new Set(["Repository was archived so is read-only."]),
    );
    expect(await as("contents:read")).toMatchObject({ ok: true });
    expect(await as("issues:read")).toMatchObject({ ok: true });
    // Unarchiving is a setting: an admin still may.
    expect(await as("settings:write")).toMatchObject({ ok: true });
  });
});

describe("can: a wiki (program#395)", () => {
  it("decides as for its parent: the Tenant ranks the parent's row, and tells the wiki", async () => {
    const r = await decideCounted(
      {
        claims: person(PERSON),
        action: "contents:write",
        reach: writer,
        wikiOf: 1,
      },
      "can",
      "private",
    );
    expect(r.outcome).toEqual({ ok: true, role: "write", bypass: null });
    expect(asked).toEqual([{ repoId: 1, asker: 2 }]);
  });

  it("lets a grant that names the parent reach its wiki, and one that names only the wiki not", async () => {
    const parent = await decideCounted(
      {
        claims: agent(grant({ repos: [1] })),
        action: "contents:write",
        reach: writer,
        wikiOf: 1,
      },
      "can",
      "private",
    );
    expect(parent.outcome).toMatchObject({ ok: true, role: "write" });
    const wikiOnly = await decideCounted(
      {
        claims: agent(grant({ repos: [2] })),
        action: "contents:read",
        reach: writer,
        wikiOf: 1,
      },
      "can",
      "private",
    );
    expect(wikiOnly.outcome).toMatchObject({ ok: false, status: 404 });
  });

  it("is read by anyone when its parent is public, without asking the Tenant", async () => {
    const r = await decideCounted(
      { claims: undefined, action: "contents:read", wikiOf: 1 },
      "can",
      "public",
    );
    expect(r.outcome).toMatchObject({ ok: true, role: "read" });
    expect(asked).toEqual([]);
  });

  it("is gone from view, to its writers too, while its parent has its wiki turned off (has_wiki)", async () => {
    const off = (sql: SqlStorage): Claims => {
      sql.exec(
        "UPDATE repo SET settings = json_set(settings, '$.hasWiki', json('false'))",
      );
      return person(PERSON);
    };
    for (const action of ["contents:read", "contents:write"] as const) {
      const r = await decideCounted(
        {
          claims: person(PERSON),
          action,
          reach: writer,
          wikiOf: 1,
          seed: off,
        },
        "can",
        "public",
      );
      expect(r.outcome).toMatchObject({ ok: false, status: 404 });
    }
  });
});
