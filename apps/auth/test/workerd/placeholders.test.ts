// A placeholder agent (POST /agents/placeholders, rev-auth's conditions for product-head's import):
// an identity from before githost, made an agent of its organization already retired, so history
// can name it. An owner makes one, or an org agent with agents: write; never anyone else. A real
// agent's name, live or retired, is 409 naming it; a placeholder there already is answered again.
// It holds the empty grant and no credential, and every path that could revive or empower it
// refuses it.
import { env, runInDurableObject } from "cloudflare:test";
import { reads } from "@githost/directory/d1";
import { placeholdersByNames } from "@githost/directory/read";
import * as AuditSql from "@githost/lib/audit-sql";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Agents from "../../src/agents/agents.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  serviceSeal,
  setMembers,
} from "./replay.ts";

/** agents: write, contents write in repository 501. */
const DEPUTY: Agents.Grant = {
  scopes: { contents: "write", agents: "write" },
  repos: [501],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};

/** In 2025: before githost. */
const THEN = Date.UTC(2025, 5, 1);

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

interface Agent {
  readonly id: number;
  readonly token: string;
}

const stub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

async function send(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Answer> {
  const response = await stub(id).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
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

const owner = (): Promise<string> => principalSeal("person", "session");

/** `seal` asks the organization for a placeholder. */
const placeholder = async (
  seal: string,
  name: string,
  createdAt: number | null = THEN,
): Promise<Answer> =>
  await send(ACCOUNTS.org, seal, "POST", "/agents/placeholders", {
    name,
    createdAt,
  });

function idOf(answer: Answer): number {
  const id = field(answer.body, "agent", "accountId");
  if (typeof id !== "number")
    throw new Error("no agent: " + JSON.stringify(answer));
  return id;
}

/** The organization's person makes a real agent of it. */
async function real(name: string, grant: Agents.Grant): Promise<Agent> {
  const made = await send(ACCOUNTS.org, await owner(), "POST", "/agents", {
    name,
    displayName: null,
    budget: null,
    grant,
  });
  expect(made.status).toBe(201);
  const token = field(made.body, "token", "token");
  if (typeof token !== "string") throw new Error("no token");
  return { id: idOf(made), token };
}

/** The seal auth gives for `agent`'s token. */
async function sealOf(agent: Agent): Promise<string> {
  const answer = await send(agent.id, agent.token, "POST", "/verify", {
    aud: ["auth"],
    rid: "t",
    meter: null,
  });
  const seal = field(answer.body, "seal");
  if (typeof seal !== "string") throw new Error("not verified");
  return seal;
}

/** The Account's own row, read in its object. */
const entityOf = (id: number) =>
  runInDurableObject(stub(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return context.entity;
  });

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  expect((await construct("org")).status).toBe(201);
  await setMembers("org", ["person"], ["person"]);
});

describe("a placeholder agent", () => {
  it("is made retired, with the empty grant and no token, its identity's time shown and the real one in its audit log", async () => {
    const before = Date.now();
    const made = await placeholder(await owner(), "sweep-account");
    expect(made.status).toBe(201);
    expect(field(made.body, "created")).toBe(true);
    expect(field(made.body, "agent", "login")).toBe("octo-org/sweep-account");
    expect(made.body).not.toHaveProperty("token");
    const id = idOf(made);

    const entity = await entityOf(id);
    expect(entity).toMatchObject({
      type: "Bot",
      ownerId: ACCOUNTS.org,
      placeholder: true,
      createdAt: THEN,
      revokedAt: null,
    });
    expect(entity.retiredAt).toBeGreaterThanOrEqual(before);
    const grant = await runInDurableObject(stub(id), (_i, state) =>
      AgentsSql.selectGrant(state.storage.sql, id),
    );
    expect(grant).toEqual({ version: 0, grant: Agents.EMPTY_GRANT });

    // Who really made it, and when, as its audit log says.
    const audit = await runInDurableObject(stub(id), (_i, state) =>
      AuditSql.selectAfter(state.storage.sql, 0, 10).map((r) => r.entry),
    );
    const entry = audit.find((e) => e.what === "agent");
    expect(entry?.by).toMatchObject({ kind: "account", id: ACCOUNTS.person });
    expect(entry?.at).toBeGreaterThanOrEqual(before);
    expect(entry?.after).toMatchObject({
      placeholder: true,
      shownCreatedAt: THEN,
    });

    // The directory names it, for history only: retired, made when its identity was.
    const row = await env.directory
      .prepare(
        "SELECT name, created_at, retired_at, placeholder FROM agents WHERE id = ?",
      )
      .bind(id)
      .first<{ name: string; created_at: number; retired_at: number }>();
    expect(row).toMatchObject({
      name: "sweep-account",
      created_at: THEN,
      placeholder: 1,
    });
    // An import finds the organization's placeholders by name, and only those.
    expect(
      await placeholdersByNames(reads(env.directory), ACCOUNTS.org, [
        "Sweep-Account",
        "nobody",
      ]),
    ).toEqual(new Map([["sweep-account", id]]));
    expect(row?.retired_at).toBeGreaterThanOrEqual(before);

    // It isn't among the organization's live agents, and its name stays held.
    const page = await send(ACCOUNTS.org, await owner(), "GET", "/agents");
    expect(JSON.stringify(page.body)).not.toContain("sweep-account");
    const twin = await send(ACCOUNTS.org, await owner(), "POST", "/agents", {
      name: "sweep-account",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(twin.status).toBe(422);
  });

  it("answers again for its name, and names a real agent of that name, live or retired, to map to", async () => {
    const first = await placeholder(await owner(), "ghost");
    const again = await placeholder(await owner(), "GHOST", null);
    expect([again.status, field(again.body, "created"), idOf(again)]).toEqual([
      200,
      false,
      idOf(first),
    ]);

    const live = await real("worker", DEPUTY);
    const onLive = await placeholder(await owner(), "worker");
    expect(onLive.status).toBe(409);
    expect(String(field(onLive.body, "message"))).toContain(
      "octo-org/worker is an agent (id " + String(live.id) + ")",
    );

    const gone = await real("former", DEPUTY);
    await runInDurableObject(stub(ACCOUNTS.org), (_i, state) => {
      AgentsSql.markListed(state.storage.sql, gone.id, {
        revoked: false,
        retired: true,
        creatorId: ACCOUNTS.person,
        at: Date.now(),
      });
    });
    const onRetired = await placeholder(await owner(), "former");
    expect(onRetired.status).toBe(409);
    expect(String(field(onRetired.body, "message"))).toContain(
      "octo-org/former was an agent (id " + String(gone.id) + ")",
    );
  });

  it("refuses a reserved name, a malformed one and a time ahead", async () => {
    for (const name of ["settings", "repos"]) {
      const refused = await placeholder(await owner(), name);
      expect([refused.status, field(refused.body, "message")]).toEqual([
        422,
        `invalid login: "${name}" is reserved`,
      ]);
    }
    expect((await placeholder(await owner(), "-x")).status).toBe(422);
    expect(
      (await placeholder(await owner(), "later", Date.now() + 86_400_000))
        .status,
    ).toBe(422);
  });

  it("is made by an owner or an org agent with agents: write, and by no one else", async () => {
    expect(
      (await placeholder(await principalSeal("stranger", "session"), "a1"))
        .status,
    ).toBe(403);
    // A fine-grained token that doesn't manage the organization's agents.
    expect(
      (await placeholder(await principalSeal("person", "fine-grained"), "a2"))
        .status,
    ).toBe(403);
    // At a person's own account: placeholders are an organization's.
    expect(
      (
        await send(
          ACCOUNTS.person,
          await owner(),
          "POST",
          "/agents/placeholders",
          {
            name: "a3",
            createdAt: null,
          },
        )
      ).status,
    ).toBe(422);

    const deputy = await real("importer", DEPUTY);
    const byAgent = await placeholder(await sealOf(deputy), "a4");
    expect(byAgent.status).toBe(201);
    const audit = await runInDurableObject(stub(idOf(byAgent)), (_i, state) =>
      AuditSql.selectAfter(state.storage.sql, 0, 10).map((r) => r.entry),
    );
    expect(audit.find((e) => e.what === "agent")?.by).toMatchObject({
      kind: "account",
      id: deputy.id,
    });

    const plain = await real("plain", {
      ...DEPUTY,
      scopes: { contents: "write" },
    });
    expect((await placeholder(await sealOf(plain), "a5")).status).toBe(403);

    // An agent whose person no longer owns the organization.
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    expect((await placeholder(await sealOf(deputy), "a6")).status).toBe(403);
  });

  it("is made by a site administrator's restore on api's admin claim, and by no other service claim", async () => {
    const restoring = await placeholder(
      await serviceSeal("api", "admin", { for: ACCOUNTS.admin }),
      "left-long-ago",
    );
    expect(restoring.status).toBe(201);
    expect(await entityOf(idOf(restoring))).toMatchObject({
      placeholder: true,
    });
    for (const seal of [
      await serviceSeal("web", "admin", { for: ACCOUNTS.admin }),
      await serviceSeal("api", "instance-export", { for: ACCOUNTS.admin }),
      await principalSeal("admin", "session"),
    ]) {
      const refused = await placeholder(seal, "a7");
      expect([401, 403]).toContain(refused.status);
    }
  });

  it("is refused every path that could revive or empower it", async () => {
    const id = idOf(await placeholder(await owner(), "old-bot"));
    const seal = await owner();
    const refusals: readonly (readonly [string, string, unknown])[] = [
      ["POST", "/restore", null],
      [
        "POST",
        "/session",
        {
          runner: "r-none",
          goal: null,
          message: null,
          role: null,
          fresh: true,
          resume: false,
        },
      ],
      ["POST", "/session/wake", null],
      ["POST", "/tokens/replace", null],
      ["PUT", "/grant", { version: 0, grant: DEPUTY }],
      ["POST", "/budget/fund", { amount: 1_000_000 }],
      ["PUT", "/budget", { budget: 1_000_000, was: null }],
    ];
    for (const [method, path, body] of refusals) {
      const refused = await send(id, seal, method, path, body);
      expect(refused.status, method + " " + path).toBeGreaterThanOrEqual(400);
      expect(refused.status, method + " " + path).toBeLessThan(500);
    }
    // Its grant, named plainly.
    const grant = await send(id, seal, "PUT", "/grant", {
      version: 0,
      grant: DEPUTY,
    });
    expect(field(grant.body, "message")).toBe(
      "octo-org/old-bot is a placeholder for an imported identity: it never acts here",
    );
    // A site administrator's restore sets a restored agent's empty grant once: never a placeholder's.
    const restored = await send(
      id,
      await serviceSeal("api", "admin", { for: ACCOUNTS.admin }),
      "PUT",
      "/grant",
      { version: 0, grant: DEPUTY },
    );
    expect([restored.status, field(restored.body, "type")]).toEqual([
      409,
      "retired",
    ]);
    // Handed to another agent.
    const lead = await real("lead", DEPUTY);
    const other = await real("other", DEPUTY);
    const handed = await send(
      lead.id,
      await sealOf(lead),
      "POST",
      "/tree/children/" + String(id) + "/reassign",
      { to: other.id },
    );
    expect(handed.status).toBeGreaterThanOrEqual(400);
    expect(handed.status).toBeLessThan(500);

    // Nothing above changed it: still retired, still the empty grant, no token.
    expect(await entityOf(id)).toMatchObject({ placeholder: true });
    expect((await entityOf(id)).retiredAt).not.toBeNull();
    const after = await runInDurableObject(stub(id), (_i, state) =>
      AgentsSql.selectGrant(state.storage.sql, id),
    );
    expect(after).toEqual({ version: 0, grant: Agents.EMPTY_GRANT });
  });
});
