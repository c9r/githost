// Agents that make agents, end to end in workerd: POST /agents at the owner's Account, asked with the
// making agent's own credentials as auth verifies them (a full token, its session's, a fine-grained
// one), down to the child's own Account and back up (a revoke, a half-made creation, a budget).
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as BudgetOps from "../../src/budget/budget-ops.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TreeSql from "../../src/tree/tree-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  runnerSeal,
  stubOf,
} from "./replay.ts";

const GRANT: Agents.Grant = {
  scopes: { contents: "write", issues: "write" },
  repos: [501, 502],
  refs: null,
  paths: null,
  expiresAt: null,
};
const READ: Agents.Grant = {
  ...GRANT,
  scopes: { contents: "read" },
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
    // Its own token works, and it can make one below it, no wider than itself.
    const third = await makes(worker, body("helper", READ));
    expect(field(third.body, "chain")).toEqual([
      worker.id,
      maker.id,
      ACCOUNTS.person,
    ]);
    const wide = await makes(worker, body("wide", GRANT));
    expect(wide.status).toBe(422);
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

  it("not on a fine-grained token, nor for another owner, nor without a grant", async () => {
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
    const none = await makes(maker, body("c", null));
    expect([none.status, field(none.body, "message")]).toEqual([
      422,
      "an agent making an agent gives it a grant: {permissions, repositories, refs?, paths?, expires_at?} within its own",
    ]);
  });

  it("refused, it leaves nothing behind: the name is free for its person", async () => {
    await world();
    const maker = await lead(READ);
    const wide = await makes(maker, body("worker", GRANT));
    expect(wide.status).toBe(422);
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
    for (const [budget, said] of [
      [null, "what it has left ($3.00)"],
      [4_000_000, "more than this agent has left ($3.00)"],
    ] as const) {
      const answer = await makes(maker, body("more", READ, budget));
      expect(answer.status).toBe(422);
      expect(String(field(answer.body, "message"))).toContain(said);
    }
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
      BudgetOps.spend(c, 500_000, [], "s1", Date.now());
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
    // $1.50 came back, $0.50 was spent, and the helper, the lead's now, holds its dollar.
    expect(await within(maker.id, BudgetOps.stateOf)).toMatchObject({
      budget: 5_000_000,
      spent: 500_000,
      allotted: 1_000_000,
    });
    expect(
      await within(helper.id, (c) => ({
        creatorId: AgentsSql.selectTree(c.sql, helper.id)?.creatorId,
        budget: BudgetOps.stateOf(c).budget,
      })),
    ).toEqual({ creatorId: maker.id, budget: 1_000_000 });
    await retires(helper);
    expect(await within(maker.id, BudgetOps.stateOf)).toMatchObject({
      budget: 5_000_000,
      spent: 500_000,
      allotted: 0,
    });
    expect(
      await within(
        maker.id,
      ),
    ).toBe(2);
  });
});
