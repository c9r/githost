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
  construct,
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
      makesRepos: false,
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

  it("refuses a reserved name by saying it's reserved (githost#11)", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const name of ["Settings", "repos"]) {
      const refused = await create(name);
      expect(refused.status).toBe(422);
      expect(field(refused.body, "message")).toBe(
        `invalid login: "${name}" is reserved`,
      );
    }
    const shape = await create("-x");
    expect(shape.status).toBe(422);
    expect(field(shape.body, "message")).toMatch(/^name: letters/);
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
        placeholder: false,
      });
    });
    const made = await create("builder");
    expect(made.status).toBe(201);
    expect(field(made.body, "agent", "accountId")).toBe(AGENT_IDS + 5_000_000);
  });

  it("refuses to finish one an earlier attempt made with another grant, and hands out no token", async () => {
    const grant = {
      scopes: { contents: "read" },
      repos: [7, 8],
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    };
    for (const [first, asked, same] of [
      // The first had no grant: finished as asked, it would be unlimited and said to be read-only.
      [null, grant, null],
      [grant, null, { ...grant, repos: [8, 7] }],
      [{ ...grant, refs: ["main"] }, grant, { ...grant, refs: ["main"] }],
      [grant, { ...grant, repos: [7] }, grant],
    ]) {
      await makeWorld(AGENTS_FIXTURES.create);
      const made = await create("reader", first);
      expect(made.status).toBe(201);
      const id = Number(field(made.body, "agent", "accountId"));
      // As an attempt that stopped after the agent was constructed leaves the owner's list.
      await runInDurableObject(stubOf("person"), (_instance, state) => {
        state.storage.sql
          .exec(
            "UPDATE OwnedAgent SET made = 0 WHERE accountId = ? RETURNING accountId",
            id,
          )
          .one();
      });
      const tokens = (): Promise<number> =>
        runInDurableObject(
          env.AccountDomain.getByName(Account.objectName({ accountId: id })),
          (_instance, state) =>
            state.storage.sql
              .exec<{ n: number }>("SELECT count(*) AS n FROM Token")
              .one().n,
        );
      const before = await tokens();
      const refused = await create("reader", asked);
      expect(refused.status).toBe(422);
      expect(field(refused.body, "message")).toContain("different grant");
      expect(await tokens()).toBe(before);
      // Asking for what it has finishes it.
      const finished = await create("reader", same);
      expect(finished.status).toBe(201);
      expect(field(finished.body, "agent", "accountId")).toBe(id);
    }
  }, 15_000);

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

  it("are made at their holder only, whoever auth's claim is for", async () => {
    await makeWorld(acceptanceAgent);
    expect((await construct("person")).status).toBe(201);
    const refused = await stubOf("person").fetch(
      "https://auth/acceptance/agents",
      {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("auth", "acceptance", {
              for: ACCOUNTS.person,
            })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "planted" }),
      },
    );
    await refused.body?.cancel();
    expect(refused.status).toBe(403);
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

describe("a site administrator's restore of an agent from a backup (B-23)", () => {
  async function rebuild(
    owner: "person" | "org",
    body: Record<string, unknown>,
    token?: string,
  ): Promise<{ status: number; body: unknown }> {
    const response = await stubOf(owner).fetch("https://auth/agents/restore", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (token ??
            (await serviceSeal("api", "admin", { for: ACCOUNTS.admin }))),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        displayName: null,
        creator: null,
        grant: null,
        token: false,
        ...body,
      }),
    });
    return { status: response.status, body: await response.json<unknown>() };
  }

  async function treeOf(id: unknown) {
    if (typeof id !== "number") throw new Error("no id");
    return await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: id })),
      (_instance, state) => ({
        tree: AgentsSql.selectTree(state.storage.sql, id),
        grant: AgentsSql.selectGrant(state.storage.sql, id)?.grant,
      }),
    );
  }

  const EMPTY = {
    scopes: {},
    repos: [],
    refs: null,
    paths: null,
    expiresAt: null,
    makesRepos: false,
  };

  it("makes it by its creator, its grant to come empty, and no token", async () => {
    await makeWorld(AGENTS_FIXTURES.rebuild);
    const made = await rebuild("person", {
      name: "builder",
      creator: "Mona",
      grant: "pending",
    });
    expect(made.status).toBe(201);
    expect(field(made.body, "token")).toBeNull();
    expect(field(made.body, "report")).toEqual({
      creator: "ok",
      grant: "pending",
    });
    expect(await treeOf(field(made.body, "agent", "accountId"))).toEqual({
      tree: { creatorId: ACCOUNTS.person, chain: [ACCOUNTS.person] },
      grant: EMPTY,
    });
  });

  it("chains an agent made by another of the owner's agents through it", async () => {
    await makeWorld(AGENTS_FIXTURES.rebuild);
    expect((await construct("agent")).status).toBe(201);
    const made = await rebuild("person", {
      name: "child",
      creator: "mona/scout",
    });
    expect(field(made.body, "report")).toEqual({
      creator: "ok",
      grant: "none",
    });
    expect(await treeOf(field(made.body, "agent", "accountId"))).toEqual({
      tree: {
        creatorId: ACCOUNTS.agent,
        chain: [ACCOUNTS.agent, ACCOUNTS.person],
      },
      grant: null,
    });
  });

  it("fails closed for a creator who isn't here or couldn't have made it: its person owner's, no access", async () => {
    await makeWorld(AGENTS_FIXTURES.rebuild);
    for (const [name, creator] of [
      ["a", "nobody"],
      ["b", "hubot"],
      ["c", "octo-org/scout"],
      ["d", "mona/none"],
    ] as const) {
      const made = await rebuild("person", { name, creator });
      expect(field(made.body, "report"), creator).toEqual({
        creator: "unresolved",
        grant: "empty",
      });
      expect(await treeOf(field(made.body, "agent", "accountId"))).toEqual({
        tree: { creatorId: ACCOUNTS.person, chain: [ACCOUNTS.person] },
        grant: EMPTY,
      });
    }
  });

  it("makes an organization's by a person here, or with none the organization as its root", async () => {
    await makeWorld(AGENTS_FIXTURES.rebuild);
    for (const who of ["org", "stranger"] as const)
      expect((await construct(who)).status).toBe(201);
    const byPerson = await rebuild("org", { name: "ci", creator: "hubot" });
    expect(byPerson.status).toBe(201);
    expect(
      (await treeOf(field(byPerson.body, "agent", "accountId"))).tree,
    ).toEqual({ creatorId: ACCOUNTS.stranger, chain: [ACCOUNTS.stranger] });
    const rooted = await rebuild("org", { name: "old", grant: "empty" });
    expect(field(rooted.body, "report")).toEqual({
      creator: "none",
      grant: "empty",
    });
    expect(await treeOf(field(rooted.body, "agent", "accountId"))).toEqual({
      tree: { creatorId: ACCOUNTS.org, chain: [ACCOUNTS.org] },
      grant: EMPTY,
    });
  });

  it("makes its token when asked, and refuses any caller but api's administrator claim", async () => {
    await makeWorld(AGENTS_FIXTURES.rebuild);
    const tokened = await rebuild("person", { name: "t", token: true });
    expect(typeof field(tokened.body, "token", "token")).toBe("string");
    for (const token of [
      await principalSeal("person", "full"),
      await serviceSeal("api", "agents", { for: ACCOUNTS.admin }),
      await serviceSeal("web", "admin", { for: ACCOUNTS.admin }),
    ])
      expect(
        (await rebuild("person", { name: "x" }, token)).status,
      ).toBeGreaterThanOrEqual(401);
    expect((await rebuild("person", { name: "x", grant: "all" })).status).toBe(
      422,
    );
  });
});

describe("a site administrator sets a restored agent's grant once (B-22)", () => {
  async function at(
    id: number,
    method: string,
    path: string,
    body: unknown,
    token?: string,
  ): Promise<{ status: number; body: unknown }> {
    const response = await env.AccountDomain.getByName(
      Account.objectName({ accountId: id }),
    ).fetch("https://auth" + path, {
      method,
      headers: {
        Authorization:
          "Bearer " +
          (token ??
            (await serviceSeal("api", "admin", { for: ACCOUNTS.admin }))),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json<unknown>() };
  }

  async function restored(name: string, creator: string): Promise<number> {
    const made = await at(ACCOUNTS.person, "POST", "/agents/restore", {
      name,
      displayName: null,
      creator,
      grant: "pending",
      token: false,
    });
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("not made");
    return id;
  }

  const grant = (repos: number[], level: "read" | "write" = "read") => ({
    grant: {
      scopes: { contents: level },
      repos,
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    },
    version: null,
  });

  it("sets it while it's the restore's empty grant, then refuses (409)", async () => {
    await makeWorld(AGENTS_FIXTURES.rebuild);
    const id = await restored("builder", "mona");
    const set = await at(id, "PUT", "/grant", grant([7]));
    expect([set.status, set.body]).toEqual([
      200,
      { version: 1, grant: grant([7]).grant },
    ]);
    const again = await at(id, "PUT", "/grant", grant([8]));
    expect([again.status, field(again.body, "type")]).toEqual([
      409,
      "grant-set",
    ]);
    // Another caller's claim isn't an administrator's restore.
    const web = await at(
      id,
      "PUT",
      "/grant",
      grant([7]),
      await serviceSeal("web", "admin", { for: ACCOUNTS.admin }),
    );
    expect(web.status).toBe(403);
  });

  it("puts back the person's choice the backup kept, theirs still; no one else writes one (#105)", async () => {
    await makeWorld(AGENTS_FIXTURES.rebuild);
    const id = await restored("builder", "mona");
    const kept = { by: ACCOUNTS.person, at: 1_000, grant: grant([7]).grant };
    // An agent's id is no person's choice.
    const byAgent = await at(id, "PUT", "/grant", {
      ...grant([7]),
      chosen: { ...kept, by: ACCOUNTS.agent },
    });
    expect(byAgent.status).toBe(422);
    const set = await at(id, "PUT", "/grant", { ...grant([7]), chosen: kept });
    expect(set.status).toBe(200);
    const read = await at(
      id,
      "GET",
      "/grant",
      undefined,
      await principalSeal("person", "session"),
    );
    expect(field(read.body, "chosen")).toEqual(kept);
    // Only while the restore's empty grant stands: after that, a site admin can't put a wider one
    // over the person's, since only a person lifts it.
    const again = await at(id, "PUT", "/grant", {
      ...grant([7, 8]),
      chosen: { ...kept, grant: grant([7, 8]).grant },
    });
    expect([again.status, field(again.body, "type")]).toEqual([
      409,
      "grant-set",
    ]);
    expect(
      field(
        (
          await at(
            id,
            "GET",
            "/grant",
            undefined,
            await principalSeal("person", "session"),
          )
        ).body,
        "chosen",
      ),
    ).toEqual(kept);
    // The person's own PUT /grant can't write a choice as such: setting the grant is the choice.
    const own = await at(
      id,
      "PUT",
      "/grant",
      { ...grant([7]), version: 1, chosen: kept },
      await principalSeal("person", "session"),
    );
    expect([own.status, field(own.body, "message")]).toEqual([
      422,
      "chosen: only a restore puts back a person's choice",
    ]);
  });

  it("refuses a retired agent, though it holds the restore's empty grant (409)", async () => {
    await makeWorld(AGENTS_FIXTURES.rebuild);
    const id = await restored("builder", "mona");
    const retired = await env.AccountDomain.getByName(
      Account.objectName({ accountId: id }),
    ).fetch("https://auth/retire", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason: null }),
    });
    expect(retired.status).toBe(202);
    const set = await at(id, "PUT", "/grant", grant([7]));
    expect([set.status, field(set.body, "type")]).toEqual([409, "retired"]);
  });

  it("doesn't nest it in its creator's when its creator is an agent (#105)", async () => {
    await makeWorld(AGENTS_FIXTURES.rebuild);
    expect((await construct("agent")).status).toBe(201);
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      AgentsSql.upsertGrant(state.storage.sql, ACCOUNTS.agent, {
        version: 0,
        grant: grant([7]).grant,
      });
    });
    const id = await restored("child", "mona/scout");
    // Wider than its creator's in repositories and in level: grants don't nest.
    const wider = await at(id, "PUT", "/grant", grant([7, 8], "write"));
    expect([wider.status, wider.body]).toEqual([
      200,
      { version: 1, grant: grant([7, 8], "write").grant },
    ]);
    const again = await at(id, "PUT", "/grant", grant([7]));
    expect([again.status, field(again.body, "type")]).toEqual([
      409,
      "grant-set",
    ]);
  });
});
