// RepoService's create, end to end in the Workers runtime: the claim in the directory D1, the
// payer's reservation (a fake Tenant port), the RepoDomain's construction, and the row settled. The
// slot's settle is construction's queued message, run here by draining the Domain's queue.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type { Created } from "../src/repo/repo.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Tenant from "../src/repo/tenant-port.ts";
import type * as Usage from "../src/tenant/usage/usage.ts";
import { handleRepoService } from "../src/service.ts";
import { HttpError } from "@githost/lib/http-error";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const PERSON = 4201;
const OTHER = 4202;

function user(id: number, login: string): Principal {
  return {
    kind: "user",
    id,
    login,
    owner: null,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
}

/** The payer's Tenant as create and the Domain see it: what was reserved and settled. */
interface FakeTenant {
  readonly port: Tenant.Port;
  readonly reserves: { tenantId: number; body: Usage.ReserveBody }[];
  readonly settles: Usage.SettleBody[];
  overLimit: boolean;
  /** Tenants that let another account create under them (an org its members create in). */
  readonly openTo: Set<number>;
}

function fakeTenant(): FakeTenant {
  const reserves: FakeTenant["reserves"] = [];
  const settles: Usage.SettleBody[] = [];
  const t: FakeTenant = {
    reserves,
    settles,
    overLimit: false,
    openTo: new Set(),
    port: {
      role: () => Promise.reject(new Error("create asks no role")),
      roles: () => Promise.reject(new Error("no roles batch here")),
      grant: () => Promise.reject(new Error("no grant reads here")),
      reserve: async (tenantId, body) => {
        reserves.push({ tenantId, body });
        // As the Tenant's reserve does: a creator other than the owner, only where it may.
        if (body.creator !== undefined && !t.openTo.has(tenantId))
          throw new HttpError({
            status: 403,
            type: "forbidden",
            message: "You can't create repositories under this account",
          });
        return t.overLimit
          ? { ok: false, reason: "over-limit", message: "acme is at its limit" }
          : { ok: true, reservationId: "res-" + String(body.repoId) };
      },
      chargeCi: () => Promise.resolve(),
      places: () => Promise.reject(new Error("no places here")),
      admitCi: () => Promise.resolve({ ok: true as const }),
      settle: async (_t, s) => {
        settles.push(s);
      },
      deliver: async (_t, b) => ({
        acked: b.events.at(-1)?.seq ?? 0,
        refused: [],
      }),
      removeStatus: () => Promise.resolve(),
      audit: () => Promise.resolve(),
      unlist: async () => {},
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
    },
  };
  return t;
}

/** api's acceptance claim (the battery's administrator), for no one. */
function acceptanceClaim(): Promise<string> {
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "acceptance", anonymous: true },
  });
}

/** api's create claim on `who`'s seal. */
async function createClaim(who: Principal): Promise<string> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: who,
  });
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "create", on: seal },
  });
}

async function create(
  claim: string,
  body: unknown,
  tenant: FakeTenant,
): Promise<{ status: number; body: unknown }> {
  const res = await handleRepoService(
    new Request("https://repo/repos", {
      method: "POST",
      headers: {
        authorization: "Bearer " + claim,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env,
    { tenant: tenant.port },
  );
  return { status: res.status, body: await res.json() };
}

function domain(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

/** Run the Domain's queue now with `tenant` as its port, scheduled messages too. */
async function drain(repoId: number, tenant: FakeTenant): Promise<void> {
  await runInDurableObject(
    domain(repoId),
    async (instance: RepoDomain, state: DurableObjectState) => {
      // The context the construction made carries the Worker's ports: rebuilt with the fake's.
      const ports = instance.portsOf();
      instance.ports = { ...ports, tenant: tenant.port };
      instance.context = undefined;
      state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      await instance.alarm();
    },
  );
}

async function row(
  ownerId: number,
  name: string,
): Promise<{ id: number; state: string; tenant: number | null } | null> {
  return env.directory
    .prepare(
      "SELECT r.id, r.state, t.tenant FROM repos r LEFT JOIN repo_tenants t ON t.id = r.id WHERE r.owner_id = ? AND r.name_lc = ?",
    )
    .bind(ownerId, name.toLowerCase())
    .first();
}

const isCreated = (v: unknown): v is Created =>
  typeof v === "object" && v !== null && "repoId" in v;

describe("POST /repos", () => {
  it("makes one under any owner for a site administrator's restore, whom the owner's Tenant isn't asked about", async () => {
    await applyDirectory(env.directory);
    await addAccount(env.directory, { id: 4203, login: "restored" });
    const tenant = fakeTenant();
    const claim = () =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose: "admin", for: OTHER },
      });
    const body = { owner: { id: 4203 }, name: "notes", visibility: "private" };
    const res = await create(await claim(), body, tenant);
    expect(res.status).toBe(201);
    if (!isCreated(res.body)) throw new Error("not a create's answer");
    const { repoId } = res.body;
    expect(await row(4203, "notes")).toMatchObject({
      id: repoId,
      state: "ready",
    });
    // Its owner can see who made it, and why.
    expect(
      await runInDurableObject(
        domain(repoId),
        (_: RepoDomain, state: DurableObjectState) => {
          const e = state.storage.sql
            .exec<{ actor_id: number | null; payload: string }>(
              "SELECT actor_id, payload FROM repo_events WHERE type = 'repo.created'",
            )
            .one();
          const payload: unknown = JSON.parse(e.payload);
          return { actor: e.actor_id, payload };
        },
      ),
    ).toMatchObject({ actor: OTHER, payload: { restore: true } });
    // No creator to judge, and no maker given a role: it's the owner's.
    expect(tenant.reserves.map((r) => r.body)).toEqual([
      { repoId, bytes: 0, use: "push", repo: true },
    ]);
    expect((await create(await claim(), body, tenant)).status).toBe(422);
  });

  it("creates under the acceptance org: claimed, reserved, constructed, settled, its slot counted", async () => {
    await applyDirectory(env.directory);
    const tenant = fakeTenant();
    const res = await create(
      await acceptanceClaim(),
      { owner: { id: 1 }, name: "battery-one", visibility: "private" },
      tenant,
    );
    expect(res.status).toBe(201);
    if (!isCreated(res.body)) throw new Error("not a create's answer");
    const { repoId } = res.body;
    expect(res.body).toEqual({
      repoId,
      name: "battery-one",
      owner: { id: 1 },
    });
    expect(await row(1, "battery-one")).toEqual({
      id: repoId,
      state: "ready",
      tenant: 1,
    });
    expect(tenant.reserves).toEqual([
      { tenantId: 1, body: { repoId, bytes: 0, use: "push", repo: true } },
    ]);
    const made = await runInDurableObject(
      domain(repoId),
      (_: RepoDomain, state: DurableObjectState) =>
        RepoSql.select(state.storage.sql),
    );
    expect(made?.name).toBe("battery-one");
    expect(made?.visibility).toBe("private");
    expect(made?.tenantId).toBe(1);

    await drain(repoId, tenant);
    expect(tenant.settles).toEqual([
      {
        repoId,
        id: "create:" + String(repoId),
        reservationId: "res-" + String(repoId),
        bytes: 0,
        repos: 1,
      },
    ]);
  });

  it("creates under the caller's own account, under an org that lets them, and refuses another's", async () => {
    await addAccount(env.directory, { id: PERSON, login: "maker" });
    await addAccount(env.directory, { id: OTHER, login: "someone" });
    const tenant = fakeTenant();
    const claim = await createClaim(user(PERSON, "maker"));
    const own = await create(
      claim,
      { owner: { id: PERSON }, name: "mine" },
      tenant,
    );
    expect(own.status).toBe(201);
    expect(await row(PERSON, "mine")).toMatchObject({
      state: "ready",
      tenant: PERSON,
    });

    const theirs = await create(
      claim,
      { owner: { id: OTHER }, name: "theirs" },
      tenant,
    );
    expect(theirs.status).toBe(403);
    // The claim on the name is released when the owner's Tenant refuses.
    expect(await row(OTHER, "theirs")).toBeNull();
    expect(tenant.reserves.map((r) => r.body.creator)).toEqual([
      undefined,
      PERSON,
    ]);

    // The same account, once its Tenant lets the caller create there (an org they're a member of).
    tenant.openTo.add(OTHER);
    const inOrg = await create(
      claim,
      { owner: { id: OTHER }, name: "shared" },
      tenant,
    );
    expect(inOrg.status).toBe(201);
    expect(await row(OTHER, "shared")).toMatchObject({ state: "ready" });
  });

  it("creates an owned agent's repository in its owner's account, and nowhere else it isn't let", async () => {
    await addAccount(env.directory, { id: PERSON, login: "maker" });
    await addAccount(env.directory, { id: OTHER, login: "someone" });
    const tenant = fakeTenant();
    const agent: Principal = {
      ...user(2 ** 40 + 4201, "maker/scout"),
      kind: "agent",
      owner: PERSON,
      chain: [PERSON],
      grantVersion: 0,
    };
    const claim = await createClaim(agent);
    const home = await create(
      claim,
      { owner: { id: PERSON }, name: "scouted" },
      tenant,
    );
    expect(home.status).toBe(201);
    expect(await row(PERSON, "scouted")).toMatchObject({ state: "ready" });
    // Its Tenant hears who made it, and the whole chain above, up to the person.
    if (!isCreated(home.body)) throw new Error("not a create's answer");
    const { repoId } = home.body;
    const told = await runInDurableObject(domain(repoId), (d: RepoDomain) => {
      const context = d.initContext();
      return context === undefined
        ? []
        : ReplicationOps.pending(context).map((r): unknown =>
            JSON.parse(r.event),
          );
    });
    expect(told).toContainEqual(
      expect.objectContaining({
        type: "repo/made",
        makers: [2 ** 40 + 4201, PERSON],
      }),
    );
    // Its audit log begins with who made it, whose it is and who could see it, in the same act the
    // makers' roles are given in.
    const [first] = await runInDurableObject(
      domain(repoId),
      (_: RepoDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 10),
    );
    expect(first?.entry).toMatchObject({
      by: { kind: "agent", id: 2 ** 40 + 4201, owner: PERSON },
      what: "repository",
      before: null,
      after: { state: "live", visibility: "public", ownerId: PERSON },
    });
    const made = told.find(
      (e) => Reflect.get(Object(e), "type") === "repo/made",
    );
    expect(Reflect.get(Object(Reflect.get(Object(made), "cause")), "act")).toBe(
      first?.entry.act,
    );
    const theirs = await create(
      claim,
      { owner: { id: OTHER }, name: "theirs" },
      tenant,
    );
    expect(theirs.status).toBe(403);
    expect(tenant.reserves.map((r) => r.body.creator)).toEqual([
      undefined,
      2 ** 40 + 4201,
    ]);
  });

  it("refuses a taken name with 422, and one a deleted repository holds with 409 and its window", async () => {
    await addAccount(env.directory, { id: 4203, login: "taker" });
    const tenant = fakeTenant();
    const claim = await acceptanceClaim();
    expect(
      (await create(claim, { owner: { id: 4203 }, name: "dup" }, tenant))
        .status,
    ).toBe(201);
    const again = await create(
      claim,
      { owner: { id: 4203 }, name: "DUP" },
      tenant,
    );
    expect(again.status).toBe(422);
    // GitHub's answer, which a fork into a taken name gives too (docs/api/releases.md).
    expect(Reflect.get(Object(again.body), "message")).toBe(
      "Repository creation failed.",
    );
    expect(Reflect.get(Object(again.body), "errors")).toEqual([
      {
        resource: "Repository",
        field: "name",
        code: "custom",
        message: "name already exists on this account",
      },
    ]);

    const deletedAt = Date.UTC(2026, 11, 1);
    await env.directory
      .prepare(
        "INSERT INTO repos (owner_id, name, name_lc, created_at, state, at) VALUES (?, 'gone', 'gone', 1, 'deleted', ?)",
      )
      .bind(4203, deletedAt)
      .run();
    const held = await create(
      claim,
      { owner: { id: 4203 }, name: "gone" },
      tenant,
    );
    expect(held.status).toBe(409);
    expect(held.body).toMatchObject({ type: "restorable" });
    const until =
      typeof held.body === "object" &&
      held.body !== null &&
      "restorable_until" in held.body
        ? held.body.restorable_until
        : undefined;
    expect(typeof until).toBe("string");
    expect(Date.parse(String(until))).toBeGreaterThan(deletedAt);
    expect(tenant.reserves).toHaveLength(1);
  });

  it("releases the claim when the payer is over its limit", async () => {
    await addAccount(env.directory, { id: 4204, login: "full" });
    const tenant = fakeTenant();
    tenant.overLimit = true;
    const res = await create(
      await acceptanceClaim(),
      { owner: { id: 4204 }, name: "one-more" },
      tenant,
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ type: "over-limit" });
    expect(await row(4204, "one-more")).toBeNull();
  });

  it("refuses a bad name, a long description, a missing owner, and another Worker's claim", async () => {
    await applyDirectory(env.directory);
    const tenant = fakeTenant();
    const claim = await acceptanceClaim();
    // As main: no slash, no leading dot (so not `.` or `..`), no `.git` suffix, which git URLs strip.
    for (const name of ["no/slash", ".", "..", ".hidden", "foo.git", "Foo.GIT"])
      expect(
        (await create(claim, { owner: { id: 1 }, name }, tenant)).status,
        name,
      ).toBe(422);
    // GitHub's bound on a description: 350 characters, not bytes, then 422.
    expect(
      (
        await create(
          claim,
          { owner: { id: 1 }, name: "x", description: "é".repeat(351) },
          tenant,
        )
      ).status,
    ).toBe(422);
    expect(
      (await create(claim, { owner: { id: 999_999 }, name: "x" }, tenant))
        .status,
    ).toBe(404);
    expect((await create(claim, { owner: 1, name: "x" }, tenant)).status).toBe(
      400,
    );
    const git = await testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: { kind: "service", purpose: "push", anonymous: true },
    });
    expect(
      (await create(git, { owner: { id: 1 }, name: "x" }, tenant)).status,
    ).toBe(403);
    expect(tenant.reserves).toHaveLength(0);
  });
});
