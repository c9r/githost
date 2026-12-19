// Agents that make agents, end to end in workerd: POST /agents at the owner's Account, asked with the
// making agent's own credentials as auth verifies them (a full token, its session's, a fine-grained
// one), down to the child's own Account and back up (a revoke, a half-made creation, a budget).
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import * as AuditSql from "@githost/lib/audit-sql";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as BudgetMoneyOps from "../../src/budget/budget-money-ops.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TreeOps from "../../src/tree/tree-ops.ts";
import * as TreeSql from "../../src/tree/tree-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  runnerSeal,
  sentTo,
  serviceSeal,
  setMembers,
  stubOf,
} from "./replay.ts";

const GRANT: Agents.Grant = {
  scopes: { contents: "write", issues: "write", agents: "write" },
  repos: [501, 502],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};
const READ: Agents.Grant = {
  ...GRANT,
  scopes: { contents: "read", agents: "write" },
  repos: [501],
};

const stub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path) at = Reflect.get(Object(at), key);
  return at;
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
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

function within<R>(
  id: number,
  run: (context: Account.Context) => R,
): Promise<R> {
  return runInDurableObject(stub(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return run(context);
  });
}

interface Agent {
  readonly id: number;
  readonly token: string;
}

/** The choice a person made of `id`'s grant (#105), at its own Account: null for none. */
const chosenAt = (id: number): Promise<Agents.Chosen | null> =>
  within(id, (c) => AgentsSql.selectChosen(c.sql, id) ?? null);

function madeOf(answer: Answer): Agent {
  expect([answer.status, field(answer.body, "message")]).toEqual([
    201,
    undefined,
  ]);
  const id = field(answer.body, "agent", "accountId");
  const token = field(answer.body, "token", "token");
  if (typeof id !== "number" || typeof token !== "string")
    throw new Error("no agent");
  return { id, token };
}

/** The seal auth gives for `token` at its own Account. */
async function verified(id: number, token: string): Promise<string> {
  const answer = await send(id, token, "POST", "/verify", {
    aud: ["auth"],
    rid: "t",
    meter: null,
  });
  const seal = field(answer.body, "seal");
  if (typeof seal !== "string")
    throw new Error("not verified: " + JSON.stringify(answer));
  return seal;
}

const body = (
  name: string,
  grant: Agents.Grant | null,
  budget: number | null = null,
): Agents.CreateBody => ({ name, displayName: null, budget, grant });

/** The person makes an agent. */
const lead = async (
  grant: Agents.Grant | null = GRANT,
  budget: number | null = null,
): Promise<Agent> =>
  madeOf(
    await send(
      ACCOUNTS.person,
      await principalSeal("person", "session"),
      "POST",
      "/agents",
      body("lead", grant, budget),
    ),
  );

/** `maker` makes an agent at `owner`, on its full token. */
const makes = async (
  maker: Agent,
  asked: Agents.CreateBody,
  owner: number = ACCOUNTS.person,
): Promise<Answer> =>
  await send(
    owner,
    await verified(maker.id, maker.token),
    "POST",
    "/agents",
    asked,
  );

const world = () => makeWorld(AGENTS_FIXTURES.create);

describe("an agent makes an agent", () => {
  it("on its full token: its owner's, under it, with the grant it gave", async () => {
    await world();
    const maker = await lead();
    const answer = await makes(maker, body("worker", READ));
    const worker = madeOf(answer);
    expect(answer.body).toMatchObject({
      agent: { login: "mona/worker", ownerId: ACCOUNTS.person },
      chain: [maker.id, ACCOUNTS.person],
    });
    expect(
      await within(worker.id, (c) => ({
        tree: AgentsSql.selectTree(c.sql, worker.id),
        grant: AgentsSql.selectGrant(c.sql, worker.id)?.grant,
      })),
    ).toEqual({
      tree: { creatorId: maker.id, chain: [maker.id, ACCOUNTS.person] },
      grant: READ,
    });
    // It holds the choice its person made for its maker (#105).
    const chosen = await chosenAt(worker.id);
    expect(chosen).toMatchObject({ by: ACCOUNTS.person, grant: GRANT });
    expect(chosen).toEqual(await chosenAt(maker.id));
    // Its own token works, and it can make one below it: wider than itself, within that choice;
    // never past it.
    const third = await makes(worker, body("helper", READ));
    expect(field(third.body, "chain")).toEqual([
      worker.id,
      maker.id,
      ACCOUNTS.person,
    ]);
    madeOf(await makes(worker, body("wide", GRANT)));
    const past = await makes(
      worker,
      body("past", { ...GRANT, repos: [501, 502, 503] }),
    );
    expect([
      past.status,
      field(past.body, "type"),
      field(past.body, "code"),
    ]).toEqual([403, "chosen", "agent_grant"]);
    expect(String(field(past.body, "message"))).toContain("(repos: 503)");
  });

  it("on its session's token, as a lead on a runner does", async () => {
    await world();
    const maker = await lead();
    await within(maker.id, (c) => {
      SessionSql.insert(
        c.sql,
        {
          accountId: maker.id,
          id: "s1",
          runner: "r1",
          runnerOwnerId: ACCOUNTS.person,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
        },
        Date.now(),
      );
      c.sql.exec("UPDATE Session SET state = 'running' WHERE id = 's1'");
    });
    const minted = await send(
      maker.id,
      await runnerSeal("r1", "person"),
      "GET",
      "/session/token?session=s1",
    );
    const token = field(minted.body, "token");
    if (typeof token !== "string")
      throw new Error("no session token: " + JSON.stringify(minted));
    madeOf(await makes({ id: maker.id, token }, body("worker", READ)));
  });

  it("not on a fine-grained token, nor for another owner", async () => {
    await world();
    const maker = await lead();
    const fine = await send(
      maker.id,
      await principalSeal("person", "session"),
      "POST",
      "/tokens",
      {
        name: "ci",
        full: false,
        agentsOrg: null,
        permissions: { contents: "read" },
        repositories: "all",
        refs: null,
        paths: null,
        expires: { kind: "default" },
      },
    );
    const token = field(fine.body, "token");
    if (typeof token !== "string") throw new Error(JSON.stringify(fine));
    const narrow = await makes({ id: maker.id, token }, body("a", READ));
    expect(narrow.status).toBe(403);

    for (const other of ["org", "stranger"] as const) {
      expect((await construct(other)).status).toBe(201);
      const answer = await makes(maker, body("b", READ), ACCOUNTS[other]);
      expect([answer.status, field(answer.body, "message")]).toEqual([
        403,
        "An agent makes agents for its own owner only",
      ]);
    }
  });

  it("with no grant named, gives it its own grant as it stands, and its choice; none stays none (#105)", async () => {
    await world();
    const maker = await lead(READ);
    // An agent narrowed it since its person chose READ: the child gets what it holds now.
    const held: Agents.Grant = { ...READ, paths: ["src/"] };
    await within(maker.id, (c) =>
      AgentsSql.upsertGrant(c.sql, maker.id, { version: 1, grant: held }),
    );
    const worker = madeOf(await makes(maker, body("worker", null)));
    expect(
      await within(worker.id, (c) => AgentsSql.selectGrant(c.sql, worker.id)),
    ).toEqual({ version: 0, grant: held });
    expect(await chosenAt(worker.id)).toEqual(await chosenAt(maker.id));
    // A maker with no grant, which no person's choice holds, makes one with none.
    const open = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("open", null),
      ),
    );
    expect(await chosenAt(open.id)).toBeNull();
    const free = madeOf(await makes(open, body("free", null)));
    expect(
      await within(free.id, (c) => ({
        grant: AgentsSql.selectGrant(c.sql, free.id),
        chosen: AgentsSql.selectChosen(c.sql, free.id) ?? null,
      })),
    ).toEqual({ grant: { version: 0, grant: null }, chosen: null });
  });

  it("refused, it leaves nothing behind: the name is free for its person", async () => {
    await world();
    const maker = await lead(READ);
    // Past the choice its person made for it.
    const wide = await makes(maker, body("worker", GRANT));
    expect([wide.status, field(wide.body, "type")]).toEqual([403, "chosen"]);
    const person = await send(
      ACCOUNTS.person,
      await principalSeal("person", "session"),
      "POST",
      "/agents",
      body("worker", null),
    );
    madeOf(person);
    expect(
      await within(maker.id, (c) => TreeSql.pageChildren(c.sql, 0, 10)),
    ).toEqual([]);
  });

  it("not without agents: write, which it can't give either; with no grant, it has it", async () => {
    await world();
    const { agents: _, ...without } = GRANT.scopes;
    const plain: Agents.Grant = { ...GRANT, scopes: without };
    const maker = await lead(plain);
    const none = await makes(maker, body("worker", { ...plain, repos: [501] }));
    expect(none.status).toBe(403);
    expect(field(none.body, "message")).toContain("agents: write");
    expect(field(none.body, "message")).toContain(
      "/api/v3/agents/mona/lead/grant",
    );
    // Its worker is made without it, or not with it: the maker's grant decides.
    await within(maker.id, (c) =>
      AgentsSql.upsertGrant(c.sql, maker.id, { version: 1, grant: null }),
    );
    const worker = madeOf(await makes(maker, body("worker", plain)));
    expect((await makes(worker, body("helper", plain))).status).toBe(403);
  });

  it("keeps the agents it made when it loses agents: write, to steer and stop, not to start", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", GRANT)));
    const seal = await verified(maker.id, maker.token);
    const start = { runner: "r-none", goal: null, message: null, role: null };
    const starts = (fresh: boolean) =>
      send(worker.id, seal, "POST", "/session", {
        ...start,
        fresh,
        resume: false,
      });
    // With it, the start goes on to what's wrong with it: no session to renew.
    expect((await starts(true)).status).toBe(404);
    await within(maker.id, (c) => {
      const { agents: _, ...scopes } = GRANT.scopes;
      AgentsSql.upsertGrant(c.sql, maker.id, {
        version: 1,
        grant: { ...GRANT, scopes },
      });
    });
    for (const fresh of [true, false]) {
      const refused = await starts(fresh);
      expect(refused.status).toBe(403);
      expect(field(refused.body, "message")).toContain("agents: write");
    }
    // Stopping is still its own to do: refused only for there being no session.
    const stop = await send(worker.id, seal, "DELETE", "/session");
    expect(field(stop.body, "type")).toBe("no-session");
    // Its person starts it whatever the maker's grant says.
    const person = await principalSeal("person", "session");
    const renew = { ...start, fresh: true, resume: false };
    expect(
      (await send(worker.id, person, "POST", "/session", renew)).status,
    ).toBe(404);
    expect(
      await within(worker.id, (c) => AgentsSql.selectGrant(c.sql, worker.id)),
    ).toEqual({ version: 0, grant: GRANT });
  });

  it("revoking it takes everything below it", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", READ)));
    const helper = madeOf(await makes(worker, body("helper", READ)));
    const revoked = await send(
      maker.id,
      await principalSeal("person", "session"),
      "POST",
      "/revoke",
    );
    expect(revoked.status).toBe(200);
    for (const id of [maker.id, worker.id])
      await runDurableObjectAlarm(stub(id));
    for (const { id, token } of [worker, helper])
      expect(
        (
          await send(id, token, "POST", "/verify", {
            aud: ["auth"],
            rid: "t",
            meter: null,
          })
        ).status,
      ).toBe(401);
    // Revoked, it makes none, even on a seal signed before.
    const late = await send(
      ACCOUNTS.person,
      await principalSeal("person", "session"),
      "GET",
      "/agents/lead",
    );
    expect(field(late.body, "revoked")).toBe(true);
  });
});

describe("the tree below an agent", () => {
  /** (login's name, depth, children) of each agent in a tree page, and its `next`. */
  const shape = (answer: Answer) => ({
    status: answer.status,
    agents: [field(answer.body, "agents")].flat().map((g) => [
      String(field(g, "key", "login"))
        .split("/")
        .at(-1),
      field(g, "depth"),
      field(g, "children"),
    ]),
    next: field(answer.body, "next"),
  });

  it("is everything it made and they made, nested, bounded and paged; nobody else's", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", READ)));
    madeOf(await makes(worker, body("helper", READ)));
    const asks = async (who: Agent, q: string) =>
      shape(
        await send(
          ACCOUNTS.person,
          await verified(who.id, who.token),
          "GET",
          "/agents?tree=1&" + q,
        ),
      );
    expect(await asks(maker, "under=" + String(maker.id))).toEqual({
      status: 200,
      agents: [
        ["worker", 1, 1],
        ["helper", 2, 0],
      ],
      next: null,
    });
    // One level: worker, and that it made one more, to look at below it.
    expect(
      (await asks(maker, "under=" + String(maker.id) + "&depth=1")).agents,
    ).toEqual([["worker", 1, 1]]);
    // A page at a time: the cursor goes on where the page ended.
    const first = await asks(maker, "under=" + String(maker.id) + "&limit=1");
    expect(first.agents).toEqual([["worker", 1, 1]]);
    expect(typeof first.next).toBe("string");
    expect(
      (
        await asks(
          maker,
          "under=" +
            String(maker.id) +
            "&limit=1&after=" +
            encodeURIComponent(String(first.next)),
        )
      ).agents,
    ).toEqual([["helper", 2, 0]]);
    // The worker sees what's below it, not what's above or beside it.
    expect((await asks(worker, "under=" + String(worker.id))).agents).toEqual([
      ["helper", 1, 0],
    ]);
    expect((await asks(worker, "under=" + String(maker.id))).status).toBe(403);
    expect((await asks(worker, "")).status).toBe(403);
    // Its person sees it all, from the top.
    const all = await send(
      ACCOUNTS.person,
      await principalSeal("person", "session"),
      "GET",
      "/agents?tree=1",
    );
    // (The world's own agent is there too, at the top.)
    expect(
      shape(all).agents.filter(([n]) =>
        ["lead", "worker", "helper"].includes(String(n)),
      ),
    ).toEqual([
      ["lead", 1, 1],
      ["worker", 2, 1],
      ["helper", 3, 0],
    ]);
    // Its person may start every one of them; an agent, those below it.
    expect(
      [field(all.body, "agents")].flat().map((g) => field(g, "mayStart")),
    ).not.toContain(false);
    const below = await send(
      ACCOUNTS.person,
      await verified(worker.id, worker.token),
      "GET",
      "/agents?tree=1&under=" + String(worker.id),
    );
    expect(
      [field(below.body, "agents")].flat().map((g) => field(g, "mayStart")),
    ).toEqual([true]);
    // Its maker retired and the worker not yet moved up: the worker keeps its place in the tree, never
    // in neither place; its move takes it to the top, and those below it follow a page at a time.
    await within(ACCOUNTS.person, (context) =>
      context.sql.exec(
        "UPDATE OwnedAgent SET retiredAt = 1 WHERE accountId = ?",
        maker.id,
      ),
    );
    const top = async () =>
      shape(
        await send(
          ACCOUNTS.person,
          await principalSeal("person", "session"),
          "GET",
          "/agents?tree=1",
        ),
      ).agents.filter(([n]) =>
        ["lead", "worker", "helper"].includes(String(n)),
      );
    expect(await top()).toEqual([
      ["worker", 2, 1],
      ["helper", 3, 0],
    ]);
    await within(ACCOUNTS.person, (context) => {
      const marked = AgentsSql.markListed(context.sql, worker.id, {
        revoked: false,
        retired: false,
        creatorId: ACCOUNTS.person,
        at: Date.now(),
      });
      if (marked === undefined || marked === false || marked.repath === null)
        throw new Error("expected a move");
      expect(AgentsSql.repathPage(context.sql, marked.repath)).toBe(false);
    });
    expect(await top()).toEqual([
      ["worker", 1, 1],
      ["helper", 2, 0],
    ]);
  });
});

describe("narrowing an agent that made agents", () => {
  const NARROW: Agents.Grant = {
    ...GRANT,
    scopes: { contents: "read", agents: "write" },
    repos: [502],
  };
  const grantOf = (id: number) =>
    within(id, (c) => AgentsSql.selectGrant(c.sql, id));
  /** Their person sets its grant, on the version it has. */
  const narrowTo = async (id: number, grant: Agents.Grant | null) =>
    await send(id, await principalSeal("person", "session"), "PUT", "/grant", {
      grant,
      version: (await grantOf(id))?.version,
    });

  it("reaches its child and grandchild, each keeping only what lies within it", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", GRANT)));
    const helper = madeOf(await makes(worker, body("helper", READ)));
    expect((await narrowTo(maker.id, NARROW)).status).toBe(200);
    await runDurableObjectAlarm(stub(maker.id));
    expect(await grantOf(worker.id)).toEqual({ version: 1, grant: NARROW });
    await runDurableObjectAlarm(stub(worker.id));
    // The helper had 501 alone, which its lead no longer reaches.
    expect(await grantOf(helper.id)).toEqual({
      version: 1,
      grant: { ...READ, repos: [] },
    });
    // Nothing is left to do: the same grant again leaves them as they are.
    expect((await narrowTo(maker.id, NARROW)).status).toBe(200);
    await runDurableObjectAlarm(stub(maker.id));
    expect((await grantOf(worker.id))?.version).toBe(1);
  });

  it("keeps the narrower of two folders, whichever has it", async () => {
    await world();
    const maker = await lead({ ...GRANT, paths: ["src/", "docs/"] });
    const worker = madeOf(
      await makes(
        maker,
        body("worker", { ...GRANT, paths: ["src/", "docs/api/"] }),
      ),
    );
    expect(
      (await narrowTo(maker.id, { ...GRANT, paths: ["src/web/", "docs/"] }))
        .status,
    ).toBe(200);
    await runDurableObjectAlarm(stub(maker.id));
    expect((await grantOf(worker.id))?.grant?.paths?.toSorted()).toEqual([
      "docs/api/",
      "src/web/",
    ]);
  });

  it("leaves no access, never every path, when no path is left", async () => {
    await world();
    const both = { ...GRANT, paths: ["src/", "docs/"] };
    const maker = await lead(both);
    const worker = madeOf(
      await makes(maker, body("worker", { ...GRANT, paths: ["src/"] })),
    );
    expect(
      (await narrowTo(maker.id, { ...GRANT, paths: ["docs/"] })).status,
    ).toBe(200);
    await runDurableObjectAlarm(stub(maker.id));
    expect((await grantOf(worker.id))?.grant).toMatchObject({
      scopes: {},
      repos: [],
    });
  });

  /** Retire `agent`, its maker's, then run every object's queue until none has work. */
  const retireAndSettle = async (
    agent: Agent,
    all: readonly Agent[],
  ): Promise<void> => {
    const answer = await send(
      agent.id,
      await principalSeal("person", "session"),
      "POST",
      "/retire",
      { reason: null },
    );
    expect(answer.status).toBe(202);
    for (let i = 0; i < 12; i++) {
      let ran = false;
      for (const { id } of all) {
        const due = await within(
          id,
          (c) =>
            c.sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM actor_queue WHERE scheduled <= ?",
                Date.now(),
              )
              .one().n,
        );
        // A telling of spend waits its minutes: not work to settle.
        if (due > 0) ran = (await runDurableObjectAlarm(stub(id))) || ran;
      }
      if (!ran) return;
    }
    throw new Error("never settled");
  };
  const creatorOf = (id: number) =>
    within(id, (c) => AgentsSql.selectTree(c.sql, id)?.creatorId);

  it("reaches a grandchild whose own maker retired before passing it on", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", GRANT)));
    const helper = madeOf(await makes(worker, body("helper", GRANT)));
    expect((await narrowTo(maker.id, NARROW)).status).toBe(200);
    await runDurableObjectAlarm(stub(maker.id));
    expect((await grantOf(worker.id))?.grant).toEqual(NARROW);
    expect((await grantOf(helper.id))?.grant).toEqual(GRANT);
    await retireAndSettle(worker, [worker, maker, helper]);
    expect(await creatorOf(helper.id)).toBe(maker.id);
    expect((await grantOf(helper.id))?.grant).toEqual(NARROW);
  });

  it("holds a retiring agent's children to its own grant too, before they move up", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", GRANT)));
    const helper = madeOf(await makes(worker, body("helper", GRANT)));
    expect((await narrowTo(worker.id, NARROW)).status).toBe(200);
    await retireAndSettle(worker, [worker, maker, helper]);
    expect(await creatorOf(helper.id)).toBe(maker.id);
    expect((await grantOf(helper.id))?.grant).toEqual(NARROW);
  });

  it("reaches a child that moved up after its new creator had told its children", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", GRANT)));
    const helper = madeOf(await makes(worker, body("helper", GRANT)));
    // As if the person's narrowing ran while the helper was moving: refused, since it wasn't the
    // lead's yet.
    await within(maker.id, (c) => {
      AgentsSql.upsertGrant(c.sql, maker.id, { version: 1, grant: NARROW });
      AgentsSql.setChosen(c.sql, maker.id, {
        by: ACCOUNTS.person,
        at: Date.now(),
        grant: NARROW,
      });
    });
    await retireAndSettle(worker, [worker, maker, helper]);
    expect(await creatorOf(helper.id)).toBe(maker.id);
    expect((await grantOf(helper.id))?.grant).toEqual(NARROW);
  });

  it("leaves no access when the paths they share are more than a grant can hold", async () => {
    // One holds a/ and folders in b/, the other b/ and folders in a/: they share every folder in both.
    const wideAnd = (wide: string, inside: string, n: number) => [
      wide,
      ...Array.from({ length: n }, (_, i) => inside + String(i) + "/"),
    ];
    const keeps = async (
      n: number,
    ): Promise<Agents.Grant | null | undefined> => {
      await world();
      const maker = await lead();
      const worker = madeOf(
        await makes(
          maker,
          body("worker", { ...GRANT, paths: wideAnd("a/", "b/", n) }),
        ),
      );
      const above = { ...GRANT, paths: wideAnd("b/", "a/", n) };
      expect((await narrowTo(maker.id, above)).status).toBe(200);
      await runDurableObjectAlarm(stub(maker.id));
      return (await grantOf(worker.id))?.grant;
    };
    expect((await keeps(32))?.paths).toHaveLength(64);
    expect(await keeps(33)).toMatchObject({ scopes: {}, repos: [] });
  });

  it("reaches a child whose grant was checked before the narrowing and arrived after", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", GRANT)));
    // As if the person's narrowing ran, and found no account, while the worker was being made.
    await within(maker.id, (c) => {
      AgentsSql.upsertGrant(c.sql, maker.id, { version: 1, grant: NARROW });
      AgentsSql.setChosen(c.sql, maker.id, {
        by: ACCOUNTS.person,
        at: Date.now(),
        grant: NARROW,
      });
    });
    const told = async (grantVersion: number) =>
      (
        await send(
          maker.id,
          await serviceSeal("auth", "tree", { for: maker.id }),
          "POST",
          "/tree/children",
          { childId: worker.id, tokenId: null, grantVersion },
        )
      ).status;
    expect(await told(1)).toBe(204);
    await runDurableObjectAlarm(stub(maker.id));
    expect((await grantOf(worker.id))?.grant).toEqual(GRANT);
    expect(await told(0)).toBe(204);
    await runDurableObjectAlarm(stub(maker.id));
    expect((await grantOf(worker.id))?.grant).toEqual(NARROW);
  });

  it("a person's choice holds below, against what the agent makes and against its own maker (rev-auth's case)", async () => {
    await world();
    const person = await principalSeal("person", "session");
    // m: no grant, so no person's choice holds it; x, made by m, holds none either; c, x's, before.
    const m = await lead(null);
    const x = madeOf(await makes(m, body("x", GRANT)));
    const c = madeOf(await makes(x, body("c", GRANT)));
    expect([await chosenAt(x.id), await chosenAt(c.id)]).toEqual([null, null]);
    // The person narrows x: their choice, and c's grant narrowed to it, carrying it.
    expect((await narrowTo(x.id, NARROW)).status).toBe(200);
    const chosen = await chosenAt(x.id);
    expect(chosen).toMatchObject({ by: ACCOUNTS.person, grant: NARROW });
    await runDurableObjectAlarm(stub(x.id));
    expect(await grantOf(c.id)).toEqual({ version: 1, grant: NARROW });
    expect(await chosenAt(c.id)).toEqual(chosen);
    // x makes d within its choice, which d carries; past it, nothing is made.
    const past = await makes(x, body("wide", GRANT));
    expect([past.status, field(past.body, "type")]).toEqual([403, "chosen"]);
    const d = madeOf(await makes(x, body("d", NARROW)));
    expect(await chosenAt(d.id)).toEqual(chosen);
    // m, above d with no ceiling of its own, widens it past the person's choice: refused.
    const widened = await send(
      d.id,
      await verified(m.id, m.token),
      "PUT",
      "/grant",
      {
        grant: GRANT,
        version: 0,
      },
    );
    expect([
      widened.status,
      field(widened.body, "type"),
      field(widened.body, "code"),
    ]).toEqual([403, "chosen", "agent_grant"]);
    expect(String(field(widened.body, "message"))).toContain(
      "(contents: write (yours: read), issues: write (yours: none), repos: 501)",
    );
    // Its person owner widens it: their choice now.
    const owned = await send(d.id, person, "PUT", "/grant", {
      grant: GRANT,
      version: 0,
    });
    expect([owned.status, field(owned.body, "grant")]).toEqual([200, GRANT]);
    const theirs = await chosenAt(d.id);
    expect(theirs).toMatchObject({ by: ACCOUNTS.person, grant: GRANT });
    expect(theirs?.at).toBeGreaterThanOrEqual(chosen?.at ?? 0);
    expect(
      field((await send(d.id, person, "GET", "/grant")).body, "chosen"),
    ).toEqual(theirs);
  });

  it("an agent's change of a grant leaves the children's as they were (#105)", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", GRANT)));
    const helper = madeOf(await makes(worker, body("helper", GRANT)));
    const before = await chosenAt(worker.id);
    const narrowed = await send(
      worker.id,
      await verified(maker.id, maker.token),
      "PUT",
      "/grant",
      { grant: NARROW, version: 0 },
    );
    expect([narrowed.status, field(narrowed.body, "grant")]).toEqual([
      200,
      NARROW,
    ]);
    // Nothing is queued to tell the helper; run every queue all the same.
    for (const { id } of [maker, worker, helper])
      await runDurableObjectAlarm(stub(id));
    expect(await grantOf(helper.id)).toEqual({ version: 0, grant: GRANT });
    // Nor is it a choice: the worker's is its person's still.
    expect(await chosenAt(worker.id)).toEqual(before);
  });
});

describe("setting the grant of an agent an agent made", () => {
  const set = async (id: number, grant: Agents.Grant | null, version: number) =>
    await send(id, await principalSeal("person", "session"), "PUT", "/grant", {
      grant,
      version,
    });
  const grantOf = (id: number) =>
    within(id, (c) => AgentsSql.selectGrant(c.sql, id));

  it("widens past its maker's, as its person's choice (#105)", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", READ)));
    const wider: Agents.Grant = {
      ...GRANT,
      scopes: { ...GRANT.scopes, actions: "read" },
    };
    const answer = await set(worker.id, wider, 0);
    expect([answer.status, field(answer.body, "grant")]).toEqual([200, wider]);
    expect(await grantOf(worker.id)).toEqual({ version: 1, grant: wider });
    expect(
      await within(worker.id, (c) => AgentsSql.selectChosen(c.sql, worker.id)),
    ).toMatchObject({ by: ACCOUNTS.person, grant: wider });
    // No grant at all, past its maker's in everything: the person's choice is none, which holds nothing.
    expect((await set(worker.id, null, 1)).status).toBe(200);
    expect(
      await within(worker.id, (c) => AgentsSql.selectChosen(c.sql, worker.id)),
    ).toBeUndefined();
  });

  it("takes a choice made for its maker as its own, unless it heard a newer one first", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker", GRANT)));
    const choice = (grant: Agents.Grant): Agents.Chosen => ({
      by: ACCOUNTS.person,
      at: Date.now(),
      grant,
    });
    const tell = async (chosen: Agents.Chosen, version: number) =>
      (
        await send(
          worker.id,
          await serviceSeal("auth", "tree", { for: maker.id }),
          "POST",
          "/tree/narrow",
          { chosen, version },
        )
      ).status;
    const chosenOf = () =>
      within(worker.id, (c) => AgentsSql.selectChosen(c.sql, worker.id));
    // Told its maker's version 3: it narrows to the choice and holds it as its own.
    const read = choice(READ);
    expect(await tell(read, 3)).toBe(204);
    expect(await grantOf(worker.id)).toEqual({ version: 1, grant: READ });
    expect(await chosenOf()).toEqual(read);
    // An agent above it widens it no further; its person does, their choice now.
    const above = await send(
      worker.id,
      await verified(maker.id, maker.token),
      "PUT",
      "/grant",
      { grant: GRANT, version: 1 },
    );
    expect([above.status, field(above.body, "type")]).toEqual([403, "chosen"]);
    expect((await set(worker.id, GRANT, 1)).status).toBe(200);
    expect(await chosenOf()).toMatchObject({ grant: GRANT });
    // Told an older one late, it stays as its person set it.
    expect(await tell(read, 2)).toBe(204);
    expect((await grantOf(worker.id))?.grant).toEqual(GRANT);
    // Told a newer one, it narrows, holding the narrower of the two choices.
    expect(await tell(read, 4)).toBe(204);
    expect((await grantOf(worker.id))?.grant).toEqual(READ);
    expect((await chosenOf())?.grant).toEqual(READ);
  });
});

/** How an agent's own budget stands. */
const stateOf = (id: number) =>
  within(id, (c) => Ledger.stateOf(LedgerSql.booksOf(c)));

describe("the budget an agent is made with", () => {
  it("a person gives one from the start; an agent's comes out of its own", async () => {
    await world();
    const maker = await lead(GRANT, 5_000_000);
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      spent: 0,
      allotted: 0,
    });
    const worker = madeOf(await makes(maker, body("worker", READ, 2_000_000)));
    expect(await stateOf(worker.id)).toMatchObject({
      budget: 2_000_000,
    });
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      allotted: 2_000_000,
    });
    const more = await makes(maker, body("more", READ, 4_000_000));
    expect(more.status).toBe(422);
    expect(String(field(more.body, "message"))).toContain("at most $3.00 now");
  });

  it("with no number, spends from its maker's, which may make it so or not", async () => {
    await world();
    const maker = await lead(GRANT, 5_000_000);
    const worker = madeOf(await makes(maker, body("worker", READ)));
    expect(await stateOf(worker.id)).toMatchObject({ budget: null });
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      allotted: 0,
    });
    // And one it makes, from the same one at once.
    const helper = madeOf(await makes(worker, body("helper", READ)));
    for (const { id } of [worker, helper])
      expect(await within(id, (c) => LedgerSql.from(c))).toBe(maker.id);
    // One it gives a share, out of the budget it spends from itself.
    const shared = madeOf(await makes(worker, body("shared", READ, 1_000_000)));
    expect(await stateOf(shared.id)).toMatchObject({ budget: 1_000_000 });
    expect(await stateOf(maker.id)).toMatchObject({ allotted: 1_000_000 });
  });

  it("takes back the share of one that couldn't be made", async () => {
    await world();
    const maker = await lead(GRANT, 5_000_000);
    const id = 1_099_511_799_000;
    await within(maker.id, (c) =>
      c.storage.transactionSync(() => {
        LedgerSql.append(
          c,
          Ledger.moneyEntry({
            id: "open:" + String(id),
            kind: "open",
            at: Date.now(),
            microUsd: -2_000_000,
            agentId: id,
            otherId: id,
            byId: maker.id,
          }),
        );
        BudgetMoneyOps.unshareMaking(c, id, Date.now());
        // Twice, as a retry would: it comes back once.
        BudgetMoneyOps.unshareMaking(c, id, Date.now());
        // And one that never was given any changes nothing.
        BudgetMoneyOps.unshareMaking(c, id + 1, Date.now());
      }),
    );
    expect(await stateOf(maker.id)).toMatchObject({ allotted: 2_000_000 });
    for (let i = 0; i < 4; i++)
      if (!(await runDurableObjectAlarm(stub(maker.id)))) break;
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      spent: 0,
      allotted: 0,
    });
  });

  it("a half-made agent is finished with the same budget, allotted once, and refused with another", async () => {
    await world();
    const maker = await lead(GRANT, 5_000_000);
    const worker = madeOf(await makes(maker, body("worker", READ, 2_000_000)));
    const halfMade = (id: number) =>
      runInDurableObject(stubOf("person"), (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE OwnedAgent SET made = 0 WHERE accountId = ?",
          id,
        );
      });
    await halfMade(worker.id);
    for (const budget of [1_000_000, undefined])
      expect((await makes(maker, body("worker", READ, budget))).status).toBe(
        422,
      );
    const again = madeOf(await makes(maker, body("worker", READ, 2_000_000)));
    expect(again.id).toBe(worker.id);
    expect(await stateOf(maker.id)).toMatchObject({
      allotted: 2_000_000,
    });
    // A person's, too: the budget it was made with is the one asked for.
    await halfMade(maker.id);
    const asPerson = async (budget: number) =>
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT, budget),
      );
    expect((await asPerson(9_000_000)).status).toBe(422);
    expect((await asPerson(5_000_000)).status).toBe(201);
  });

  it("comes back when it's retired, each agent it made keeping its own, down to the last", async () => {
    await world();
    const maker = await lead(GRANT, 5_000_000);
    const worker = madeOf(await makes(maker, body("worker", READ, 3_000_000)));
    const helper = madeOf(await makes(worker, body("helper", READ, 1_000_000)));
    await within(worker.id, (c) => {
      c.storage.transactionSync(() =>
        LedgerSql.append(c, {
          ...Ledger.moneyEntry({
            id: "call:1",
            kind: "open",
            at: Date.now(),
            microUsd: -500_000,
            agentId: worker.id,
          }),
          kind: "spend",
          session: "s1",
          model: "claude-opus-5-5",
        }),
      );
    });
    const retires = async (agent: Agent) => {
      const answer = await send(
        agent.id,
        await verified(maker.id, maker.token),
        "POST",
        "/retire",
        { reason: null },
      );
      expect(answer.status).toBe(202);
      for (let i = 0; i < 8; i++)
        if (!(await runDurableObjectAlarm(stub(agent.id)))) break;
    };
    await retires(worker);
    // The directory says who made it and that it's gone, and its Inbox passes on what it's sent.
    const row = await env.directory
      .prepare(
        "SELECT maker_id, retired_at IS NOT NULL AS gone FROM agents WHERE id = ?",
      )
      .bind(worker.id)
      .first<{ maker_id: number; gone: number }>();
    expect(row).toEqual({ maker_id: maker.id, gone: 1 });
    expect(
      (await sentTo(env.InboxDomain, "i" + String(worker.id)))
        .map((s) => s.method + " " + s.path)
        .filter((s) => s === "PUT /retired"),
    ).toEqual(["PUT /retired"]);
    // Its tree says who retired it and what it gave back: $3 less its helper's $1 and the $0.50 spent.
    const tree = await send(
      worker.id,
      await verified(maker.id, maker.token),
      "GET",
      "/tree",
    );
    expect(tree.status).toBe(200);
    expect(tree.body).toMatchObject({
      retired: { by: "mona/lead", returned: 1_500_000 },
    });
    // The maker's ledger says it: $1.50 back, and against the row before, the $1.50 gone with the
    // worker: $0.50 it spent, and the dollar its helper still has.
    const page = await send(
      maker.id,
      await verified(maker.id, maker.token),
      "GET",
      "/budget",
    );
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({
      ledger: [
        {
          kind: "returned",
          amount: 1_500_000,
          spent: 1_500_000,
          before: { spent: 0, allotted: 3_000_000 },
        },
        { kind: "allot", before: { allotted: 0 } },
        { kind: "set", amount: 5_000_000, before: null },
      ],
    });
    // $1.50 came back, and the helper, the lead's now, has its dollar.
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      spent: 1_500_000,
      allotted: 0,
    });
    expect(
      await within(helper.id, (c) => ({
        creatorId: AgentsSql.selectTree(c.sql, helper.id)?.creatorId,
        budget: Ledger.stateOf(LedgerSql.booksOf(c)).budget,
      })),
    ).toEqual({ creatorId: maker.id, budget: 1_000_000 });
    await retires(helper);
    // The helper's dollar comes back to the lead's budget, where it began.
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      spent: 500_000,
      allotted: 0,
    });
    expect(
      await within(
        maker.id,
        (c) =>
          Ledger.linesOf(LedgerSql.booksOf(c)).filter(
            (e) => e.kind === "returned",
          ).length,
      ),
    ).toBe(2);
  });
});

describe("handing an agent on", () => {
  /** Run every object's queue until none has work due. */
  const settle = async (all: readonly Agent[]): Promise<void> => {
    for (let i = 0; i < 16; i++) {
      let ran = false;
      for (const { id } of all) {
        const due = await within(
          id,
          (c) =>
            c.sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM actor_queue WHERE scheduled <= ?",
                Date.now(),
              )
              .one().n,
        );
        // A telling of spend waits its minutes: not work to settle.
        if (due > 0) ran = (await runDurableObjectAlarm(stub(id))) || ran;
      }
      if (!ran) return;
    }
    throw new Error("never settled");
  };
  const treeOf = (id: number) =>
    within(id, (c) => AgentsSql.selectTree(c.sql, id));
  const childrenOf = (id: number) =>
    within(id, (c) => TreeSql.pageChildren(c.sql, 0, 100));
  const budgetOf = async (id: number) => {
    const { budget, spent, allotted } = await stateOf(id);
    return { budget, spent, allotted };
  };
  const reassign = async (by: Agent, child: Agent | number, to: number) =>
    await send(
      by.id,
      await verified(by.id, by.token),
      "POST",
      "/tree/children/" +
        String(typeof child === "number" ? child : child.id) +
        "/reassign",
      { to },
    );

  it("lets a person hand one of the agents they made to another of theirs, each keeping its own budget", async () => {
    await world();
    const seal = await principalSeal("person", "session");
    const make = async (name: string, budget: number) =>
      madeOf(
        await send(
          ACCOUNTS.person,
          seal,
          "POST",
          "/agents",
          body(name, GRANT, budget),
        ),
      );
    const lead = await make("lead", 5_000_000);
    const moved = await make("moved", 2_000_000);
    const handed = await send(
      ACCOUNTS.person,
      seal,
      "POST",
      "/tree/children/" + String(moved.id) + "/reassign",
      { to: lead.id },
    );
    expect(handed).toEqual({
      status: 202,
      body: { agent: moved.id, to: lead.id },
    });
    // The move is the person's to run: their object's queue, then the agents'.
    await settle([{ ...lead, id: ACCOUNTS.person }, lead, moved]);
    expect(await treeOf(moved.id)).toEqual({
      creatorId: lead.id,
      chain: [lead.id, ACCOUNTS.person],
    });
    expect(await childrenOf(lead.id)).toEqual([moved.id]);
    // The moved agent's budget is its own still, and the lead's too.
    expect(await budgetOf(moved.id)).toEqual({
      budget: 2_000_000,
      spent: 0,
      allotted: 0,
    });
    expect(await budgetOf(lead.id)).toEqual({
      budget: 5_000_000,
      spent: 0,
      allotted: 0,
    });
  });

  it("moves a report under another, its budget with it, nobody's having more or less left", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT, 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", READ, 1_000_000)));
    const second = madeOf(await makes(lead, body("second", READ, 2_000_000)));
    const all = [lead, worker, second];
    const first = await reassign(lead, worker, second.id);
    expect(first).toEqual({
      status: 202,
      body: { agent: worker.id, to: second.id },
    });
    // Asked again while it moves, the same answer, and nothing taken twice.
    expect(await reassign(lead, worker, second.id)).toEqual(first);
    await settle(all);
    expect(await treeOf(worker.id)).toEqual({
      creatorId: second.id,
      chain: [second.id, lead.id, ACCOUNTS.person],
    });
    expect(await childrenOf(lead.id)).toEqual([second.id]);
    expect(await childrenOf(second.id)).toEqual([worker.id]);
    expect(await budgetOf(worker.id)).toEqual({
      budget: 1_000_000,
      spent: 0,
      allotted: 0,
    });
    // The dollar went with the worker: the lead has $2 left as before, and the second its own $2.
    expect(await budgetOf(lead.id)).toEqual({
      budget: 5_000_000,
      spent: 1_000_000,
      allotted: 2_000_000,
    });
    expect(await budgetOf(second.id)).toEqual({
      budget: 2_000_000,
      spent: 0,
      allotted: 0,
    });
    // The second answers for it now: the lead no longer hands it on.
    expect((await reassign(lead, worker, second.id)).status).toBe(404);
  });

  it("the owner's list follows a moved agent's creator, handed on and taken back", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT, 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", READ, 1_000_000)));
    const second = madeOf(await makes(lead, body("second", GRANT, 2_000_000)));
    const all = [lead, worker, second];
    const below = async (who: Agent) =>
      (
        await send(
          ACCOUNTS.person,
          await verified(who.id, who.token),
          "GET",
          "/agents?tree=1&under=" + String(worker.id),
        )
      ).status;
    const creatorAtOwner = () =>
      within(
        ACCOUNTS.person,
        (c) => AgentsSql.selectOwned(c.sql, worker.id)?.creatorId,
      );
    expect([await below(lead), await below(second)]).toEqual([200, 403]);
    // Handed to the second, it's the second's to look below too; the lead still leads them both.
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    await settle(all);
    expect(await creatorAtOwner()).toBe(second.id);
    expect([await below(lead), await below(second)]).toEqual([200, 200]);
    // Taken back by its person, it's below neither agent any more.
    const adopted = await send(
      worker.id,
      await principalSeal("person", "session"),
      "PUT",
      "/creator",
      { creatorId: ACCOUNTS.person },
    );
    expect(adopted.status).toBe(200);
    await settle(all);
    expect(await creatorAtOwner()).toBe(ACCOUNTS.person);
    expect([await below(lead), await below(second)]).toEqual([403, 403]);
  });

  it("reads spend in bulk at the owner as at each agent, after a reassign and after an adopt (program #389)", async () => {
    await world();
    const person = await principalSeal("person", "session");
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        person,
        "POST",
        "/agents",
        body("lead", GRANT, 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", READ, 1_000_000)));
    // Without agents: write, the second is no deputy of the worker (#105): only its creator reads it.
    const { agents: _, ...scopes } = GRANT.scopes;
    const second = madeOf(
      await makes(lead, body("second", { ...GRANT, scopes }, 2_000_000)),
    );
    const all = [lead, worker, second];
    const ids = all.map((a) => a.id);
    // Which of the three each viewer may read: asked at the owner at once, and at each agent in turn.
    const readers = async (seal: string) => {
      const bulk = await send(
        ACCOUNTS.person,
        seal,
        "GET",
        "/budget/readers?ids=" + ids.join(","),
      );
      const oneByOne: number[] = [];
      for (const id of ids)
        if (
          field(
            (await send(id, seal, "GET", "/budget/reader")).body,
            "reader",
          ) === true
        )
          oneByOne.push(id);
      expect(field(bulk.body, "readers")).toEqual(oneByOne);
      return oneByOne;
    };
    const seen = async () => ({
      person: await readers(person),
      lead: await readers(await verified(lead.id, lead.token)),
      second: await readers(await verified(second.id, second.token)),
    });
    expect(await seen()).toEqual({
      person: ids,
      lead: ids,
      second: [second.id],
    });
    // Handed to the second, the worker is the second's to read too; the lead still leads them both.
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    await settle(all);
    expect(await seen()).toEqual({
      person: ids,
      lead: ids,
      second: [worker.id, second.id],
    });
    // Taken back by its person, it's the second's no longer; the lead, with agents: write, reads it
    // still, as a deputy of the person's agents (#105).
    const adopted = await send(worker.id, person, "PUT", "/creator", {
      creatorId: ACCOUNTS.person,
    });
    expect(adopted.status).toBe(200);
    await settle(all);
    expect(await seen()).toEqual({
      person: ids,
      lead: ids,
      second: [second.id],
    });
  });

  it("hands one with a budget to one with none: each goes on from its own (#105)", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT, 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", READ, 1_000_000)));
    // One with no budget, which the lead didn't make: its person's, adopted by the lead.
    const second = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("second", READ),
      ),
    );
    const adopted = await send(
      second.id,
      await verified(lead.id, lead.token),
      "PUT",
      "/creator",
      { creatorId: lead.id },
    );
    expect(adopted.status).toBe(200);
    await settle([{ ...lead, id: ACCOUNTS.person }, lead, worker, second]);
    // With none of its own, the second spends from its new maker's.
    expect(await within(second.id, (c) => LedgerSql.from(c))).toBe(lead.id);
    const moved = await reassign(lead, worker, second.id);
    expect(moved.status).toBe(202);
    await settle([lead, worker, second]);
    expect(await budgetOf(worker.id)).toMatchObject({ budget: 1_000_000 });
    expect(await within(worker.id, (c) => LedgerSql.from(c))).toBe(worker.id);
    expect(await within(second.id, (c) => LedgerSql.from(c))).toBe(lead.id);
  });

  it("refuses what isn't its to hand, the same agent, and a chain too deep", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT, 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", READ, 1_000_000)));
    const second = madeOf(await makes(lead, body("second", READ, 2_000_000)));
    const helper = madeOf(await makes(second, body("helper", READ, 500_000)));
    const status = async (answer: Promise<Answer>) => {
      const a = await answer;
      return [a.status, field(a.body, "type")];
    };
    expect(await status(reassign(lead, helper, second.id))).toEqual([
      404,
      "not-found",
    ]);
    expect(await status(reassign(lead, worker, helper.id))).toEqual([
      422,
      "invalid",
    ]);
    expect(await status(reassign(lead, worker, worker.id))).toEqual([
      422,
      "invalid",
    ]);
    // Another agent may not hand the lead's on.
    expect(
      (
        await send(
          lead.id,
          await verified(second.id, second.token),
          "POST",
          "/tree/children/" + String(worker.id) + "/reassign",
          { to: second.id },
        )
      ).status,
    ).toBe(403);
    await within(lead.id, (c) =>
      AgentsSql.rechain(
        c.sql,
        lead.id,
        ACCOUNTS.person,
        {
          creatorId: ACCOUNTS.person,
          chain: [ACCOUNTS.person, 9001, 9002, 9003, 9004, 9005, 9006],
        },
        Date.now(),
      ),
    );
    const deep = await reassign(lead, worker, second.id);
    expect([deep.status, String(field(deep.body, "message"))]).toEqual([
      422,
      "an agent's chain is at most 8 deep (this one would be 9)",
    ]);
    expect(await budgetOf(lead.id)).toEqual({
      budget: 5_000_000,
      spent: 0,
      allotted: 3_000_000,
    });
  });

  it("suspending an agent keeps its reports and their budgets, so a lift gives it back whole", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT, 5_000_000),
      ),
    );
    const middle = madeOf(await makes(lead, body("middle", GRANT, 3_000_000)));
    const one = madeOf(await makes(middle, body("one", READ, 1_000_000)));
    const two = madeOf(await makes(middle, body("two", READ, 500_000)));
    const gone = madeOf(await makes(middle, body("gone", READ, 500_000)));
    const all = [lead, middle, one, two, gone];
    const retired = await send(
      gone.id,
      await principalSeal("person", "session"),
      "POST",
      "/retire",
      { reason: null },
    );
    expect(retired.status).toBe(202);
    await settle(all);
    expect(await budgetOf(middle.id)).toEqual({
      budget: 3_000_000,
      spent: 0,
      allotted: 1_500_000,
    });
    const stopped = await send(
      middle.id,
      await principalSeal("person", "session"),
      "PUT",
      "/stop",
    );
    expect(stopped.status).toBe(200);
    await settle(all);
    // Nothing moves: its reports, their chains and budgets are as they were.
    const stands = async () => {
      for (const report of [one, two])
        expect(await treeOf(report.id)).toEqual({
          creatorId: middle.id,
          chain: [middle.id, lead.id, ACCOUNTS.person],
        });
      expect(await childrenOf(middle.id)).toEqual([one.id, two.id, gone.id]);
      expect(await childrenOf(lead.id)).toEqual([middle.id]);
      expect(await budgetOf(middle.id)).toEqual({
        budget: 3_000_000,
        spent: 0,
        allotted: 1_500_000,
      });
    };
    await stands();
    expect(
      (
        await send(
          middle.id,
          await principalSeal("person", "session"),
          "DELETE",
          "/stop",
        )
      ).status,
    ).toBe(204);
    await settle(all);
    await stands();
  });

  const grantOf = (id: number) =>
    within(id, (c) => AgentsSql.selectGrant(c.sql, id));
  /** Write on 501's contents alone. */
  const WRITER: Agents.Grant = {
    ...GRANT,
    scopes: { contents: "write" },
    repos: [501],
  };

  /** Their person chooses `grant` for the agent `id`, on the version it has. */
  const choose = async (id: number, grant: Agents.Grant) =>
    await send(id, await principalSeal("person", "session"), "PUT", "/grant", {
      grant,
      version: (await grantOf(id))?.version,
    });

  it("takes its new creator's choice once it arrives, not before (#105)", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT),
      ),
    );
    // The person chose that the second may only read 501; the worker writes it.
    const second = madeOf(await makes(lead, body("second", GRANT)));
    const worker = madeOf(await makes(lead, body("worker", WRITER)));
    expect((await choose(second.id, READ)).status).toBe(200);
    const chosen = await chosenAt(second.id);
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    // Nothing narrows it ahead of the move.
    expect(
      (await within(lead.id, (c) => TreeSql.selectMove(c.sql, worker.id)))
        ?.grant,
    ).toBeNull();
    // Only the lead's queue runs: the second hasn't told the worker its choice on arrival.
    for (let i = 0; i < 4; i++)
      if (!(await runDurableObjectAlarm(stub(lead.id)))) break;
    expect((await treeOf(worker.id))?.creatorId).toBe(second.id);
    expect(await grantOf(worker.id)).toEqual({ version: 0, grant: WRITER });
    expect(
      await within(lead.id, (c) => TreeSql.selectMove(c.sql, worker.id)),
    ).toBeUndefined();
    expect(await childrenOf(second.id)).toEqual([worker.id]);
    // Once the second runs, its choice reaches the worker, which holds it as its own.
    await settle([lead, second, worker]);
    expect(await grantOf(worker.id)).toEqual({
      version: 1,
      grant: { ...WRITER, scopes: { contents: "read" } },
    });
    expect(await chosenAt(worker.id)).toEqual(chosen);
  });

  it("keeps its own grant when its new creator holds no choice narrower than it", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT),
      ),
    );
    // The second reads 501 by its lead's word, not a person's: no choice narrower than GRANT.
    const second = madeOf(await makes(lead, body("second", READ)));
    const worker = madeOf(await makes(lead, body("worker", WRITER)));
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    await settle([lead, second, worker]);
    expect((await treeOf(worker.id))?.creatorId).toBe(second.id);
    expect(await grantOf(worker.id)).toEqual({ version: 0, grant: WRITER });
  });

  it("a move tried again after its report was rechained finishes, and its new creator's choice reaches it", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT),
      ),
    );
    const second = madeOf(await makes(lead, body("second", GRANT)));
    const worker = madeOf(await makes(lead, body("worker", WRITER)));
    expect((await choose(second.id, READ)).status).toBe(200);
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    // As if a step rechained it, and failed before the second heard it arrived.
    await within(worker.id, (c) =>
      AgentsSql.rechain(
        c.sql,
        worker.id,
        lead.id,
        {
          creatorId: second.id,
          chain: [second.id, lead.id, ACCOUNTS.person],
        },
        Date.now(),
      ),
    );
    await settle([lead, second, worker]);
    expect(
      await within(lead.id, (c) => TreeSql.selectMove(c.sql, worker.id)),
    ).toBeUndefined();
    expect(await childrenOf(lead.id)).toEqual([second.id]);
    expect(await childrenOf(second.id)).toEqual([worker.id]);
    // The second told it its choice on arrival.
    expect((await grantOf(worker.id))?.grant).toEqual({
      ...WRITER,
      scopes: { contents: "read" },
    });
  });

  it("a report reassigned to an organization's agent with no grant keeps its own: grants don't nest (#105)", async () => {
    await world();
    expect((await construct("org")).status).toBe(201);
    await setMembers("org", ["person"], []);
    const lead = madeOf(
      await send(
        ACCOUNTS.org,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT),
      ),
    );
    const worker = madeOf(
      await makes(lead, body("worker", WRITER), ACCOUNTS.org),
    );
    const second = madeOf(
      await makes(lead, body("second", READ), ACCOUNTS.org),
    );
    // The second holds no grant: an organization's agent with none covers read, never write. Neither
    // POST /agents nor PUT /grant leaves an agent's report with none, so it's written here, as an
    // agent left with none before its grant meant what it covers.
    await within(second.id, (c) =>
      AgentsSql.upsertGrant(c.sql, second.id, { version: 1, grant: null }),
    );
    const covers = await send(
      second.id,
      await principalSeal("person", "session"),
      "GET",
      "/grant",
    );
    expect(field(covers.body, "covers", "scopes")).toEqual({
      metadata: "read",
      contents: "read",
    });
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    await settle([lead, second, worker]);
    expect((await treeOf(worker.id))?.creatorId).toBe(second.id);
    expect(await childrenOf(second.id)).toEqual([worker.id]);
    // What the second covers bounds nothing; the person's choice, GRANT, holds it no narrower.
    expect(await grantOf(worker.id)).toEqual({ version: 0, grant: WRITER });
  });

  it("tells a report why it moved and who moved it, for a reassign and a pass up a stop wrote before suspending moved no one, not for a retirement", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT),
      ),
    );
    const second = madeOf(await makes(lead, body("second", READ)));
    const worker = madeOf(await makes(lead, body("worker", READ)));
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    const chain = [second.id, lead.id, ACCOUNTS.person];
    const sent = await within(lead.id, (c) => {
      const pending = TreeSql.selectMove(c.sql, worker.id);
      if (pending === undefined) throw new Error("no move");
      const passed: TreeSql.Move = {
        ...pending,
        toId: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
        kind: "passed",
        byId: ACCOUNTS.person,
        grant: null,
        cause: null,
      };
      const tree = AgentsSql.selectTree(c.sql, lead.id);
      if (tree === undefined) throw new Error("no tree");
      return {
        reassigned: TreeOps.rechainBodyOf(TreeOps.pendingMove(c, pending)),
        passed: TreeOps.rechainBodyOf(TreeOps.pendingMove(c, passed)),
        retired: TreeOps.rechainBodyOf(TreeOps.retireMove(tree, worker.id)),
      };
    });
    // The reassign's act goes with it: the lead's, on its own token.
    const anyString: unknown = expect.any(String);
    const cause = {
      act: anyString,
      by: {
        kind: "agent",
        id: lead.id,
        owner: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
      },
      admin: false,
      through: { kind: "token", id: anyString, session: null },
    };
    expect(sent).toEqual({
      reassigned: {
        to: second.id,
        chain,
        move: {
          kind: "reassigned",
          byId: lead.id,
          from: lead.id,
          cause,
        },
      },
      passed: {
        to: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
        move: {
          kind: "passed",
          byId: ACCOUNTS.person,
          from: lead.id,
          cause: null,
        },
      },
      retired: { to: ACCOUNTS.person, chain: [ACCOUNTS.person] },
    });
    expect(TreeOps.parseRechain(sent.reassigned)).toEqual(sent.reassigned);
    expect(TreeOps.parseRechain(sent.retired)).toEqual(sent.retired);
    expect(() =>
      TreeOps.parseRechain({ ...sent.retired, move: { kind: "retired" } }),
    ).toThrow();
    expect(TreeOps.parseRechain(sent.passed)).toEqual(sent.passed);
    expect(() =>
      TreeOps.parseRechain({
        ...sent.passed,
        move: { ...sent.passed.move, from: -1 },
      }),
    ).toThrow();
    // The child takes it: the move is carried out with it.
    await settle([lead, second, worker]);
    expect((await treeOf(worker.id))?.creatorId).toBe(second.id);
  });

  it("writes a moved report's creator to its audit log, in the reassign's act, copied to its home; a suspension moves nothing", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT, 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", READ, 1_000_000)));
    const second = madeOf(await makes(lead, body("second", READ, 2_000_000)));
    const all = [lead, worker, second];
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    await settle(all);
    const stopped = await send(
      second.id,
      await principalSeal("person", "session"),
      "PUT",
      "/stop",
    );
    expect(stopped.status).toBe(200);
    await settle(all);
    // Its creator's suspension leaves it where it is.
    expect((await treeOf(worker.id))?.creatorId).toBe(second.id);
    const entriesOf = (id: number) =>
      within(id, (c) => AuditSql.selectAfter(c.sql, 0, 10).map((r) => r.entry));
    // Its moves', past its token's from when it was made.
    const entries = (await entriesOf(worker.id)).filter(
      (e) => e.what === "creator",
    );
    const on = { kind: "agent", id: worker.id };
    const who = { kind: "account", id: worker.id };
    // Ids only.
    expect(
      entries.map((e) => [
        e.what,
        e.by?.id,
        e.from,
        e.who,
        e.on,
        e.before,
        e.after,
      ]),
    ).toEqual([
      [
        "creator",
        lead.id,
        { act: null, why: "reassigned" },
        who,
        on,
        { creator: lead.id },
        { creator: second.id },
      ],
    ]);
    // The act is the reassign's, by the lead on its own token.
    const [reassigned] = entries;
    expect(reassigned?.by?.kind).toBe("agent");
    expect(reassigned?.through?.kind).toBe("token");
    // Copied to its home, the person's Tenant, from its own queue.
    const copies = (
      await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
    ).filter(
      (s) =>
        s.path === "/audit/copies" &&
        field(s.body, "origin") === "a" + String(worker.id),
    );
    const sent = copies.flatMap((s): readonly unknown[] => {
      const list = field(s.body, "copies");
      return Array.isArray(list) ? (list as readonly unknown[]) : [];
    });
    expect(
      sent
        .map((c) => {
          const text = field(c, "entry");
          return typeof text === "string"
            ? field(JSON.parse(text), "what")
            : null;
        })
        .filter((what) => what === "creator"),
    ).toEqual(["creator"]);
    expect(await within(worker.id, (c) => AuditSql.drained(c.sql))).toBe(true);
  });

  it("keeps an agent's reports when its session sleeps, ends, or is ended for it, and when it's suspended", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", GRANT),
      ),
    );
    const middle = madeOf(await makes(lead, body("middle", GRANT)));
    const report = madeOf(await makes(middle, body("report", READ)));
    const all = [lead, middle, report];
    await within(middle.id, (c) => {
      SessionSql.insert(
        c.sql,
        {
          accountId: middle.id,
          id: "s1",
          runner: "r1",
          runnerOwnerId: ACCOUNTS.person,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
        },
        Date.now(),
      );
      c.sql.exec("UPDATE Session SET state = 'running' WHERE id = 's1'");
    });
    const moved = async (seq: number, state: "asleep" | "ended") =>
      (
        await send(
          middle.id,
          await serviceSeal("auth", "runner-queue/moved", { for: middle.id }),
          "POST",
          "/session/moved",
          {
            kind: "session/moved",
            agentId: middle.id,
            session: "s1",
            runner: "r1",
            seq,
            state,
            why: null,
            nativeId: "n-s1",
            workdir: "/work/middle",
            kept: null,
          },
        )
      ).status;
    const stays = async () => {
      await settle(all);
      expect((await treeOf(report.id))?.creatorId).toBe(middle.id);
      expect(await childrenOf(middle.id)).toEqual([report.id]);
    };
    expect(await moved(1, "asleep")).toBe(204);
    await stays();
    expect(await moved(2, "ended")).toBe(204);
    expect(
      await within(middle.id, (c) =>
        SessionSql.select(c.sql, { accountId: middle.id, id: "s1" }),
      ),
    ).toMatchObject({ state: "ended" });
    await stays();
    for (const [method, path] of [
      ["DELETE", "/session"],
      ["PUT", "/stop"],
    ] as const) {
      await send(
        middle.id,
        await principalSeal("person", "session"),
        method,
        path,
      );
      await stays();
    }
  });
});

describe("what an agent may start agents on (#236)", () => {
  const CAPS = {
    models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
    effort: "high",
  };
  const CAPPED: Agents.Grant = { ...GRANT, ...CAPS };
  const grantOf = (id: number) =>
    within(id, (c) => AgentsSql.selectGrant(c.sql, id));
  /** `as` starts `id` (no runner: past every check, it's refused for having none). */
  const startAs = async (id: number, as: string, over: object = {}) =>
    await send(id, as, "POST", "/session", {
      runner: "r-none",
      goal: null,
      message: null,
      role: null,
      fresh: true,
      resume: false,
      ...over,
    });

  it("a grant made before it, or left without it, may start agents on any", async () => {
    await world();
    const maker = await lead();
    const held = await grantOf(maker.id);
    expect(held?.grant?.models ?? null).toBeNull();
    expect(held?.grant?.effort ?? null).toBeNull();
    const worker = madeOf(await makes(maker, body("worker", READ)));
    const seal = await verified(maker.id, maker.token);
    const any = await startAs(worker.id, seal, {
      model: "claude-opus-5-5",
      effort: "max",
    });
    expect(field(any.body, "type")).not.toBe("forbidden");
  });

  it("keeps a grant's models and effort as given, and refuses what isn't one", async () => {
    await world();
    const maker = await lead(CAPPED);
    expect((await grantOf(maker.id))?.grant).toEqual(CAPPED);
    for (const bad of [
      { models: ["claude-sonnet-5-5", "--x"] },
      { models: "claude-sonnet-5-5" },
      { effort: "hihg" },
    ]) {
      const made = await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("bad", { ...GRANT, ...bad } as Agents.Grant),
      );
      expect(made.status, JSON.stringify(bad)).toBe(422);
    }
  });

  it("refuses a start past it, naming what's allowed; within it, or by its person, goes on", async () => {
    await world();
    const maker = await lead(CAPPED);
    const worker = madeOf(
      // Within its maker's, as its person chose; its own limits what it gives, never what it runs on.
      await makes(
        maker,
        body("worker", { ...READ, models: [], effort: "low" }),
      ),
    );
    const seal = await verified(maker.id, maker.token);
    const opus = await startAs(worker.id, seal, { model: "claude-opus-5-5" });
    expect([opus.status, field(opus.body, "message")]).toEqual([
      403,
      "mona/lead's grant doesn't let it start agents on this: model: claude-opus-5-5 (yours: Sonnet 5.5 (claude-sonnet-5-5), Haiku 5.5 (claude-haiku-5-5))",
    ]);
    // An alias isn't a name listed, and a word that isn't an effort isn't within one.
    expect((await startAs(worker.id, seal, { model: "sonnet" })).status).toBe(
      403,
    );
    const max = await startAs(worker.id, seal, { effort: "max" });
    expect(String(field(max.body, "message"))).toContain(
      "effort: max (yours: up to high)",
    );
    expect((await startAs(worker.id, seal, { effort: "hihg" })).status).toBe(
      403,
    );
    // Within it, the start goes on to what else is wrong with it.
    const within_ = await startAs(worker.id, seal, {
      model: "claude-sonnet-5-5",
      effort: "high",
    });
    expect(within_.status).not.toBe(403);
    // A person's start isn't held to any agent's grant.
    const person = await principalSeal("person", "session");
    const theirs = await startAs(worker.id, person, {
      model: "claude-opus-5-5",
      effort: "max",
    });
    expect(theirs.status).not.toBe(403);
    // What's chosen for it already counts as given at the next start the agent asks.
    expect(
      (
        await send(worker.id, person, "PUT", "/session/model", {
          model: "claude-opus-5-5",
        })
      ).status,
    ).toBe(200);
    expect((await startAs(worker.id, seal)).status).toBe(403);
  });

  it("holds an agent's own choice for one it may start, never a person's", async () => {
    await world();
    const maker = await lead(CAPPED);
    const worker = madeOf(
      await makes(maker, body("worker", { ...READ, ...CAPS })),
    );
    const seal = await verified(maker.id, maker.token);
    const choose = (as: string, b: object) =>
      send(worker.id, as, "PUT", "/session/model", b);
    const past = await choose(seal, { model: "claude-opus-5-5" });
    expect([past.status, field(past.body, "type")]).toEqual([403, "forbidden"]);
    expect(String(field(past.body, "message"))).toContain(
      "yours: Sonnet 5.5 (claude-sonnet-5-5), Haiku 5.5 (claude-haiku-5-5)",
    );
    expect(
      await within(worker.id, (c) =>
        SessionSql.selectModelChoice(c.sql, worker.id),
      ),
    ).toEqual({ model: null, effort: null });
    expect(
      (await choose(seal, { model: "claude-haiku-5-5", effort: "low" })).status,
    ).toBe(200);
    const person = await principalSeal("person", "session");
    expect((await choose(person, { effort: "max" })).status).toBe(200);
  });

  it("a person's choice of it reaches what its agents made, as the rest of a grant does", async () => {
    await world();
    const maker = await lead();
    // Its worker given more than the person later allows its maker: narrowed to what both allow.
    const worker = madeOf(
      await makes(
        maker,
        body("worker", {
          ...GRANT,
          models: ["claude-opus-5-5", "claude-sonnet-5-5"],
        }),
      ),
    );
    const helper = madeOf(await makes(maker, body("helper", GRANT)));
    const set = await send(
      maker.id,
      await principalSeal("person", "session"),
      "PUT",
      "/grant",
      { grant: CAPPED, version: (await grantOf(maker.id))?.version },
    );
    expect(set.status).toBe(200);
    await runDurableObjectAlarm(stub(maker.id));
    expect((await grantOf(worker.id))?.grant).toMatchObject({
      models: ["claude-sonnet-5-5"],
      effort: "high",
    });
    // One that said nothing, any, is given the list.
    expect((await grantOf(helper.id))?.grant).toMatchObject({
      models: CAPPED.models,
      effort: "high",
    });
    // And what it makes from now on is held to it, naming the field.
    const past = await makes(maker, body("past", GRANT));
    expect(past.status).toBe(403);
    expect(String(field(past.body, "message"))).toContain("models: any");
  });
});
