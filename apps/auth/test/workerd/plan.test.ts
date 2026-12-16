// The plan aspect beyond its fixtures: a payer's limits reach its Tenant on construction and on a
// change, acked before PUT /plan answers; the usage view reads the Tenant's counters; and the
// agents limit is kept here. The pool's PLANS (vitest.config.ts) is "free" (CI 2000 minutes, 1 GB,
// 10 agents) by default, and "team", the operator's own, with no limits.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  stubOf,
} from "./replay.ts";

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

const agentStub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

/** `method path` at `stub`, as `as` on a session seal. */
async function call(
  stub: ReturnType<typeof agentStub>,
  as: FixtureAccount,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stub.fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal(as, "session")),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** The `account/plan` facts `accountId`'s own Tenant was delivered, in order. */
async function planFacts(accountId: number): Promise<unknown[]> {
  const sent = await sentTo(env.TenantDomain, "t" + String(accountId));
  return sent
    .filter((s) => s.path === "/replication/deliver")
    .flatMap((s) => {
      const events: unknown = field(s.body, "events");
      if (!Array.isArray(events)) return [];
      const list: unknown[] = events;
      return list;
    })
    .filter((e: unknown) => field(e, "type") === "account/plan")
    .map((e: unknown) => field(e, "limits"));
}

async function onTenant(
  accountId: number,
  key: string,
  value: unknown,
): Promise<void> {
  await runInDurableObject(
    env.TenantDomain.getByName("t" + String(accountId)),
    async (_instance, state) => {
      await state.storage.put(key, value);
    },
  );
}

const FREE = {
  unlimited: false,
  plan: "free",
  label: "Free",
  account: "mona",
  page: env.PUBLIC_ORIGIN + "/settings/billing",
  grace: 1.1,
  storageBytes: 1e9,
  repoCount: Number.MAX_SAFE_INTEGER,
  ciSeconds: 2000 * 60,
};

describe("a payer's plan", () => {
  it("reaches its Tenant when it's made, and again, acked, when an administrator changes it", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect(await planFacts(ACCOUNTS.person)).toEqual([FREE]);

    // The person can't; an administrator can, and the Tenant has the new limits when it answers.
    expect(
      (
        await call(stubOf("person"), "person", "PUT", "/plan", {
          plan: "team",
          source: "admin",
          reason: null,
        })
      ).status,
    ).toBe(403);
    const set = await call(stubOf("person"), "admin", "PUT", "/plan", {
      plan: "team",
      source: "admin",
      reason: "dogfood",
    });
    expect(set).toEqual({ status: 200, body: { plan: "team" } });
    expect(await planFacts(ACCOUNTS.person)).toEqual([
      FREE,
      { unlimited: true, plan: "team" },
    ]);
    // Setting the plan in force sends nothing.
    await call(stubOf("person"), "admin", "PUT", "/plan", {
      plan: "team",
      source: "admin",
      reason: null,
    });
    expect((await planFacts(ACCOUNTS.person)).length).toBe(2);

    // An unknown plan, and an agent (its owner pays), are refused.
    expect((await construct("agent")).status).toBe(201);
    expect(
      (
        await call(stubOf("person"), "admin", "PUT", "/plan", {
          plan: "gold",
          source: "admin",
          reason: null,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(stubOf("agent"), "admin", "PUT", "/plan", {
          plan: "team",
          source: "admin",
          reason: null,
        })
      ).status,
    ).toBe(422);
  });

  it("answers 503 when its Tenant hasn't the limits yet, and the plan is set", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    await onTenant(ACCOUNTS.person, "deliverFails", true);
    const set = await call(stubOf("person"), "admin", "PUT", "/plan", {
      plan: "team",
      source: "admin",
      reason: null,
    });
    expect(set.status).toBe(503);
    const usage = await call(stubOf("person"), "admin", "GET", "/plan/usage");
    expect(field(usage.body, "plan", "name")).toBe("team");
  });
});

describe("usage against the plan", () => {
  it("is the Tenant's counters with the plan's numbers, to the payer, its agents and administrators", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const period = new Date().toISOString().slice(0, 7);
    await onTenant(ACCOUNTS.person, "usage", {
      storageBytes: 9e8,
      reservedBytes: 0,
      repoCount: 3,
      ciSeconds: 61,
      period,
      engineSeconds: 600,
    });
    const own = await call(stubOf("person"), "person", "GET", "/plan/usage");
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({
      accountId: ACCOUNTS.person,
      plan: { name: "free", label: "Free", price: null },
      period,
      ciMinutes: { used: 2, included: 2000, refusedAt: 2200 },
      storage: { bytes: 9e8, included: 1e9, refusedAt: 1.1e9 },
      repositories: { included: null },
      agents: { count: 1, included: 10 },
      engineMinutes: null,
      assignment: null,
    });
    const warnings = field(own.body, "warnings");
    expect(Array.isArray(warnings) ? warnings.length : 0).toBe(1);
    expect(field(Array.isArray(warnings) ? warnings[0] : null, "code")).toBe(
      "storage_warning",
    );

    // Its agent reads its payer's; an administrator reads the operator's fields too.
    expect((await construct("agent")).status).toBe(201);
    const agents = await call(stubOf("agent"), "agent", "GET", "/plan/usage");
    expect(agents.status).toBe(200);
    expect(field(agents.body, "accountId")).toBe(ACCOUNTS.person);
    const admin = await call(stubOf("person"), "admin", "GET", "/plan/usage");
    expect(field(admin.body, "engineMinutes")).toBe(10);

    // Someone else is refused.
    expect((await construct("stranger")).status).toBe(201);
    expect(
      (await call(stubOf("person"), "stranger", "GET", "/plan/usage")).status,
    ).toBe(403);
  });

  it("is an organization's members' to read", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    expect(
      (await call(stubOf("org"), "person", "GET", "/plan/usage")).status,
    ).toBe(200);
    expect(
      (await call(stubOf("org"), "stranger", "GET", "/plan/usage")).status,
    ).toBe(403);
    // A site administrator who's also a member gets the operator's fields, as one who isn't does.
    await onTenant(ACCOUNTS.org, "members", [ACCOUNTS.admin]);
    await call(stubOf("org"), "admin", "PUT", "/plan", {
      plan: "team",
      source: "admin",
      reason: "ours",
    });
    const admin = await call(stubOf("org"), "admin", "GET", "/plan/usage");
    expect(field(field(admin.body, "assignment"), "reason")).toBe("ours");
    const member = await call(stubOf("org"), "person", "GET", "/plan/usage");
    expect(field(member.body, "assignment")).toBeNull();
  });
});

describe("the agents limit", () => {
  it("refuses an agent past the plan's number, and lifts with a plan that sets none", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const make = (name: string) =>
      call(stubOf("person"), "person", "POST", "/agents", {
        name,
        displayName: null,
        budget: null,
        grant: null,
      });
    // The world's agent is the first of ten.
    for (let i = 1; i < 10; i++)
      expect((await make("a" + String(i))).status).toBe(201);
    const refused = await make("a10");
    expect(refused.status).toBe(403);
    expect(field(refused.body, "type")).toBe("agents_limit");
    expect(field(refused.body, "planLimit")).toEqual({
      code: "agents_limit",
      account: "mona",
      plan: "free",
      used: 10,
      included: 10,
      refusedAt: 10,
      page: FREE.page,
    });
    await call(stubOf("person"), "admin", "PUT", "/plan", {
      plan: "team",
      source: "admin",
      reason: null,
    });
    expect((await make("a10")).status).toBe(201);
  });
});
