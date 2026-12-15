// Making an owned agent, beyond its fixtures: where its id comes from, that it's whole when made
// (its row, its grant at version 0, its name in the directory, a first token that verifies), that a held construction is
// finished by a retry, and how the owner's list pages.
import { AGENT_IDS } from "@githost/directory/read";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  rawToken,
  send,
  sentTo,
  serviceSeal,
  stubOf,
} from "./replay.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";

async function asPerson(
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf("person").fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json<unknown>() };
}

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

const create = (name: string, grant: unknown = null) =>
  asPerson("POST", "/agents", {
    name,
    displayName: null,
    budget: null,
    grant,
  });

describe("making an agent", () => {
  it("numbers it from the owner's block and makes it whole: row, grant, a first token that verifies", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const grant = {
      scopes: { contents: "read" },
      repos: [7],
      refs: null,
      paths: null,
      expiresAt: null,
    };
    const made = await create("builder", grant);
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no id");
    expect(id).toBeGreaterThanOrEqual(AGENT_IDS);
    expect(field(made.body, "agent", "login")).toBe("mona/builder");

    const agent = env.AccountDomain.getByName(
      Account.objectName({ accountId: id }),
    );
    const view = await runInDurableObject(agent, (_instance, state) =>
      AgentsSql.selectGrant(state.storage.sql, id),
    );
    expect(view).toEqual({ version: 0, grant });

    // The directory's display index names it, under its owner.
    const named = await env.directory
      .prepare("SELECT owner_id, name, retired_at FROM agents WHERE id = ?")
      .bind(id)
      .all();
    expect(named.results).toEqual([
      { owner_id: ACCOUNTS.person, name: "builder", retired_at: null },
    ]);

    const token = field(made.body, "token", "token");
    if (typeof token !== "string") throw new Error("no token");
    const verified = await agent.fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    expect(verified.status).toBe(200);
  });

  it("holds a name in any case, and the next agent takes the next id", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const first = await create("builder");
    const second = await create("tester");
    expect(field(second.body, "agent", "accountId")).toBe(
      Number(field(first.body, "agent", "accountId")) + 1,
    );
    const again = await create("BUILDER");
    expect(again.status).toBe(422);
    expect(field(again.body, "type")).toBe("already_exists");
  });

  it("is made through a front as the person it acts on, and by no one else", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const through = async (bearer: string): Promise<number> => {
      const response = await stubOf("person").fetch("https://auth/agents", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + bearer,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "fronted",
          displayName: null,
          budget: null,
          grant: null,
        }),
      });
      await response.body?.cancel();
      return response.status;
    };
    const on = async (as: "person" | "stranger"): Promise<string> =>
      await serviceSeal("mcp", "agents", {
        on: await principalSeal(as, "session"),
      });
    expect(await through(await on("stranger"))).toBe(403);
    // A front speaking for the person, rather than on their seal, is no one's.
    expect(
      await through(
        await serviceSeal("api", "agents", { for: ACCOUNTS.person }),
      ),
    ).toBe(403);
    expect(await through(await on("person"))).toBe(201);
  });

  it("finishes a construction a retry finds held", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    // A crash after the name was held and before the agent was made leaves the row at made 0.
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      AgentsSql.setBlock(
        state.storage.sql,
        AGENT_IDS + 5_000_000,
        AGENT_IDS + 5_000_010,
      );
      AgentsSql.insertOwned(state.storage.sql, {
        accountId: AGENT_IDS + 5_000_000,
        name: "builder",
        displayName: "builder",
        creatorId: ACCOUNTS.person,
        createdAt: 0,
      });
    });
    const made = await create("builder");
    expect(made.status).toBe(201);
    expect(field(made.body, "agent", "accountId")).toBe(AGENT_IDS + 5_000_000);
  });

  it("lists the owner's agents a page at a time, by name", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const name of ["b", "a", "c"]) await create(name);
    const first = await asPerson("GET", "/agents?limit=2", null);
    const names = (page: unknown): unknown =>
      Array.isArray(field(page, "agents")) ? field(page, "agents") : [];
    expect(names(first.body)).toMatchObject([
      { key: { name: "a" } },
      { key: { name: "b" } },
    ]);
    expect(field(first.body, "total")).toBe(4);
    const next = field(first.body, "next");
    expect(next).toBe("b");
    const second = await asPerson("GET", "/agents?limit=2&after=b", null);
    expect(names(second.body)).toMatchObject([
      { key: { name: "c" } },
      { key: { name: "scout" } },
    ]);
    expect(field(second.body, "next")).toBe(null);
  });

  it("seals the agent with its chain, and shows its tree's grant to a site administrator", async () => {
    await makeWorld(AGENTS_FIXTURES.treeNear);
    const token = await rawToken("agent", "personal", "agent");
    const verified = await stubOf("agent").fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    const seal = field(await verified.json<unknown>(), "seal");
    if (typeof seal !== "string") throw new Error("no seal");
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: { Authorization: "Bearer " + seal },
      }),
      { keys, self: "repo" },
    );
    expect(opened?.claims).toMatchObject({ chain: [ACCOUNTS.person] });

    const tree = await stubOf("agent").fetch("https://auth/tree", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("admin", "session")),
      },
    });
    expect(field(await tree.json<unknown>(), "grant", "version")).toBe(0);
  });
});

describe("the acceptance interface's agents", () => {
  const { acceptanceAgent } = SERVICE_FIXTURES;

  it("makes the holder and the acceptance org on first use, then agents the holder owns, each once", async () => {
    await makeWorld(acceptanceAgent);
    const made = await send(acceptanceAgent);
    expect(made.status).toBe(201);
    const id = field(made.body, "accountId");
    const token = field(made.body, "token");
    if (typeof id !== "number" || typeof token !== "string")
      throw new Error("no agent");
    expect(id).toBeGreaterThanOrEqual(AGENT_IDS);

    // The holder is a person in the directory; the org's Tenant, for the battery's repositories, was
    // made with the holder as its first owner, so the holder never caps its agents' roles.
    const holder = await env.directory
      .prepare("SELECT id, type FROM accounts WHERE login_lc = ?")
      .bind("acceptance-agents")
      .first<{ id: number; type: string }>();
    if (holder === null) throw new Error("no holder");
    expect(holder.type).toBe("User");
    const tenant = (await sentTo(env.TenantDomain, "t1")).find(
      (s) => s.path === "/",
    );
    expect(field(tenant?.body, "firstOwner")).toBe(holder.id);
    expect(field(tenant?.body, "ownerless")).toBeUndefined();

    // Its token verifies, as `acceptance-agents/<name>`.
    const verified = await env.AccountDomain.getByName(
      Account.objectName({ accountId: id }),
    ).fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    const principal = field(await verified.json<unknown>(), "principal");
    expect(field(principal, "login")).toBe("acceptance-agents/_writer.1");
    expect(field(principal, "ownerId")).toBe(holder.id);

    const named = await env.directory
      .prepare("SELECT owner_id, name FROM agents WHERE id = ?")
      .bind(id)
      .all();
    expect(named.results).toEqual([{ owner_id: holder.id, name: "_writer.1" }]);

    const again = await send(acceptanceAgent);
    expect(again.status).toBe(409);
    const second = await send({ ...acceptanceAgent, body: { name: "reader" } });
    expect(field(second.body, "accountId")).toBe(id + 1);
  });

  it("refuses anyone but api's acceptance claim", async () => {
    await makeWorld(acceptanceAgent);
    const asWeb = await send({
      ...acceptanceAgent,
      caller: { ...acceptanceAgent.caller, iss: "web" },
    });
    expect(asWeb.status).toBe(403);
  });
});
