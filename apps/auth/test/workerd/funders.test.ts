// An organization's agents with agents: write funding another of its agents out of their own budgets
// (platform-lead's ask): each funder's part is kept apart, a funder lowers it by its own part alone, a
// person's lowering takes from the end of the order spend draws on, and a retire sends each funder
// what's left of its part. No dollar is counted twice or lost.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as BudgetMoneyOps from "../../src/budget/budget-money-ops.ts";
import * as Money from "./money.ts";
import type * as Budget from "../../src/budget/budget.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { construct, makeWorld, principalSeal, setMembers } from "./replay.ts";

const FUNDER: Agents.Grant = {
  scopes: { contents: "write", agents: "write" },
  repos: [501],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};
const PLAIN: Agents.Grant = { ...FUNDER, scopes: { contents: "write" } };

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

interface Agent {
  readonly id: number;
  readonly token: string;
  readonly seal: string;
}

const stub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path) at = Reflect.get(Object(at), key);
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

const person = async (): Promise<string> =>
  await principalSeal("person", "session");

/** The organization's person makes an agent of it, with a budget of `dollars`. */
async function ofOrg(
  name: string,
  grant: Agents.Grant,
  dollars: number,
): Promise<Agent> {
  const made = await send(ACCOUNTS.org, await person(), "POST", "/agents", {
    name,
    displayName: null,
    budget: dollars * 1e6,
    grant,
  });
  expect([made.status, field(made.body, "message")]).toEqual([201, undefined]);
  const id = field(made.body, "agent", "accountId");
  const token = field(made.body, "token", "token");
  if (typeof id !== "number" || typeof token !== "string")
    throw new Error("no agent");
  const verified = await send(id, token, "POST", "/verify", {
    aud: ["auth"],
    rid: "t",
    meter: null,
  });
  const seal = field(verified.body, "seal");
  if (typeof seal !== "string") throw new Error("not verified");
  return { id, token, seal };
}

async function inAgent<T>(
  id: number,
  f: (context: Account.Context) => T,
): Promise<T> {
  return await runInDurableObject(stub(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return f(context);
  });
}

const stateOf = async (id: number): Promise<Budget.State> =>
  await inAgent(id, (context) => Money.stateOf(context));

const spend = async (id: number, dollars: number): Promise<void> =>
  await inAgent(id, (context) => {
    Money.spent(context, dollars * 1e6);
  });

/** `funder` hands `target` `dollars` out of its own budget. */
const fund = async (
  funder: Agent,
  target: Agent,
  dollars: number,
): Promise<Answer> =>
  await send(
    funder.id,
    funder.seal,
    "PUT",
    "/budget/children/" + String(target.id),
    { amount: dollars * 1e6 },
  );

const set = async (
  target: Agent,
  seal: string,
  dollars: number,
  was: number,
): Promise<Answer> =>
  await send(target.id, seal, "PUT", "/budget", {
    budget: dollars * 1e6,
    was: was * 1e6,
  });

/** Run what `id` queued to send money back until none is left. */
async function sendsBack(id: number): Promise<void> {
  await send(id, await person(), "GET", "/budget");
  for (let i = 0; i < 12; i++) {
    const left = await runInDurableObject(
      stub(id),
      (_instance, state) =>
        state.storage.sql
          .exec(
            "UPDATE actor_queue SET scheduled = 0 WHERE type = 'budget/land' RETURNING messageId",
          )
          .toArray().length,
    );
    if (left === 0) return;
    await runDurableObjectAlarm(stub(id));
  }
  throw new Error("it never settles");
}

/** A funder's money: what it has, as dollars, and that it adds up to what it was given. */
async function money(agent: Agent): Promise<{
  readonly spent: number;
  readonly allotted: number;
  readonly headroom: number;
}> {
  const s = await stateOf(agent.id);
  return {
    spent: s.spent / 1e6,
    allotted: s.allotted / 1e6,
    headroom: ((s.budget ?? 0) - s.spent - s.allotted) / 1e6,
  };
}

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  expect((await construct("org")).status).toBe(201);
  await setMembers("org", ["person"], ["person"]);
});

describe("funding by an organization's agents", () => {
  it("keeps each funder's part, lowers by a funder's own part alone, and closes each as it retires", async () => {
    const target = await ofOrg("target", PLAIN, 2);
    const funders = [
      await ofOrg("f1", FUNDER, 10),
      await ofOrg("f2", FUNDER, 10),
      await ofOrg("f3", FUNDER, 10),
    ];
    for (const f of funders)
      expect((await fund(f, target, 1)).status, String(f.id)).toBe(200);
    expect(await stateOf(target.id)).toMatchObject({ budget: 5e6 });
    for (const f of funders)
      expect(await money(f)).toEqual({ spent: 0, allotted: 1, headroom: 9 });
    await spend(target.id, 2.5);

    // f2 asks for $0 and gets only its own part back: $4 is left, $1.50 to spend.
    const lowered = await set(target, funders[1]!.seal, 0, 5);
    expect([lowered.status, field(lowered.body, "state", "budget")]).toEqual([
      200, 4e6,
    ]);
    await sendsBack(target.id);
    expect(await money(funders[1]!)).toEqual({
      spent: 0,
      allotted: 0,
      headroom: 10,
    });
    // Raising isn't its to do here: that's out of its own budget, by funding.
    expect((await set(target, funders[1]!.seal, 6, 4)).status).toBe(422);

    // Retired, a person's agent keeps what it has left: what f1 and f3 gave is gone, and f2 has its own.
    // As tree-ops retire does, in its transaction.
    await inAgent(target.id, (context) =>
      context.storage.transactionSync(() => {
        BudgetMoneyOps.close(context, ACCOUNTS.person, Date.now());
        AccountSql.update(context.sql, {
          accountId: target.id,
          retiredAt: Date.now(),
        });
      }),
    );
    await sendsBack(target.id);
    for (const f of [funders[0]!, funders[2]!])
      expect(await money(f)).toEqual({ spent: 1, allotted: 0, headroom: 9 });
    expect(await money(funders[1]!)).toEqual({
      spent: 0,
      allotted: 0,
      headroom: 10,
    });
    // Retired again, as a retried request would be: nothing moves twice.
    await inAgent(target.id, (context) =>
      context.storage.transactionSync(() => {
        BudgetMoneyOps.close(context, ACCOUNTS.person, Date.now());
      }),
    );
    await sendsBack(target.id);
    expect((await money(funders[0]!)).headroom).toBe(9);
    expect((await money(funders[2]!)).headroom).toBe(9);
  });

  it("a person's lowering takes what people gave, then the funders' parts, newest first", async () => {
    const target = await ofOrg("target", PLAIN, 1);
    const f1 = await ofOrg("f1", FUNDER, 10);
    const f2 = await ofOrg("f2", FUNDER, 10);
    expect((await fund(f1, target, 1)).status).toBe(200);
    expect((await fund(f2, target, 1)).status).toBe(200);
    // The person adds $1: $4 in all.
    expect((await set(target, await person(), 4, 3)).status).toBe(200);
    // Lowered by $2.50: the $2 people gave, then $0.50 of f2's, the newer of the agents'.
    const lowered = await set(target, await person(), 1.5, 4);
    expect(field(lowered.body, "state", "budget")).toBe(1.5e6);
    await sendsBack(target.id);
    expect(await money(f2)).toEqual({
      spent: 0,
      allotted: 0.5,
      headroom: 9.5,
    });
    expect(await money(f1)).toEqual({ spent: 0, allotted: 1, headroom: 9 });
  });

  it("refuses an agent without agents: write, and takes none of its money", async () => {
    const target = await ofOrg("target", PLAIN, 1);
    const plain = await ofOrg("plain", PLAIN, 10);
    const refused = await fund(plain, target, 1);
    expect(refused.status).toBe(403);
    expect(await money(plain)).toEqual({ spent: 0, allotted: 0, headroom: 10 });
    expect(await stateOf(target.id)).toMatchObject({ budget: 1e6 });
    // Nor does it lower one it didn't fund.
    expect((await set(target, plain.seal, 0, 1)).status).toBe(403);
  });
});
