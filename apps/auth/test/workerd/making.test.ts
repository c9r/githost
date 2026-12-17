// POST /tree/making in workerd: what an agent's own Account decides when it makes another agent
// (tree-ops startMaking): its grant, the chain's depth and its budget, judged and settled together.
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
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import * as TreeSql from "../../src/tree/tree-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, principalSeal, serviceSeal } from "./replay.ts";

const CHILD = ACCOUNTS.agent + 100;

const OWN: Agents.Grant = {
  scopes: { contents: "write", issues: "read", agents: "write" },
  repos: [501, 502],
  refs: ["refs/heads/work/*"],
  paths: ["src/"],
  expiresAt: Date.UTC(2100, 0, 1),
  makesRepos: false,
};
const NARROWER: Agents.Grant = {
  ...OWN,
  scopes: { contents: "read" },
  repos: [501],
};

/** A person's choice of OWN for the maker. */
const CHOSEN: Agents.Chosen = {
  by: ACCOUNTS.person,
  at: Date.UTC(2026, 0, 1),
  grant: OWN,
};

const stub = () =>
  env.AccountDomain.getByName(
    Account.objectName({ accountId: ACCOUNTS.agent }),
  );

function inMaker<R>(run: (context: Account.Context) => R): Promise<R> {
  return runInDurableObject(stub(), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return run(context);
  });
}

/**
 * The maker (the fixtures' agent), with `grant`, the choice a person made for it (`chosen`, none by
 * default), and a budget of `budget` when one is given.
 */
async function maker(
  grant: Agents.Grant | null,
  budget: number | null = null,
  chosen: Agents.Chosen | null = null,
): Promise<void> {
  await makeWorld(AGENTS_FIXTURES.retire);
  await inMaker((context) => {
    AgentsSql.upsertGrant(context.sql, ACCOUNTS.agent, { version: 3, grant });
    AgentsSql.setChosen(context.sql, ACCOUNTS.agent, chosen);
  });
  if (budget === null) return;
  const funded = await send(
    await principalSeal("person", "session"),
    "POST",
    "/budget/fund",
    { amount: budget },
  );
  expect(funded.status).toBe(200);
}

async function send(
  seal: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await stub().fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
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

const asMaker = () => serviceSeal("auth", "tree", { for: ACCOUNTS.agent });

const making = async (
  grant: Agents.Grant | null,
  budget: number | null = null,
  childId = CHILD,
) =>
  await send(await asMaker(), "POST", "/tree/making", {
    childId,
    grant,
    budget,
  });

const message = (answer: { body: unknown }): unknown =>
  Reflect.get(Object(answer.body), "message");

const state = () =>
  inMaker((context) => ({
    allotted: Ledger.stateOf(LedgerSql.booksOf(context)).allotted,
    kinds: Ledger.linesOf(LedgerSql.booksOf(context))
      .toReversed()
      .map((e) => e.kind),
    children: TreeSql.pageChildren(context.sql, 0, 10),
  }));

describe("POST /tree/making", () => {
  it("records the child and answers its chain, the maker first, its grant and its maker's choice", async () => {
    await maker(OWN);
    expect(await making(NARROWER)).toEqual({
      status: 200,
      body: {
        chain: [ACCOUNTS.agent, ACCOUNTS.person],
        budgetId: ACCOUNTS.agent,
        grantVersion: 3,
        grant: NARROWER,
        chosen: null,
      },
    });
    expect(await state()).toEqual({
      allotted: 0,
      kinds: [],
      children: [CHILD],
    });
  });

  it("gives the child its maker's grant as it stands when none is asked, null staying null (#105)", async () => {
    await maker(OWN, null, CHOSEN);
    expect(await making(null)).toEqual({
      status: 200,
      body: {
        chain: [ACCOUNTS.agent, ACCOUNTS.person],
        budgetId: ACCOUNTS.agent,
        grantVersion: 3,
        grant: OWN,
        chosen: CHOSEN,
      },
    });
    await maker(null);
    expect(await making(null)).toEqual({
      status: 200,
      body: {
        chain: [ACCOUNTS.agent, ACCOUNTS.person],
        budgetId: ACCOUNTS.agent,
        grantVersion: 3,
        grant: null,
        chosen: null,
      },
    });
  });

  it("gives past its own grant: grants don't nest (#105)", async () => {
    // Its own grant narrowed by an agent since its person chose OWN: the choice is what holds.
    const narrowed: Agents.Grant = {
      ...NARROWER,
      scopes: { contents: "read", agents: "write" },
    };
    await maker(narrowed, null, CHOSEN);
    expect(await making(OWN)).toMatchObject({
      status: 200,
      body: { grant: OWN, chosen: CHOSEN },
    });
    // No choice made for it: nothing holds what it gives, here wider than its own in every field.
    await maker(narrowed);
    expect(
      (
        await making(
          {
            ...OWN,
            scopes: { administration: "write" },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            makesRepos: true,
          },
          null,
          CHILD + 1,
        )
      ).status,
    ).toBe(200);
  });

  it("refuses a grant beyond its maker's choice in any field, naming it, and records nothing", async () => {
    await maker(OWN, null, CHOSEN);
    const wider: [Partial<Agents.Grant>, string][] = [
      [{ scopes: { issues: "write" } }, "issues: write (yours: read)"],
      [
        { scopes: { administration: "read" } },
        "administration: read (yours: none)",
      ],
      [{ repos: [501, 999] }, "repos: 999"],
      [{ repos: "all" }, "repos: all"],
      [{ refs: null }, "refs: every ref (yours: refs/heads/work/*)"],
      [
        { refs: ["refs/heads/main"] },
        "refs: refs/heads/main (yours: refs/heads/work/*)",
      ],
      [{ paths: null }, "paths: every path (yours: src/)"],
      [{ paths: ["docs/"] }, "paths: docs/ (yours: src/)"],
      [
        { expiresAt: null },
        "expires_at: never (yours: 2100-01-01T00:00:00.000Z)",
      ],
      [{ makesRepos: true }, "makesRepos: true"],
    ];
    for (const [change, excess] of wider) {
      const answer = await making({ ...NARROWER, ...change });
      expect([
        answer.status,
        Reflect.get(Object(answer.body), "type"),
        Reflect.get(Object(answer.body), "code"),
      ]).toEqual([403, "chosen", "agent_grant"]);
      expect(String(message(answer))).toContain("(" + excess + ")");
    }
    expect((await state()).children).toEqual([]);
    // A folder inside one of its choice's is within it.
    expect((await making({ ...NARROWER, paths: ["src/api/"] })).status).toBe(
      200,
    );
  });

  it("bounds nothing for a maker with no grant, and refuses one whose grant has ended", async () => {
    await maker(null);
    expect((await making({ ...OWN, repos: "all" })).status).toBe(200);
    await inMaker((context) => {
      AgentsSql.upsertGrant(context.sql, ACCOUNTS.agent, {
        version: 4,
        grant: { ...OWN, expiresAt: 1 },
      });
    });
    const ended = await making({ ...NARROWER, expiresAt: 1 }, null, CHILD + 1);
    expect(ended.status).toBe(403);
    expect((await state()).children).toEqual([CHILD]);
  });

  it("makes an eighth level and refuses a ninth", async () => {
    await maker(OWN);
    const deep = async (above: number) => {
      const chain = Array.from({ length: above }, (_, i) => 9000 + i);
      await inMaker((context) => {
        context.sql.exec(
          "UPDATE AgentTree SET chain = ? WHERE accountId = ?",
          JSON.stringify(chain),
          ACCOUNTS.agent,
        );
      });
    };
    await deep(7);
    expect((await making(NARROWER)).status).toBe(200);
    await deep(8);
    const ninth = await making(NARROWER, null, CHILD + 1);
    expect([ninth.status, message(ninth)]).toEqual([
      422,
      "an agent's chain is at most 8 deep (this one would be 9)",
    ]);
  });

  it("refuses a revoked maker and a retired one", async () => {
    for (const column of ["revokedAt", "retiredAt"]) {
      await maker(OWN);
      await runInDurableObject(stub(), (_instance, storage) => {
        storage.storage.sql.exec(
          "UPDATE Account SET " + column + " = 1 WHERE accountId = ?",
          ACCOUNTS.agent,
        );
      });
      expect((await making(NARROWER)).status, column).toBe(403);
    }
  });

  it("gives a budget out of what its maker's has left, and never more; one with none spends from its maker's", async () => {
    await maker(OWN, 5_000_000);
    expect((await making(NARROWER, null, CHILD + 2)).status).toBe(200);
    // Two at once can't spend the same dollar: one is made, the other told what's left.
    const both = await Promise.all([
      making(NARROWER, 3_000_000),
      making(NARROWER, 3_000_000, CHILD + 1),
    ]);
    expect(both.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 422]);
    const [short] = both.filter((r) => r.status === 422);
    expect(message({ body: short?.body })).toBe(
      "budget: at most $2.00 now: it comes out of the budget mona/scout spends from, which has no more left",
    );
    // Which refusal it is, for a program to act on: more budget, or less asked.
    expect(Reflect.get(Object(short?.body), "code")).toBe("budget_limit");
    expect(await state()).toMatchObject({
      allotted: 3_000_000,
      kinds: ["allot", "set"],
    });
  });

  it("allots once however often it's asked, refuses another amount, and gives it back once", async () => {
    await maker(OWN, 5_000_000);
    for (let i = 0; i < 2; i++)
      expect((await making(NARROWER, 2_000_000)).status).toBe(200);
    expect((await making(NARROWER, 1_000_000)).status).toBe(422);
    expect((await state()).allotted).toBe(2_000_000);
    const cancel = async () =>
      (
        await send(
          await asMaker(),
          "DELETE",
          "/tree/making/" + String(CHILD),
          null,
        )
      ).status;
    expect([await cancel(), await cancel()]).toEqual([204, 404]);
    await runDurableObjectAlarm(stub());
    expect(await state()).toEqual({
      allotted: 0,
      kinds: ["returned", "allot", "set"],
      children: [],
    });
  });

  it("is auth's alone, acting for the maker", async () => {
    await maker(OWN);
    const body = { childId: CHILD, grant: NARROWER, budget: null };
    for (const seal of [
      await principalSeal("agent", "session"),
      await serviceSeal("api", "tree", { for: ACCOUNTS.agent }),
      await serviceSeal("auth", "tree", { for: ACCOUNTS.person }),
    ]) {
      const answer = await send(seal, "POST", "/tree/making", body);
      expect([401, 403]).toContain(answer.status);
    }
    expect((await state()).children).toEqual([]);
  });
});
