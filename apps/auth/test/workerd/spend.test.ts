// Spend (V9) beyond its fixtures: what's spent written once to the one budget an agent spends from, a
// budget used up once and funded back, handed on down the tree and returned, its ledger paged; and each
// route's calls counted against its row in routes.ts.
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, inject, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import {
  AccountDomain,
  alarmSubrequests,
} from "../../src/account/account-domain.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as BudgetOps from "../../src/budget/budget-ops.ts";
import * as BudgetMoneyOps from "../../src/budget/budget-money-ops.ts";
import * as BudgetSpendOps from "../../src/budget/budget-spend-ops.ts";
import * as BudgetToldOps from "../../src/budget/budget-told-ops.ts";
import type * as Budget from "../../src/budget/budget.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import type { Env } from "../../src/cloudflare.ts";
import type { Caller } from "../../src/route-guard.ts";
import { ACCOUNT_ROUTES, maxSubrequests } from "../../src/routes.ts";
import * as AccountActor from "../../src/account/account-actor.ts";
import { maxCost } from "@githost/lib/queue-ops";
import type * as Session from "../../src/session/session.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as UsageCauseOps from "../../src/usage/usage-cause-ops.ts";
import * as UsageGoalOps from "../../src/usage/usage-goal-ops.ts";
import * as UsageOps from "../../src/usage/usage-ops.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  rawToken,
  sentTo,
  serviceSeal,
  setChain,
  setMembers,
  stubOf,
} from "./replay.ts";

/**
 * The world: the agent, its person owner, a stranger and an administrator; the agent's session
 * `s1` live on the person's runner, so its reports count.
 */
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.usageGoalsStranger);
  const made = await construct("person");
  if (made.status !== 201) throw new Error(await made.text());
  await inAgent(ACCOUNTS.agent, (context) => {
    SessionSql.insert(
      context.sql,
      {
        accountId: ACCOUNTS.agent,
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
  });
}

/** A call to one of the world's Accounts as `as`, answered as status and JSON. */
async function call(
  account: number,
  as: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: account }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + as,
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

/** A matcher, typed (vitest types it `any`). */
const anyNumber: unknown = expect.any(Number);

const seal = (as: FixtureAccount): Promise<string> =>
  principalSeal(as, "session");

/** One turn on claude-opus-5-5: 4 micro-dollars an input token, 20 an output one. */
const turn = (id: string, at: number, output: number): Session.Turn => ({
  turn: id,
  state: "working",
  at,
  usage: [
    {
      model: "claude-opus-5-5",
      input: 0,
      output,
      cacheCreation: 0,
      cacheRead: 0,
      cacheCreation1h: 0,
    },
  ],
});

async function report(
  turns: readonly Session.Turn[],
  session = "s1",
): Promise<{ status: number; body: unknown }> {
  return await call(
    ACCOUNTS.agent,
    await seal("agent"),
    "POST",
    "/session/usage",
    {
      session,
      turns,
    },
  );
}

/** The agent's budget as a person's fund left it. */
async function funded(budget: number): Promise<void> {
  const answer = await call(
    ACCOUNTS.agent,
    await seal("person"),
    "POST",
    "/budget/fund",
    { amount: budget },
  );
  expect(answer.status).toBe(200);
}

function inAgent<R>(
  id: number,
  run: (context: Account.Context) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: id })),
    async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return await run(context);
    },
  );
}

/** Run `id`'s queued messages of `types` now, and what they queue, until none is left. */
async function runs(id: number, ...types: readonly string[]): Promise<void> {
  const stub = env.AccountDomain.getByName(
    Account.objectName({ accountId: id }),
  );
  for (let i = 0; i < 20; i++) {
    const left = await runInDurableObject(stub, async (_instance, state) => {
      const { sql } = state.storage;
      if (
        sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM sqlite_master WHERE name = 'actor_queue'",
          )
          .one().n === 0
      )
        return 0;
      const due = sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type IN (" +
            types.map(() => "?").join(", ") +
            ") RETURNING messageId",
          ...types,
        )
        .toArray().length;
      if (due > 0) await state.storage.setAlarm(Date.now());
      return due;
    });
    if (left === 0) return;
    await runDurableObjectAlarm(stub);
  }
  throw new Error("it never settles");
}

/** What `id` is to be told of its budget, told. */
const told = (id: number): Promise<void> => runs(id, "budget/tell");

/** An agent's ledger, newest first, as a page reads it. */
const ledgerOf = async (id: number): Promise<readonly Budget.Line[]> =>
  await inAgent(id, (context) =>
    Ledger.linesOf(LedgerSql.booksOf(context)).toReversed(),
  );

/** An agent's own ledger, added up. */
const stateOf = async (id: number): Promise<Budget.State> =>
  await inAgent(id, (context) => Ledger.stateOf(LedgerSql.booksOf(context)));

/** `id` spends `microUsd`, from whichever budget it spends from; how that one stands after it. */
const spendMicros = async (
  id: number,
  microUsd: number,
  session = "s1",
): Promise<Budget.Standing> =>
  await inAgent(id, async (context) => {
    const { accountId } = context.entity;
    return await BudgetSpendOps.spend(
      context,
      "test",
      [
        {
          ...Ledger.moneyEntry({
            id: "call:" + crypto.randomUUID(),
            kind: "open",
            at: Date.now(),
            microUsd: -microUsd,
            agentId: accountId,
          }),
          kind: "spend",
          session,
          model: "claude-opus-5-5",
        },
      ],
      null,
    );
  });

/** A person gives `id` a budget of its own, without a word to it. */
const given = async (id: number, dollars: number): Promise<void> => {
  await inAgent(id, (context) =>
    context.storage.transactionSync(() => {
      BudgetMoneyOps.receive(
        context,
        Ledger.moneyEntry({
          id: "fund:" + crypto.randomUUID(),
          kind: "transfer",
          at: Date.now(),
          microUsd: dollars * 1e6,
          agentId: id,
          byId: ACCOUNTS.person,
        }),
        Date.now(),
      );
    }),
  );
};

/** `id` retires: its budget closes, and what that set off lands. */
const retires = async (id: number): Promise<void> => {
  await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: id })),
    (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      const now = Date.now();
      state.storage.transactionSync(() => {
        BudgetMoneyOps.close(context, ACCOUNTS.person, now);
        AccountSql.update(state.storage.sql, { accountId: id, retiredAt: now });
      });
      instance.context = undefined;
    },
  );
  await runs(id, "budget/land");
};

async function deliveries(id: number): Promise<unknown[]> {
  await told(id);
  // As an Inbox takes them: one told twice, by its event, is heard once.
  const heard = new Map<unknown, unknown>();
  for (const { path, body } of await sentTo(
    env.InboxDomain,
    "i" + String(id),
  )) {
    const event = field(body, "event");
    if (path === "/deliver" && !heard.has(event)) heard.set(event, body);
  }
  return [...heard.values()];
}

/** A child agent of the world's agent (or of `creatorId`), made afresh at `id`. */
async function child(
  id: number,
  creatorId: number,
  above: readonly number[] = [],
): Promise<void> {
  for (const stub of [
    env.AccountDomain.getByName(Account.objectName({ accountId: id })),
    env.InboxDomain.getByName("i" + String(id)),
  ])
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAll();
      if (instance instanceof AccountDomain) {
        instance.context = undefined;
        instance.schema.forget();
      }
    });
  const body: Account.CreateBody = {
    accountId: id,
    login: "mona/child" + String(id),
    type: "Bot",
    name: "child",
    ownerId: ACCOUNTS.person,
    grant: null,
    creatorId,
    chain:
      creatorId === ACCOUNTS.person
        ? [ACCOUNTS.person]
        : [creatorId, ...above, ACCOUNTS.person],
  };
  const made = await call(
    id,
    await serviceSeal("auth", "create", { for: id }),
    "POST",
    "/",
    body,
  );
  expect(made.status).toBe(201);
}

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

describe("usage", () => {
  it("records each turn once: a retried report counts once and answers the same", async () => {
    await world();
    const first = await report([turn("t1", 1, 10), turn("t2", 2, 5)]);
    const again = await report([turn("t1", 1, 10), turn("t2", 2, 5)]);
    expect(first).toEqual(again);
    expect(field(first.body, "budget", "spent")).toBe(300);
    expect(await ledgerOf(ACCOUNTS.agent)).toMatchObject([
      { kind: "spend", amount: 300, session: "s1", output: 15 },
    ]);
    const rows = await inAgent(ACCOUNTS.agent, (context) =>
      context.sql.exec("SELECT id, microUsd FROM Ledger ORDER BY id").toArray(),
    );
    expect(rows).toEqual([
      { id: "turn:s1:t1:claude-opus-5-5", microUsd: -200 },
      { id: "turn:s1:t2:claude-opus-5-5", microUsd: -100 },
    ]);
  });

  it("keeps what it used and spent by day and model, its helpers' with its own", async () => {
    await world();
    await funded(10_000_000);
    const now = Date.now();
    const today = Ledger.dayOf(now);
    // Earlier today, or just now at midnight; and one a day before that, which closes into its day.
    const two = turn("day-2", now, 500);
    const [used] = two.usage;
    if (used === undefined) throw new Error("no usage");
    await report([
      {
        ...two,
        usage: [
          { ...used, input: 10, cacheCreation: 20, cacheRead: 30 },
          { ...used, output: 2_000 },
        ],
      },
      // A clock that's years off counts today.
      turn("day-3", 5, 100),
    ]);
    const yesterday = Ledger.dayOf(now - Ledger.DAY_MS);
    await inAgent(ACCOUNTS.agent, (context) => {
      context.storage.transactionSync(() =>
        LedgerSql.append(context, {
          ...Ledger.moneyEntry({
            id: "day:one",
            kind: "open",
            at: now - Ledger.DAY_MS,
            microUsd: -20_000,
            agentId: ACCOUNTS.agent,
          }),
          kind: "spend",
          model: "claude-opus-5-5",
          output: 1_000,
        }),
      );
    });
    const answer = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "GET",
      "/usage/days?days=2",
      null,
    );
    expect(answer.status).toBe(200);
    const model = "claude-opus-5-5";
    expect(answer.body).toEqual({
      days: [
        {
          day: today,
          microUsd: 52_000 + 40 + 100 + 6,
          models: [{ model, uncached: 30, cached: 30, output: 2_600 }],
        },
        {
          day: yesterday,
          microUsd: 20_000,
          models: [{ model, uncached: 0, cached: 0, output: 1_000 }],
        },
      ],
    });
    const stranger = await call(
      ACCOUNTS.agent,
      await seal("stranger"),
      "GET",
      "/usage/days",
      null,
    );
    expect(stranger.status).toBe(403);
  });

  it("closes days gone by into one entry each, and nothing a page reads changes", async () => {
    await world();
    await funded(10_000_000);
    const now = Date.now();
    const old = now - 4 * Ledger.DAY_MS;
    const spend = (id: string, at: number, goal: string | null) =>
      inAgent(ACCOUNTS.agent, (context) => {
        context.storage.transactionSync(() =>
          LedgerSql.append(context, {
            ...Ledger.moneyEntry({
              id,
              kind: "open",
              at,
              microUsd: -20,
              agentId: ACCOUNTS.agent,
            }),
            kind: "spend",
            session: "s1",
            goal,
            model: "claude-opus-5-5",
            output: 1,
          }),
        );
      });
    for (let i = 0; i < 5; i++) await spend("call:" + String(i), old + i, null);
    await spend("call:goal", old + 9, "mona/notes#7");
    await spend("call:new", now, null);
    const read = async () => ({
      ledger: await ledgerOf(ACCOUNTS.agent),
      state: await stateOf(ACCOUNTS.agent),
      days: (
        await call(
          ACCOUNTS.agent,
          await seal("person"),
          "GET",
          "/usage/days",
          null,
        )
      ).body,
      goals: (
        await call(
          ACCOUNTS.agent,
          await seal("person"),
          "GET",
          "/usage/goals",
          null,
        )
      ).body,
    });
    const spends = () =>
      inAgent(ACCOUNTS.agent, (context) =>
        context.sql
          .exec<{ id: string }>(
            "SELECT id FROM Ledger WHERE kind = 'spend' ORDER BY id",
          )
          .toArray()
          .map((r) => r.id),
      );
    const before = await read();
    expect(await spends()).toHaveLength(7);
    // The next spend finds them old, and queues the closing.
    await inAgent(ACCOUNTS.agent, (context) =>
      BudgetSpendOps.spend(
        context,
        "test",
        [
          {
            ...Ledger.moneyEntry({
              id: "call:none",
              kind: "open",
              at: now,
              microUsd: 0,
              agentId: ACCOUNTS.agent,
            }),
            kind: "spend",
            session: "s1",
            model: "claude-opus-5-5",
          },
        ],
        null,
      ),
    );
    await runs(ACCOUNTS.agent, "budget/close");
    const after = await spends();
    expect(after.filter((id) => id.startsWith("day:"))).toHaveLength(2);
    expect(after).toContain("call:new");
    expect(after).toHaveLength(4);
    expect(await read()).toEqual(before);
    // Again, with one more that came late for that day: it joins the day's.
    await spend("call:late", old + 20, null);
    await inAgent(ACCOUNTS.agent, (context) => {
      BudgetSpendOps.receiveClose(context);
      BudgetSpendOps.receiveClose(context);
    });
    expect(await spends()).toHaveLength(4);
    expect((await stateOf(ACCOUNTS.agent)).spent).toBe(8 * 20);
  });

  it("counts a report's turns for the goal its session had then, and those with none as not said", async () => {
    await world();
    const goal = async (g: Session.Goal): Promise<number> =>
      await inAgent(
        ACCOUNTS.agent,
        (context) =>
          context.sql
            .exec(
              "UPDATE Session SET goal = ? WHERE id = 's1' RETURNING id",
              JSON.stringify(g),
            )
            .toArray().length,
      );
    await report([turn("t1", 1, 1)]); // 20, before it had a goal
    expect(await goal({ repo: "mona/notes", number: 7 })).toBe(1);
    await report([turn("t2", 2, 3), turn("t3", 3, 2)]); // 60 + 40
    await goal({ repo: "mona/notes", path: "issues/plan.md" });
    await report([turn("t4", 4, 1)]); // 20
    await report([turn("t4", 4, 1)]); // a retry counts once
    const top = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "GET",
      "/usage/goals?limit=1",
      null,
    );
    expect(top.body).toEqual({
      goals: [
        {
          goal: "mona/notes#7",
          microUsd: 100,
          firstAt: anyNumber,
          lastAt: anyNumber,
        },
      ],
      others: 20,
      notSaid: 20,
      total: 140,
    });
  });

  it("tells a goal's repository what was spent on it, and keeps a goal it refuses under its name", async () => {
    await world();
    const REPO = 4242;
    await env.directory
      .prepare(
        "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, 'notes', 'notes', 1, 'ready', 1)",
      )
      .bind(REPO, ACCOUNTS.person)
      .run();
    const goal = async (g: Session.Goal): Promise<void> => {
      await inAgent(ACCOUNTS.agent, (context) => {
        context.sql.exec(
          "UPDATE Session SET goal = ? WHERE id = 's1'",
          JSON.stringify(g),
        );
      });
    };
    const queued = async (): Promise<unknown[]> =>
      await inAgent(ACCOUNTS.agent, (context) =>
        context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'usage/goal' ORDER BY messageId",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      );
    const tell = async (key: string): Promise<void> => {
      await inAgent(ACCOUNTS.agent, async (context) => {
        await UsageGoalOps.tellGoal(context, {
          type: "usage/goal",
          goal: key,
          agentId: ACCOUNTS.agent,
          chain: [ACCOUNTS.person],
        });
      });
    };
    // Words alone stay here; an issue's goal is queued once however many reports wait on it.
    await goal({ text: "tidy the docs" });
    await report([turn("t1", 1, 1)]);
    expect(await queued()).toEqual([]);
    await goal({ repo: "mona/notes", number: 7 });
    await report([turn("t2", 2, 3)]);
    await report([turn("t3", 3, 2)]);
    expect(await queued()).toEqual([
      {
        type: "usage/goal",
        goal: "mona/notes#7",
        agentId: ACCOUNTS.agent,
        chain: [ACCOUNTS.person],
      },
    ]);
    // Sent: what it has spent there so far, to the repository's object, as auth acting for the agent.
    await tell("mona/notes#7");
    const sent = (await sentTo(env.RepoDomain, "r" + String(REPO))).filter(
      (s) => s.path === "/spend/goal",
    );
    // With its chain, so it reaches the repository as its own seal would.
    expect(sent.map((s) => s.body)).toEqual([
      {
        ownerId: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
        budgetId: ACCOUNTS.agent,
        issue: { number: 7 },
        microUsd: 100,
        at: anyNumber,
      },
    ]);
    // Refused there (no such issue, or the agent can't read there): kept here under its goal.
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(REPO)),
      async (_i, state) => {
        await state.storage.put("refuseSpend", true);
      },
    );
    await tell("mona/notes#7");
    // A repository that isn't there: the same.
    await goal({ repo: "mona/gone", path: "issues/x.md" });
    await report([turn("t4", 4, 1)]);
    await tell("mona/gone:issues/x.md");
    const goals = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "GET",
      "/usage/goals?limit=5",
      null,
    );
    // Each stays what the agent was set on, as it named it: the refused issue and the missing
    // repository too, told again at the next report (a refusal from a bug clears once it's fixed).
    expect(goals.body).toMatchObject({
      // Two spent the same, in either order.
      goals: expect.arrayContaining([
        expect.objectContaining({ goal: "mona/notes#7", microUsd: 100 }),
        expect.objectContaining({ goal: '"tidy the docs"', microUsd: 20 }),
        expect.objectContaining({
          goal: "mona/gone:issues/x.md",
          microUsd: 20,
        }),
      ]) as unknown,
      notSaid: 0,
      total: 140,
    });
    // The next report on a refused goal asks its repository again.
    await goal({ repo: "mona/notes", number: 7 });
    await report([turn("t5", 5, 1)]);
    expect(await queued()).toContainEqual({
      type: "usage/goal",
      goal: "mona/notes#7",
      agentId: ACCOUNTS.agent,
      chain: [ACCOUNTS.person],
    });
  });

  it("tells a rule's repository what the sessions it started spent, the whole session long (githost#114)", async () => {
    await world();
    const REPO = 4343;
    const queued = async (): Promise<unknown[]> =>
      await inAgent(ACCOUNTS.agent, (context) =>
        context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'usage/cause' ORDER BY messageId",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      );
    // Started by hand: no rule to tell.
    await report([turn("t1", 1, 1)]);
    expect(await queued()).toEqual([]);
    const cause: Session.Cause = {
      kind: "mod",
      repo: { repoId: REPO, name: "mona/notes" },
      run: 3,
      hook: "staleStatus",
      event: "schedule",
      subject: { type: "schedule", id: "staleStatus" },
      by: { accountId: ACCOUNTS.person, login: "mona" },
      brought: false,
    };
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql.exec(
        "UPDATE Session SET cause = ? WHERE id = 's1'",
        JSON.stringify(cause),
      );
    });
    // Queued once however many reports wait on it, and counted after a goal changes too.
    await report([turn("t2", 2, 3)]);
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql.exec(
        "UPDATE Session SET goal = ? WHERE id = 's1'",
        JSON.stringify({ text: "something else" }),
      );
    });
    await report([turn("t3", 3, 2)]);
    expect(await queued()).toEqual([
      {
        type: "usage/cause",
        rule: String(REPO) + ":mod:staleStatus",
        agentId: ACCOUNTS.agent,
      },
    ]);
    await inAgent(ACCOUNTS.agent, async (context) => {
      await UsageCauseOps.tellCause(context, {
        type: "usage/cause",
        rule: String(REPO) + ":mod:staleStatus",
        agentId: ACCOUNTS.agent,
      });
    });
    const sent = (await sentTo(env.RepoDomain, "r" + String(REPO))).filter(
      (s) => s.path === "/spend/rule",
    );
    expect(sent.map((s) => s.body)).toEqual([
      {
        ownerId: ACCOUNTS.person,
        budgetId: ACCOUNTS.agent,
        kind: "mod",
        rule: "staleStatus",
        microUsd: 100,
        at: anyNumber,
      },
    ]);
  });

  it("keeps the session's activity at its latest turn by the turn's own time", async () => {
    await world();
    await report([{ ...turn("t2", 20, 1), state: "idle" }]);
    // An older turn sent late is counted, but doesn't say what the session is doing now.
    await report([{ ...turn("t1", 10, 1), state: "working" }]);
    const doing = await inAgent(
      ACCOUNTS.agent,
      (context) =>
        SessionSql.select(context.sql, { accountId: ACCOUNTS.agent, id: "s1" })
          ?.doing,
    );
    expect(doing).toMatchObject({ activity: "idle", activityAt: 20 });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ spent: 40 });
  });

  it("takes a report from the agent itself only, within its bounds", async () => {
    await world();
    const asOwner = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "POST",
      "/session/usage",
      { session: "s1", turns: [turn("t1", 1, 1)] },
    );
    expect(asOwner.status).toBe(403);
    const models = Array.from({ length: 9 }, (_, i): Session.Turn => ({
      ...turn("t" + String(i), i, 1),
      usage: [
        {
          model: "m" + String(i),
          input: 0,
          output: 1,
          cacheCreation: 0,
          cacheRead: 0,
          cacheCreation1h: 0,
        },
      ],
    }));
    expect((await report(models)).status).toBe(422);
  });
});

describe("the engine's count, for an agent in githost's container", () => {
  /** The engine's claim for `agentId`'s container. */
  const container = (agentId: number = ACCOUNTS.agent): Promise<string> =>
    serviceSeal("engine", "container", { for: agentId });

  /** One call to claude-opus-5-5 that wrote `output` tokens, as the engine read Claude's answer. */
  const used = (id: string, output: number, at = 5) => ({
    call: id,
    at,
    usage: {
      model: "claude-opus-5-5",
      input: 0,
      output,
      cacheCreation: 0,
      cacheRead: 0,
      cacheCreation1h: 0,
    },
  });

  const door = async (body: unknown, as?: string) =>
    await call(
      ACCOUNTS.agent,
      as ?? (await container()),
      "POST",
      "/usage/claude",
      body,
    );

  /** The agent's session runs in githost's container. */
  const metered = async (): Promise<void> => {
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql
        .exec("UPDATE Session SET metered = 1 WHERE id = 's1' RETURNING id")
        .toArray();
    });
  };

  const spentNow = async (): Promise<number> =>
    (await stateOf(ACCOUNTS.agent)).spent;

  it("is the spend, each call once; the plugin's report then says only what the session is doing", async () => {
    await world();
    await funded(1e6);
    await metered();
    expect((await door(used("c1", 10))).status).toBe(200);
    expect(await spentNow()).toBe(200);
    // Told twice, counted once.
    expect((await door(used("c1", 10))).status).toBe(200);
    expect(await spentNow()).toBe(200);
    // One Claude refused used nothing.
    expect((await door({ call: "c0", at: 6, usage: null })).status).toBe(200);

    // The plugin says the turn cost far more, and is idle now: only the second is taken.
    const plugin = await report([{ ...turn("t1", 50, 1000), state: "idle" }]);
    expect(plugin.status).toBe(200);
    expect(plugin.body).toMatchObject({ budget: { spent: 200 } });
    expect(await spentNow()).toBe(200);
    const doing = await inAgent(
      ACCOUNTS.agent,
      (context) =>
        SessionSql.select(context.sql, { accountId: ACCOUNTS.agent, id: "s1" })
          ?.doing,
    );
    expect(doing).toMatchObject({ activity: "idle", activityAt: 50 });

    await door(used("c2", 5, 60));
    expect(await spentNow()).toBe(300);
  });

  it("keeps what a call cost until the budget that let it go can be told", async () => {
    const MID = 1_099_511_700_003;
    await world();
    await funded(1e6);
    await child(MID, ACCOUNTS.agent);
    await inAgent(MID, (context) => {
      SessionSql.insert(
        context.sql,
        {
          accountId: MID,
          id: "s1",
          runner: "r1",
          runnerOwnerId: ACCOUNTS.person,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: true,
        },
        Date.now(),
      );
    });
    const above = env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS.agent }),
    );
    // The budget above answers 503, as an object that isn't set up does.
    const from = await runInDurableObject(above, (_i, state) =>
      state.storage.sql
        .exec<{ since: number; budgetId: number }>(
          "DELETE FROM SpendsFrom RETURNING since, budgetId",
        )
        .toArray(),
    );
    const cost = await call(
      MID,
      await container(MID),
      "POST",
      "/usage/claude",
      { ...used("c1", 10), budgetId: ACCOUNTS.agent },
    );
    expect(cost.status).toBe(200);
    expect(await spentNow()).toBe(0);
    await runInDurableObject(above, (_i, state) => {
      for (const { since, budgetId } of from)
        state.storage.sql.exec(
          "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
          ACCOUNTS.agent,
          since,
          budgetId,
        );
    });
    await runs(MID, "budget/spend");
    expect(await spentNow()).toBe(200);
    expect(await ledgerOf(ACCOUNTS.agent)).toMatchObject([
      { kind: "spend", amount: 200, other: MID, output: 10 },
      { kind: "set" },
    ]);
  });

  it("spends the budget out, and says so, as a report would", async () => {
    await world();
    await funded(100);
    await metered();
    expect((await door(used("c1", 10))).status).toBe(200);
    expect((await stateOf(ACCOUNTS.agent)).exhaustedAt).toEqual(anyNumber);
    await tells(ACCOUNTS.agent);
    expect(await deliveries(ACCOUNTS.person)).toHaveLength(1);
    // A spent budget stops the model, not githost: the agent's credential still seals, unstopped,
    // so it can still message its person and its chain to be funded (githost#77).
    const verified = await stubOf("agent").fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await rawToken("agent", "personal", "agent")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "spent", meter: null }),
    });
    const answer: unknown = await verified.json<unknown>();
    expect(verified.status).toBe(200);
    const sealed: unknown =
      typeof answer === "object" && answer !== null
        ? Reflect.get(answer, "seal")
        : undefined;
    if (typeof sealed !== "string") throw new Error("no seal");
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: { Authorization: "Bearer " + sealed },
      }),
      { keys, self: "repo" },
    );
    expect(opened?.claims).toMatchObject({ kind: "agent", id: ACCOUNTS.agent });
    expect(
      opened === undefined ? 1 : Reflect.get(opened.claims, "stopped"),
    ).toBeUndefined();
  });

  it("is taken on the engine's claim for this agent's own container alone", async () => {
    await world();
    await metered();
    expect((await door(used("c1", 1), await seal("agent"))).status).toBe(403);
    expect(
      (await door(used("c1", 1), await container(ACCOUNTS.agent + 1))).status,
    ).toBe(404);
    expect((await door({ ...used("c1", 1), call: "" })).status).toBe(422);
    expect(await spentNow()).toBe(0);
  });

  it("keeps what a call cost until its budget is set up", async () => {
    await world();
    await funded(1e6);
    const { since } = await inAgent(ACCOUNTS.agent, (context) =>
      context.sql
        .exec<{ since: number }>("DELETE FROM SpendsFrom RETURNING since")
        .one(),
    );
    // Nor is it known yet that this is the session whose calls the engine counts.
    expect((await door(used("c1", 10))).status).toBe(200);
    expect(await spentNow()).toBe(0);
    await runs(ACCOUNTS.agent, "budget/spend").catch(() => undefined);
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql.exec(
        "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
        ACCOUNTS.agent,
        since,
        ACCOUNTS.agent,
      );
    });
    await runs(ACCOUNTS.agent, "budget/spend");
    expect(await spentNow()).toBe(200);
  });

  it("has no session to count on for an agent not in githost's container", async () => {
    await world();
    const r = await door(used("c1", 1));
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ type: "no-session" });
    // And the plugin's report is its spend, as ever.
    await funded(1e6);
    await report([turn("t1", 1, 10)]);
    expect(await spentNow()).toBe(200);
  });
});

/** Who's told that `id`'s money is running low or spent, told. */
const tells = (id: number): Promise<void> => runs(id, "budget/low");

describe("a budget running low", () => {
  const LOW = 1_099_511_700_001;
  const LOWER = 1_099_511_700_002;

  /** `id`'s session spends `dollars`. */
  const spends = async (id: number, dollars: number): Promise<void> => {
    await spendMicros(id, dollars * 1e6);
  };
  /** What it was told of its money running low: what each fund says is the funding tests'. */
  const titles = async (id: number): Promise<unknown[]> =>
    (await deliveries(id))
      .map((d) => field(d, "subject", "title"))
      .filter((t) => !String(t).startsWith("Budget: funded"));

  it("tells its person and itself once, and again only after it's given more", async () => {
    await world();
    await funded(10e6);
    await spends(ACCOUNTS.agent, 4);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toEqual([]);
    await spends(ACCOUNTS.agent, 2);
    await spends(ACCOUNTS.agent, 1);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toEqual([
      "mona/scout has $3.00 left, and spent $7.00 in the last day, so it may stop before tomorrow. Add to its budget to keep it going",
    ]);
    // $7 in five minutes is $84 an hour: $3 is about two minutes of that, said as five.
    expect(await titles(ACCOUNTS.agent)).toEqual([
      "Budget: you have $3.00 left, about 5 minutes at your pace. The person you work for has been told. If you need more to finish, tell them how much, and what's waiting on it",
    ]);
    const seen = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "GET",
      "/budget",
      null,
    );
    expect(field(seen.body, "pace")).toEqual({ perHour: 84e6, lastDay: 7e6 });
    expect(field(seen.body, "lowAt")).toEqual(expect.any(Number));
    await funded(20e6);
    await spends(ACCOUNTS.agent, 1);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toHaveLength(1);
    await spends(ACCOUNTS.agent, 8);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toHaveLength(2);
  });

  it("isn't said again for a sum that leaves it low", async () => {
    await world();
    await funded(10e6);
    await spends(ACCOUNTS.agent, 7);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      await funded(10_000);
      await spends(ACCOUNTS.agent, 0.01);
      await tells(ACCOUNTS.agent);
    }
    expect(await titles(ACCOUNTS.person)).toHaveLength(1);
  });

  it("asks for nothing for an agent somebody stopped, until it's started again", async () => {
    await world();
    await funded(10e6);
    const stop = async (method: "PUT" | "DELETE"): Promise<number> =>
      (await call(ACCOUNTS.agent, await seal("person"), method, "/stop", null))
        .status;
    // Found low just before the stop, and not yet told; then its last turn comes in.
    await spends(ACCOUNTS.agent, 7);
    expect(await stop("PUT")).toBeLessThan(300);
    await spends(ACCOUNTS.agent, 0.5);
    await tells(ACCOUNTS.agent);
    const said = async (): Promise<unknown[]> =>
      (await titles(ACCOUNTS.person)).filter((t) =>
        String(t).includes("Add to its budget"),
      );
    expect(await said()).toEqual([]);
    expect(await stop("DELETE")).toBeLessThan(300);
    await spends(ACCOUNTS.agent, 0.5);
    await tells(ACCOUNTS.agent);
    expect(await said()).toHaveLength(1);
  });

  it("tells the agent that made it, and no person, when that agent can cover it", async () => {
    await world();
    await funded(1000e6);
    await child(LOW, ACCOUNTS.agent);
    await given(LOW, 10);
    await spends(LOW, 8);
    await tells(LOW);
    expect(await titles(ACCOUNTS.person)).toEqual([]);
    expect(await titles(ACCOUNTS.agent)).toEqual([
      "mona/child" +
        String(LOW) +
        " has $2.00 left, about 5 minutes at its pace. Add to its budget to keep it going",
    ]);
    expect(String((await titles(LOW))[0])).toContain(
      "mona/scout has been told",
    );
  });

  it("goes past an agent that can't cover it to one that can give that one more", async () => {
    await world();
    await funded(1000e6);
    await child(LOW, ACCOUNTS.agent);
    await child(LOWER, LOW, [ACCOUNTS.agent]);
    await given(LOW, 20);
    await given(LOWER, 10);
    await spends(LOWER, 8);
    await tells(LOWER);
    const maker = "mona/child" + String(LOW);
    expect(await titles(ACCOUNTS.agent)).toEqual([
      "mona/child" +
        String(LOWER) +
        " has $2.00 left, about 5 minutes at its pace. " +
        maker +
        " can't cover it: add to " +
        maker +
        "'s budget so it can",
    ]);
    expect(await titles(LOW)).toEqual([]);
    expect(await titles(ACCOUNTS.person)).toEqual([]);
  });

  it("spent, is told up its chain the same way: past a maker that's spent itself", async () => {
    await world();
    await funded(1000e6);
    await child(LOW, ACCOUNTS.agent);
    await child(LOWER, LOW, [ACCOUNTS.agent]);
    await given(LOW, 20);
    await given(LOWER, 10);
    await spends(LOW, 20);
    await tells(LOW);
    await spends(LOWER, 10);
    await tells(LOWER);
    const maker = "mona/child" + String(LOW);
    expect(await titles(ACCOUNTS.agent)).toEqual([
      maker + " used up its budget of $20.00: fund it to let it go on",
      "mona/child" +
        String(LOWER) +
        " used up its budget of $10.00. " +
        maker +
        " can't cover it: add to " +
        maker +
        "'s budget so it can",
    ]);
    expect(await titles(LOW)).toEqual([]);
    expect(await titles(ACCOUNTS.person)).toEqual([]);
  });

  it("tells the person when no agent above can cover it", async () => {
    await world();
    await funded(25e6);
    await child(LOW, ACCOUNTS.agent);
    await given(LOW, 10);
    await spends(LOW, 8);
    await tells(LOW);
    expect(await titles(ACCOUNTS.agent)).toEqual([]);
    expect(await titles(ACCOUNTS.person)).toEqual([
      "mona/child" +
        String(LOW) +
        " has $2.00 left, about 5 minutes at its pace. No agent above it can cover it. Add to its budget to keep it going",
    ]);
  });
});

describe("an Account's alarm", () => {
  it("has enough calls for its costliest message, which would otherwise never run", () => {
    expect(maxCost(AccountActor.policies)).toBeLessThanOrEqual(
      alarmSubrequests(),
    );
    // Fixed, and well within Cloudflare's limit: the routes' most, or a whole transcript's step.
    expect(alarmSubrequests()).toBe(
      Math.max(maxSubrequests(), Transcript.WHOLE_COST),
    );
  });
});

describe("a team spending one budget", () => {
  const MID = 1_099_511_700_003;
  const LEAF = 1_099_511_700_004;

  /** `id` spends `dollars`, from the budget above when it has none of its own; how that one stands. */
  const spends = async (
    id: number,
    dollars: number,
  ): Promise<Budget.Standing> => await spendMicros(id, dollars * 1e6);

  it("spends from the nearest budget above, made before it was set or not, and counts each dollar once", async () => {
    await world();
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    // Spent while nothing above had a limit: counted, against none.
    expect((await spends(LEAF, 2)).state).toMatchObject({
      budget: null,
      spent: 2e6,
    });
    await funded(10e6);
    // Two below the budget, with none between: the agent's budget takes it, all $10 of it still there.
    const held = await spends(LEAF, 3);
    expect(held).toMatchObject({
      budgetId: ACCOUNTS.agent,
      state: { budget: 12e6, spent: 5e6, exhaustedAt: null },
      used: { microUsd: 5e6 },
      spentAt: null,
    });
    // Its maker's too, into the same budget, which says who spent it.
    await spends(MID, 1);
    const ledger = await ledgerOf(ACCOUNTS.agent);
    expect(ledger.slice(0, 2).map((e) => [e.kind, e.amount, e.other])).toEqual(
      expect.arrayContaining([
        ["spend", 1e6, MID],
        ["spend", 5e6, LEAF],
      ]),
    );
    // Nothing of it is kept at the agents that spent it.
    expect(await ledgerOf(MID)).toEqual([]);
    expect(await ledgerOf(LEAF)).toEqual([]);
    // Past the budget, the answer is spent, so the plugin stops the session.
    expect((await spends(LEAF, 7)).spentAt).toEqual(expect.any(Number));
  });

  it("takes it at the nearest one that has a budget, once that one has its own", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    await spends(LEAF, 2);
    await given(MID, 10);
    // The budget it spent from hears so, and sends it there.
    await runs(MID, "budget/land");
    expect(await spends(LEAF, 1)).toMatchObject({
      budgetId: MID,
      state: { budget: 10e6, spent: 1e6 },
    });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      spent: 2e6,
      allotted: 0,
    });
  });

  it("learns of its own share from the budget above, whichever it hears from first", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    await spends(MID, 2);
    // Written out above, and not landed yet: the giver stopped between the two.
    await inAgent(ACCOUNTS.agent, (context) => {
      context.storage.transactionSync(() =>
        LedgerSql.append(
          context,
          Ledger.moneyEntry({
            id: "fund:share",
            kind: "open",
            at: Date.now(),
            microUsd: -5e6,
            agentId: MID,
            otherId: MID,
            byId: ACCOUNTS.agent,
          }),
        ),
      );
    });
    expect(await spends(MID, 1)).toMatchObject({
      budgetId: MID,
      state: { budget: 5e6, spent: 1e6 },
    });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      spent: 2e6,
      allotted: 5e6,
    });
    // Landing after that changes nothing.
    const land = await call(
      MID,
      await serviceSeal("auth", "budget", { for: ACCOUNTS.agent }),
      "POST",
      "/budget/land",
      {
        entry: Ledger.moneyEntry({
          id: "fund:share",
          kind: "open",
          at: Date.now(),
          microUsd: 5e6,
          agentId: MID,
          otherId: ACCOUNTS.agent,
          byId: ACCOUNTS.agent,
        }),
      },
    );
    expect(land.body).toMatchObject({ replayed: true });
    expect(await stateOf(MID)).toMatchObject({ budget: 5e6, spent: 1e6 });
  });

  it("writes a call's cost to the budget that let it go, though it has its own since", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    await spends(MID, 1);
    await given(MID, 10);
    await inAgent(MID, async (context) => {
      await BudgetSpendOps.spend(
        context,
        "test",
        [
          {
            ...Ledger.moneyEntry({
              id: "call:late",
              kind: "open",
              at: Date.now(),
              microUsd: -2e6,
              agentId: MID,
            }),
            kind: "spend",
            model: "claude-opus-5-5",
          },
        ],
        ACCOUNTS.agent,
      );
    });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ spent: 3e6 });
    expect(await stateOf(MID)).toMatchObject({ spent: 0 });
  });

  it("goes on from the budget above when the one it spent from retires, which takes back what was left", async () => {
    await world();
    await funded(20e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    const share = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(MID),
      { amount: 10e6 },
    );
    expect(share.status).toBe(200);
    expect(await spends(LEAF, 1)).toMatchObject({
      budgetId: MID,
      state: { budget: 10e6 },
    });
    await retires(MID);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 20e6,
      spent: 1e6,
      allotted: 0,
    });
    expect(await spends(LEAF, 2)).toMatchObject({
      budgetId: ACCOUNTS.agent,
      state: { budget: 20e6, spent: 3e6 },
    });
  });

  it("stops, and never goes on unbounded, moved up to a person from under a limit", async () => {
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await spends(MID, 1);
    const limited = await inAgent(MID, (context) =>
      BudgetMoneyOps.limitedNow(context, "test"),
    );
    expect(limited).toBe(true);
    await inAgent(MID, (context) => {
      context.storage.transactionSync(() => {
        BudgetMoneyOps.moveTo(
          context,
          { creatorId: ACCOUNTS.person, retired: false, limited },
          Date.now(),
        );
      });
    });
    const after = await spends(MID, 1);
    expect(after.budgetId).toBe(MID);
    expect(after.spentAt).toEqual(expect.any(Number));
    // Given a budget of its own, it goes on from that.
    const fund = await call(MID, await seal("person"), "POST", "/budget/fund", {
      amount: 5e6,
    });
    expect(fund.body).toMatchObject({ resumed: true });
    expect((await spends(MID, 1)).spentAt).toBeNull();
    expect(String((await titles(MID)).at(-1))).toMatch(/^Budget: funded/);
  });

  /** The agents that spend from `id`'s budget hear of a raise. */
  const raises = (id: number): Promise<void> => runs(id, "budget/raised");
  const titles = async (id: number): Promise<unknown[]> =>
    (await deliveries(id)).map((d) => field(d, "subject", "title"));

  it("a raise wakes the agents below that the spent budget stopped", async () => {
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    expect((await spends(LEAF, 11)).spentAt).toEqual(expect.any(Number));
    await funded(5e6);
    await raises(ACCOUNTS.agent);
    expect(await titles(LEAF)).toEqual([
      "Budget: the budget you spend from was raised, $4.00 to spend between you and the rest of your team",
    ]);
    // Its maker never spent from it, so it hears nothing.
    expect(await titles(MID)).toEqual([]);
  });

  it("hears a raise only from the budget it spends from", async () => {
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    await spends(LEAF, 11);
    const raise = async (as: number, budgetId: number): Promise<number> =>
      (
        await call(
          LEAF,
          await serviceSeal("auth", "budget", { for: as }),
          "POST",
          "/budget/above",
          { budgetId, left: 100e6 },
        )
      ).status;
    expect(await raise(MID, ACCOUNTS.agent)).toBe(403);
    // Its own word, but not the budget it spends from: nothing changes.
    expect(await raise(MID, MID)).toBe(204);
    expect(await titles(LEAF)).toEqual([]);
  });

  it("takes only auth's own word for an agent below, and only for that agent", async () => {
    await world();
    await funded(10e6);
    const asked = async (as: string, agentId: number): Promise<number> =>
      (
        await call(ACCOUNTS.agent, as, "POST", "/budget/below/spend", {
          agentId,
          chain: [ACCOUNTS.agent, ACCOUNTS.person],
          letGo: false,
          entries: [
            {
              ...Ledger.moneyEntry({
                id: "call:once",
                kind: "open",
                at: Date.now(),
                microUsd: -1e6,
                agentId,
              }),
              kind: "spend",
              model: "claude-opus-5-5",
            },
          ],
        })
      ).status;
    expect(await asked(await seal("person"), LEAF)).toBe(403);
    expect(
      await asked(await serviceSeal("auth", "budget", { for: MID }), LEAF),
    ).toBe(403);
    // auth's word for that agent, for something else: refused.
    expect(
      await asked(await serviceSeal("auth", "session", { for: LEAF }), LEAF),
    ).toBe(403);
    expect(
      await asked(await serviceSeal("auth", "budget", { for: LEAF }), LEAF),
    ).toBe(200);
    // Sent again, as a retry would: counted once.
    expect(
      await asked(await serviceSeal("auth", "budget", { for: LEAF }), LEAF),
    ).toBe(200);
    expect((await stateOf(ACCOUNTS.agent)).spent).toBe(1e6);
  });
});

describe("budget", () => {
  it("is exhausted once, by the turn that spends it, and its creator is told once", async () => {
    await world();
    await funded(1000);
    const under = await report([turn("t1", 1, 40)]); // 800
    expect(field(under.body, "budget", "exhaustedAt")).toBeNull();
    const over = await report([turn("t2", 2, 20)]); // 400 more
    expect(field(over.body, "budget", "exhaustedAt")).toEqual(
      expect.any(Number),
    );
    await report([turn("t3", 3, 1)]);
    await tells(ACCOUNTS.agent);
    const news = await deliveries(ACCOUNTS.person);
    expect(news).toHaveLength(1);
    expect(news[0]).toMatchObject({
      reason: "budget",
      repo: null,
      subject: {
        type: "AccountNotice",
        url: "/agents/mona/scout?tab=sessions&fund=1#fund",
      },
      actor: { accountId: ACCOUNTS.agent, kind: "Bot" },
    });
  });

  it("used up at work on an issue, that issue's repository hears, once for each funding", async () => {
    const REPO = 4242;
    await world();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, 'notes', 'notes', 1, 'ready', 1)",
      )
      .bind(REPO, ACCOUNTS.person)
      .run();
    const on = (goal: Session.Goal): Promise<void> =>
      inAgent(ACCOUNTS.agent, (context) => {
        context.sql
          .exec(
            "UPDATE Session SET goal = ? WHERE id = 's1' RETURNING id",
            JSON.stringify(goal),
          )
          .toArray();
      });
    const heard = async (): Promise<unknown[]> => {
      await runs(ACCOUNTS.agent, "budget/spent");
      return (await sentTo(env.RepoDomain, "r" + String(REPO)))
        .filter((s) => s.path === "/spend/spent")
        .map((s) => s.body);
    };
    await funded(1000);
    await on({ repo: "mona/notes", number: 7 });
    await report([turn("t1", 1, 40)]); // 800
    expect(await heard()).toEqual([]);
    await report([turn("t2", 2, 20)]); // 400 more
    await report([turn("t3", 3, 20)]);
    const first = await heard();
    expect(first).toEqual([
      {
        ownerId: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
        budgetId: ACCOUNTS.agent,
        issue: { number: 7 },
        funded: anyNumber,
      },
    ]);
    await funded(1000);
    await report([turn("t4", 4, 40)]);
    const second = await heard();
    expect(second).toHaveLength(2);
    expect(field(second[1], "funded")).not.toBe(field(first[0], "funded"));
    // On words alone, there's no repository to tell.
    await funded(1000);
    await on({ text: "tidy the docs" });
    await report([turn("t5", 5, 100)]);
    expect(await heard()).toHaveLength(2);
  });

  it("goes on when funded: a fund that gives headroom back says resumed, and tells the agent", async () => {
    await world();
    await funded(100);
    await report([turn("t1", 1, 10)]); // 200
    const fund = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "POST",
      "/budget/fund",
      { amount: 1000 },
    );
    expect(fund.body).toMatchObject({
      resumed: true,
      state: { budget: 1100, spent: 200, exhaustedAt: null },
    });
    // Told at every fund (its first budget too), by whoever funded it, in its session's thread.
    const news = await deliveries(ACCOUNTS.agent);
    expect(news.length).toBeGreaterThanOrEqual(1);
    for (const t of news)
      expect(t).toMatchObject({
        subject: { type: "Session" },
        actor: { accountId: ACCOUNTS.person, kind: "User" },
      });

    // Spent and funded again: the agent last saw "funded", and its Inbox drops what's as it saw it.
    await report([turn("t2", 1, 100)]);
    await call(ACCOUNTS.agent, await seal("person"), "POST", "/budget/fund", {
      amount: 5000,
    });
    const said = (await deliveries(ACCOUNTS.agent)).map((d) =>
      ["state", "now", "budget"].reduce<unknown>(
        (v, key) => Reflect.get(Object(v), key),
        d,
      ),
    );
    expect(said.length).toBeGreaterThanOrEqual(2);
    for (const x of said) expect(x).toMatch(/^funded@/);
    expect(new Set(said).size).toBe(said.length);
  });

  it("is funded from above it: never by itself or a stranger; by an administrator", async () => {
    await world();
    const by = async (as: FixtureAccount): Promise<number> =>
      (
        await call(ACCOUNTS.agent, await seal(as), "POST", "/budget/fund", {
          amount: 1,
        })
      ).status;
    expect(await by("agent")).toBe(403);
    expect(await by("stranger")).toBe(403);
    expect(await by("admin")).toBe(200);
  });

  it("is funded through a front as the person it acts on, and refused for a stranger", async () => {
    await world();
    const through = async (as: FixtureAccount, iss: "api" | "web" | "mcp") =>
      await call(
        ACCOUNTS.agent,
        await serviceSeal(iss, "budget", { on: await seal(as) }),
        "POST",
        "/budget/fund",
        { amount: 1_000_000 },
      );
    expect((await through("person", "api")).status).toBe(200);
    expect((await through("person", "mcp")).status).toBe(200);
    expect((await through("stranger", "web")).status).toBe(403);
    // A front speaking for the creator, as only auth's allotment may: refused.
    const forged = await call(
      ACCOUNTS.agent,
      await serviceSeal("api", "budget", { for: ACCOUNTS.person }),
      "POST",
      "/budget/fund",
      { amount: 1_000_000 },
    );
    expect(forged.status).toBe(403);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 2_000_000,
    });
  });

  it("narrows down the tree: allotted to a child, funded there, and given back when it retires", async () => {
    await world();
    await funded(5_000_000);
    const childId = ACCOUNTS.agent + 100;
    await child(childId, ACCOUNTS.agent);
    const allotted = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 2_000_000 },
    );
    expect(allotted.body).toMatchObject({
      allotted: true,
      state: { budget: 5_000_000, allotted: 2_000_000 },
      child: { state: { budget: 2_000_000 }, resumed: false },
    });
    expect(await stateOf(childId)).toMatchObject({
      budget: 2_000_000,
      spent: 0,
    });
    // The child spends half a dollar and retires: its creator gets back the rest, once.
    await spendMicros(childId, 500_000);
    await retires(childId);
    await runs(ACCOUNTS.agent, "budget/land");
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 5_000_000,
      spent: 500_000,
      allotted: 0,
    });
    expect((await ledgerOf(ACCOUNTS.agent)).map((e) => e.kind)).toEqual([
      "returned",
      "allot",
      "set",
    ]);
  });

  it("takes back what it gave a child, once; its other children stay allotted", async () => {
    await world();
    await funded(5_000_000);
    const c1 = ACCOUNTS.agent + 102;
    const c2 = ACCOUNTS.agent + 103;
    for (const c of [c1, c2]) {
      await child(c, ACCOUNTS.agent);
      const allot = await call(
        ACCOUNTS.agent,
        await seal("agent"),
        "PUT",
        "/budget/children/" + String(c),
        { amount: 1_000_000 },
      );
      expect(allot.status).toBe(200);
    }
    // c1's person funds it too, and it spends past what its creator gave: 1.2 of its 1.5 dollars.
    const extra = await call(c1, await seal("person"), "POST", "/budget/fund", {
      amount: 500_000,
    });
    expect(extra.status).toBe(200);
    await spendMicros(c1, 1_200_000);
    await retires(c1);
    const creator = {
      budget: 5_000_000,
      spent: 700_000,
      allotted: 1_000_000,
    };
    // Of the dollar it gave c1, 0.3 came back unspent and 0.7 was spent; c2's dollar stays allotted.
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject(creator);
    // The same return again, as a retry sends it: nothing moves.
    const again = await call(
      ACCOUNTS.agent,
      await serviceSeal("auth", "budget", { for: c1 }),
      "POST",
      "/budget/land",
      {
        entry: Ledger.moneyEntry({
          id: "close:" + String(c1),
          kind: "close",
          at: Date.now(),
          microUsd: 300_000,
          agentId: c1,
          otherId: c1,
        }),
      },
    );
    expect(again.status).toBe(200);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject(creator);
  });

  it("goes below nothing when a child comes back with less than it was given, and stops", async () => {
    await world();
    await funded(1_000_000);
    const childId = ACCOUNTS.agent + 104;
    await child(childId, ACCOUNTS.agent);
    await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 400_000 },
    );
    // Its last call ran past what was left: $1.20 of its $0.40.
    await spendMicros(childId, 1_200_000);
    await retires(childId);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 1_000_000,
      spent: 1_200_000,
      allotted: 0,
      exhaustedAt: anyNumber,
    });
  });

  it("hands on at most what's left, all of it, and says how much that is", async () => {
    await world();
    await funded(1_000_000);
    await spendMicros(ACCOUNTS.agent, 100_000);
    const childId = ACCOUNTS.agent + 102;
    await child(childId, ACCOUNTS.agent);
    const give = async (amount: number) =>
      (
        await call(
          ACCOUNTS.agent,
          await seal("agent"),
          "PUT",
          "/budget/children/" + String(childId),
          { amount },
        )
      ).body;
    expect(await give(1_000_000)).toEqual({ allotted: false, short: 900_000 });
    expect(await give(900_000)).toMatchObject({
      allotted: true,
      state: { budget: 1_000_000, allotted: 900_000, exhaustedAt: anyNumber },
    });
    expect(await give(1)).toEqual({ allotted: false, short: 0 });
  });

  it("with no budget of its own, hands on from the one it spends from", async () => {
    const MID = 1_099_511_700_003;
    const LEAF = 1_099_511_700_004;
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    const answer = await inAgent(MID, async (context) =>
      BudgetMoneyOps.handOn(
        {
          context,
          rid: "test",
          caller: await callerOf(await agentSeal(MID)),
        },
        LEAF,
        { amount: 4e6 },
        Date.now(),
      ),
    );
    expect(answer).toMatchObject({
      allotted: true,
      state: { budget: 10e6, allotted: 4e6 },
      child: { state: { budget: 4e6 } },
    });
    expect(await ledgerOf(MID)).toEqual([]);
    // Lowered, what it doesn't need goes back to the budget it came from, by its maker's word.
    const low = await inAgent(LEAF, async (context) =>
      BudgetMoneyOps.setBudget(
        {
          context,
          rid: "test",
          caller: await callerOf(await agentSeal(MID)),
        },
        { budget: 1e6, was: 4e6 },
        Date.now(),
      ),
    );
    expect(low).toMatchObject({ set: true, back: 3e6 });
    await runs(LEAF, "budget/land");
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 1e6 });
  });

  it("gives nothing to one that refuses it", async () => {
    await world();
    await funded(1_000_000);
    // Not this agent's child: its creator is the person.
    const childId = ACCOUNTS.agent + 101;
    await child(childId, ACCOUNTS.person);
    const refused = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 400_000 },
    );
    expect(refused.status).toBe(403);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 0 });
    expect((await ledgerOf(ACCOUNTS.agent)).map((e) => e.kind)).toEqual([
      "set",
    ]);
  });

  it("lands a share the giver couldn't finish sending", async () => {
    await world();
    await funded(1_000_000);
    const childId = ACCOUNTS.agent + 105;
    await child(childId, ACCOUNTS.agent);
    // As POST /budget/give leaves it: written out, and queued to land from there.
    await inAgent(ACCOUNTS.agent, async (context) => {
      BudgetMoneyOps.give(
        {
          context,
          rid: "test",
          caller: await callerOf(
            await serviceSeal("auth", "budget", { for: ACCOUNTS.agent }),
          ),
        },
        {
          giver: ACCOUNTS.agent,
          chain: [ACCOUNTS.person],
          entry: Ledger.moneyEntry({
            id: "fund:half",
            kind: "open",
            at: Date.now(),
            microUsd: 300_000,
            agentId: childId,
            byId: ACCOUNTS.agent,
          }),
          land: true,
        },
        Date.now(),
      );
    });
    expect(await stateOf(childId)).toMatchObject({ budget: null });
    await runs(ACCOUNTS.agent, "budget/land");
    expect(await stateOf(childId)).toMatchObject({ budget: 300_000 });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 300_000 });
  });

  it("tells a session's spends of a day in one line, and each movement of money in its own", async () => {
    await world();
    await funded(1000);
    await report([turn("t1", 1, 10)]);
    await funded(500);
    await spendMicros(ACCOUNTS.agent, 20, "s2");
    await report([turn("t2", 1, 20)]);
    const ledger = await ledgerOf(ACCOUNTS.agent);
    expect(ledger.map((e) => [e.kind, e.amount, e.session])).toEqual(
      expect.arrayContaining([
        ["spend", 600, "s1"],
        ["spend", 20, "s2"],
        ["fund", 500, null],
        ["set", 1000, null],
      ]),
    );
    expect(ledger).toHaveLength(4);
    // Each says the budget as it left it, so the newest is how it stands.
    expect(ledger[0]).toMatchObject({ budget: 1500, spent: 620 });
    expect(ledger.at(-1)).toMatchObject({ budget: 1000, spent: 0 });
  });

  it("pages its ledger newest first", async () => {
    await world();
    for (const amount of [1, 2, 3]) {
      await funded(amount);
      // Pages start from a time.
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const read = async (path: string): Promise<unknown> =>
      (await call(ACCOUNTS.agent, await seal("person"), "GET", path, null))
        .body;
    const first = await read("/budget?limit=2");
    expect(field(first, "ledger")).toMatchObject([
      { amount: 3 },
      { amount: 2 },
    ]);
    const next = field(first, "next");
    expect(next).toEqual(expect.any(Number));
    const second = await read("/budget?limit=2&before=" + String(next));
    expect(field(second, "ledger")).toMatchObject([{ amount: 1 }]);
    expect(field(second, "next")).toBeNull();
    expect(field(first, "state")).toMatchObject({ budget: 6 });
  });

  it("says its budget isn't ready, and moves nothing, while it isn't set up", async () => {
    await world();
    await funded(1000);
    const from = await inAgent(ACCOUNTS.agent, (context) =>
      context.sql
        .exec<{ since: number }>("DELETE FROM SpendsFrom RETURNING since")
        .toArray(),
    );
    const spend = await report([turn("t1", 1, 10)]);
    expect(spend).toMatchObject({
      status: 503,
      body: { type: "budget-not-ready" },
    });
    const more = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "POST",
      "/budget/fund",
      { amount: 5 },
    );
    expect(more.status).toBe(503);
    // Set up from outside, it's seen at once, with the same report counted once.
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql.exec(
        "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
        ACCOUNTS.agent,
        from[0]?.since ?? 1,
        ACCOUNTS.agent,
      );
    });
    expect((await report([turn("t1", 1, 10)])).body).toMatchObject({
      budget: { budget: 1000, spent: 200 },
    });
  });
});

// ---- Each route's calls, counted at the bindings, against its row's `subrequests`.

/** The route's ceiling, from the table. */
function ceiling(key: string): number {
  const route = ACCOUNT_ROUTES.find((r) => r.method + " " + r.path === key);
  if (route === undefined) throw new Error("no route " + key);
  return route.subrequests;
}

/** A namespace that counts each object's fetch. */
function counting(
  namespace: DurableObjectNamespace,
  calls: string[],
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return (...args: Parameters<typeof stub.fetch>) => {
              calls.push(name);
              return stub.fetch(...args);
            };
          },
        });
    },
  });
}

/** The caller a seal makes, as the edge reads it. */
async function callerOf(token: string): Promise<Caller> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", {
      headers: { Authorization: "Bearer " + token },
    }),
    { keys, self: "auth" },
  );
  if (opened === undefined) throw new Error("the seal didn't open");
  return { kind: "claims", opened, seal: token };
}

/** Run an op at an Account as `caller`, its Account and Inbox calls counted. */
async function counted(
  id: number,
  caller: Caller,
  run: (access: Account.ContextAccess) => unknown,
): Promise<string[]> {
  const calls: string[] = [];
  await inAgent(id, async (context) => {
    const countedEnv: Env = {
      ...context.env,
      AccountDomain: counting(context.env.AccountDomain, calls),
      InboxDomain: counting(context.env.InboxDomain, calls),
      TenantDomain: counting(context.env.TenantDomain, calls),
    };
    await run({
      context: { ...context, env: countedEnv },
      caller,
      rid: "test",
    });
  });
  return calls;
}

/** The seal of an agent outside the world, on its own full token. */
async function agentSeal(id: number): Promise<string> {
  const key = await importSigningKey(inject("rings").principal, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(key, {
    sub: {
      kind: "agent",
      id,
      login: "mona/child" + String(id),
      owner: ACCOUNTS.person,
      chain: [],
      grantVersion: 0,
      token: null,
      credential: { kind: "token", id: "t-full", expiresAt: null },
      session: null,
    },
    aud: ["auth"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

describe("setting a budget to a number", () => {
  const set = async (
    id: number,
    as: FixtureAccount,
    budget: number,
    was: number | null,
  ): Promise<{ status: number; body: unknown }> =>
    await call(id, await seal(as), "PUT", "/budget", { budget, was });
  /** What `id` gives back lands where it came from. */
  const sendsBack = (id: number): Promise<void> => runs(id, "budget/land");
  const titles = async (id: number): Promise<unknown[]> =>
    (await deliveries(id)).map((d) => field(d, "subject", "title"));

  it("tells it of a raise it didn't run out for: its plugin may have stopped it on its own count", async () => {
    await world();
    await funded(5e6);
    await spendMicros(ACCOUNTS.agent, 4.9e6);
    // Asleep with $0.10 left: a raise isn't worth waking it for (sh-sysdog's ld-kill2 spent $0.29
    // reading one). It reads its budget when it next wakes.
    await inAgent(ACCOUNTS.agent, (context) => {
      SessionSql.writeCompact(context.sql, ACCOUNTS.agent, {
        state: "asleep",
        since: 1,
        session: "s1",
      });
    });
    expect((await set(ACCOUNTS.agent, "person", 6e6, 5e6)).body).toMatchObject({
      set: true,
      resumed: false,
    });
    expect(await titles(ACCOUNTS.agent)).toEqual([]);
    // Running with $0.10 left: githost hasn't counted it spent, but its plugin may have stopped it on
    // its own count, with its use not yet reported, and only this tells it to go on.
    await inAgent(ACCOUNTS.agent, (context) => {
      SessionSql.writeCompact(context.sql, ACCOUNTS.agent, {
        state: "running",
        since: 2,
        session: "s1",
      });
    });
    expect((await stateOf(ACCOUNTS.agent)).exhaustedAt).toBeNull();
    expect((await set(ACCOUNTS.agent, "person", 8e6, 6e6)).body).toMatchObject({
      set: true,
      resumed: false,
    });
    expect(await titles(ACCOUNTS.agent)).toContain(
      "Budget: set to $8.00, $3.10 to spend",
    );
    // A stop still reaches it while it isn't: its runner is told of that without asking its budget.
    await inAgent(ACCOUNTS.agent, (context) =>
      context.sql.exec("DELETE FROM SpendsFrom"),
    );
    const ended = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "PUT",
      "/stop",
      null,
    );
    expect(ended.status).toBeLessThan(300);
    const ends = await call(
      ACCOUNTS.agent,
      await serviceSeal("auth", "budget", { for: ACCOUNTS.person }),
      "GET",
      "/session/ends",
      null,
    );
    expect(ends.body).toMatchObject({ stoppedAt: anyNumber, spentAt: null });
  });

  it("moves only from the number its setter saw, up or down, and never below what's spent", async () => {
    await world();
    await funded(5e6);
    await spendMicros(ACCOUNTS.agent, 1e6);
    await inAgent(ACCOUNTS.agent, (context) => {
      // Its session is up: a raise or a lowering is news to it.
      SessionSql.writeCompact(context.sql, ACCOUNTS.agent, {
        state: "running",
        since: 1,
        session: "s1",
      });
    });
    // Someone else changed it first: nothing moves, and the answer is the number as it stands.
    expect((await set(ACCOUNTS.agent, "person", 3e6, 4e6)).body).toMatchObject({
      set: false,
      state: { budget: 5e6 },
    });
    expect((await set(ACCOUNTS.agent, "person", 8e6, 5e6)).body).toMatchObject({
      set: true,
      state: { budget: 8e6, spent: 1e6, exhaustedAt: null },
      floor: false,
    });
    expect((await set(ACCOUNTS.agent, "person", 3e6, 8e6)).body).toMatchObject({
      set: true,
      state: { budget: 3e6, exhaustedAt: null },
    });
    expect(await titles(ACCOUNTS.agent)).toContain(
      "Budget: lowered to $3.00, $2.00 left. Save your work before it runs out",
    );
    // Below what it has spent: it's set to that, and it stops, as running out does, and hears why.
    const low = await set(ACCOUNTS.agent, "person", 0, 3e6);
    expect(low.body).toMatchObject({
      set: true,
      floor: true,
      state: { budget: 1e6, spent: 1e6, exhaustedAt: anyNumber },
    });
    expect(String((await titles(ACCOUNTS.agent)).at(-1))).toMatch(
      /^Budget: lowered to \$1\.00, what you had already spent/,
    );
    // Raised again, it goes on.
    expect((await set(ACCOUNTS.agent, "person", 2e6, 1e6)).body).toMatchObject({
      set: true,
      resumed: true,
      state: { exhaustedAt: null },
    });
    // Never by itself, nor by a stranger.
    expect((await set(ACCOUNTS.agent, "agent", 9e6, 2e6)).status).toBe(403);
    expect((await set(ACCOUNTS.agent, "stranger", 9e6, 2e6)).status).toBe(403);
  });

  it("lowered, gives what its maker gave back to its maker, and what people gave to no one", async () => {
    await world();
    await funded(10e6);
    const childId = ACCOUNTS.agent + 200;
    await child(childId, ACCOUNTS.agent);
    const allotted = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 4e6 },
    );
    expect(allotted.status).toBe(200);
    // A person gives it $1 more of their own.
    await call(childId, await seal("person"), "POST", "/budget/fund", {
      amount: 1e6,
    });
    // Lowered by $3 by a person: the $1 people gave first, then $2 of its maker's.
    expect((await set(childId, "person", 2e6, 5e6)).body).toMatchObject({
      set: true,
      back: 2e6,
    });
    await sendsBack(childId);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 10e6,
      allotted: 2e6,
    });
  });

  it("its maker lowers it, never below what people gave, and raises it only out of its own headroom", async () => {
    await world();
    await funded(10e6);
    const childId = ACCOUNTS.agent + 300;
    await child(childId, ACCOUNTS.agent);
    await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 4e6 },
    );
    await call(childId, await seal("person"), "POST", "/budget/fund", {
      amount: 1e6,
    });
    const low = await set(childId, "agent", 0, 5e6);
    expect(low.body).toMatchObject({
      set: true,
      floor: true,
      back: 4e6,
      state: { budget: 1e6 },
    });
    await sendsBack(childId);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 0 });
    const up = await set(childId, "agent", 3e6, 1e6);
    expect(up.status).toBe(422);
    expect(String(field(up.body, "message"))).toMatch(/out of its own/);
    // Raised out of its own budget instead, from the number it saw; changed since, nothing moves.
    const allot = async (amount: number, was: number) =>
      await call(
        ACCOUNTS.agent,
        await seal("agent"),
        "PUT",
        "/budget/children/" + String(childId),
        { amount, was },
      );
    expect((await allot(1e6, 4e6)).status).toBe(409);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 0 });
    expect(await stateOf(childId)).toMatchObject({ budget: 1e6 });
    expect((await allot(1e6, 1e6)).status).toBe(200);
    expect(await stateOf(childId)).toMatchObject({ budget: 2e6 });
  });

  it("what a lowering sends back goes to the agent above when its maker has retired, and counts once", async () => {
    await world();
    const above = ACCOUNTS.agent + 401;
    const maker = ACCOUNTS.agent + 402;
    const childId = ACCOUNTS.agent + 400;
    await child(above, ACCOUNTS.person);
    await child(maker, above);
    await child(childId, maker, [above]);
    await given(above, 20);
    const share = async (from: number, to: number, amount: number) =>
      await inAgent(from, async (context) =>
        BudgetMoneyOps.handOn(
          {
            context,
            rid: "test",
            caller: await callerOf(await agentSeal(from)),
          },
          to,
          { amount },
          Date.now(),
        ),
      );
    await share(above, maker, 10e6);
    await share(maker, childId, 4e6);
    // Lowered by $1, back at its maker; then by $1 more, on its way when its maker retires.
    await set(childId, "person", 3e6, 4e6);
    await sendsBack(childId);
    expect(await stateOf(maker)).toMatchObject({ allotted: 3e6 });
    await set(childId, "person", 2e6, 3e6);
    await retires(maker);
    // What its maker had left went up: the $10 it was given, less what it handed on and hasn't back.
    expect(await stateOf(above)).toMatchObject({
      budget: 20e6,
      spent: 3e6,
      allotted: 0,
    });
    await sendsBack(childId);
    await sendsBack(childId);
    const state = await stateOf(above);
    expect((state.budget ?? 0) - state.spent - state.allotted).toBe(18e6);
  });
});

describe("the agent's spend, as its home hears it", () => {
  /** The account/spend facts recorded at `id`, oldest first. */
  const told = (id: number): Promise<unknown[]> =>
    inAgent(id, (context) =>
      context.sql
        .exec<{ event: string }>("SELECT event FROM StreamEvent ORDER BY seq")
        .toArray()
        .map((r): unknown => JSON.parse(r.event))
        .filter((e) => Reflect.get(Object(e), "type") === "account/spend"),
    );
  /** When each queued telling is due. */
  const due = (id: number): Promise<number[]> =>
    inAgent(id, (context) =>
      context.sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = 'budget/told'",
        )
        .toArray()
        .map((r) => r.scheduled),
    );
  /** Run the queued telling now, whenever it's due. */
  const tell = (id: number): Promise<void> =>
    inAgent(id, async (context) => {
      context.sql.exec("DELETE FROM actor_queue WHERE type = 'budget/told'");
      await BudgetToldOps.tell(context);
    });

  it("is told at once when money moves, at the first spend and as its session ends, and other spend every few minutes, the last of it included", async () => {
    await world();
    const { agent } = ACCOUNTS;
    await funded(1_000_000);
    expect((await due(agent)).every((at) => at <= Date.now())).toBe(true);
    expect(await due(agent)).toHaveLength(1);
    await tell(agent);
    expect(await told(agent)).toMatchObject([
      { accountId: agent, budget: 1_000_000, spent: 0, exhaustedAt: null },
    ]);
    // The first it spends, so its home doesn't go on saying it spent nothing.
    const at = Date.now();
    expect((await report([turn("t0", at - 1, 50)])).status).toBe(200);
    expect((await due(agent)).every((t) => t <= Date.now())).toBe(true);
    expect(await due(agent)).toHaveLength(1);
    await tell(agent);
    expect((await told(agent)).at(-1)).toMatchObject({ spent: 1_000 });
    // Spend soon after: one telling, queued for when it may be, however much is spent.
    expect((await report([turn("t1", at, 50)])).status).toBe(200);
    const [first] = await due(agent);
    expect(first).toBeGreaterThan(at + BudgetToldOps.SPEND_EVERY_MS / 2);
    expect((await report([turn("t2", at + 1, 50)])).status).toBe(200);
    expect(await due(agent)).toEqual([first]);
    // Its session's end brings it forward.
    await inAgent(agent, (context) => {
      BudgetToldOps.ended(context);
    });
    expect((await due(agent)).every((t) => t <= Date.now())).toBe(true);
    expect(await due(agent)).toHaveLength(1);
    // It tells what stands when it runs: the last of the burst.
    await tell(agent);
    expect((await told(agent)).at(-1)).toMatchObject({
      spent: 3_000,
      own: 3_000,
    });
    expect(await told(agent)).toHaveLength(3);
    // The same again says nothing.
    await tell(agent);
    expect(await told(agent)).toHaveLength(3);
    // Money brings a waiting telling forward.
    expect((await report([turn("t3", at + 2, 50)])).status).toBe(200);
    await funded(1_000_000);
    const now = await due(agent);
    expect(now).toHaveLength(1);
    expect(now.every((t) => t <= Date.now())).toBe(true);
  });

  it("is what it spent itself, with no budget, for one that spends from a budget above", async () => {
    await world();
    const below = ACCOUNTS.agent + 410;
    await child(below, ACCOUNTS.agent);
    await funded(1_000_000);
    await inAgent(below, async (context) => {
      await BudgetSpendOps.spend(
        context,
        "test",
        [
          {
            id: "call-1",
            kind: "spend",
            at: Date.now(),
            microUsd: -2_000,
            agentId: below,
            otherId: null,
            byId: null,
            session: null,
            goal: null,
            rule: null,
            model: "claude-opus-5-5",
            uncached: 10,
            cached: 0,
            output: 10,
          },
        ],
        null,
      );
    });
    expect(await due(below)).toHaveLength(1);
    await tell(below);
    expect(await told(below)).toMatchObject([
      {
        accountId: below,
        budget: null,
        spent: 2_000,
        exhaustedAt: null,
        own: 2_000,
      },
    ]);
    // The budget it came from has it in its own spent, and none of it in what it spent itself.
    await tell(ACCOUNTS.agent);
    expect((await told(ACCOUNTS.agent)).at(-1)).toMatchObject({
      budget: 1_000_000,
      spent: 2_000,
      own: 0,
    });
  });
});

describe("each route's calls, within its row", () => {
  it("POST /session/usage: the exhausting turn queues its telling, and calls nothing", async () => {
    await world();
    await funded(100);
    const calls = await counted(
      ACCOUNTS.agent,
      await callerOf(await seal("agent")),
      (access) =>
        UsageOps.reportUsage(
          access,
          { session: "s1", turns: [turn("t1", 1, 10)] },
          Date.now(),
        ),
    );
    expect(calls).toEqual([]);
  });

  it("POST /session and /session/wake: the one budget an agent spends from, however far above, and the way to it once", async () => {
    await world();
    await funded(100e6);
    // Seven agents above it, the furthest (the world's agent) the only one with a budget.
    const ids = [1, 2, 3, 4, 5, 6, 7].map((i) => 1_099_511_710_000 + i);
    let above: number[] = [];
    let maker = ACCOUNTS.agent;
    for (const id of ids) {
      await child(id, maker, above);
      above = [maker, ...above];
      maker = id;
    }
    const asks = async (): Promise<string[]> =>
      await counted(maker, await callerOf(await seal("person")), (access) =>
        BudgetSpendOps.standing(access.context, "test").catch(() => undefined),
      );
    // Made without saying whose budget, each spends from its maker's. A question is passed on six times at
    // most, and the next goes on from there.
    expect(await asks()).toEqual(
      ids
        .slice(0, -1)
        .reverse()
        .map((id) => "a" + String(id)),
    );
    expect(await asks()).toEqual(["a" + String(ACCOUNTS.agent)]);
    expect(await asks()).toEqual(["a" + String(ACCOUNTS.agent)]);
    for (const path of ["POST /session", "POST /session/wake"])
      expect(ceiling(path)).toBeGreaterThanOrEqual(6);
    // Seven agents made one under another is the point, and each is a real start: more than the
    // default 5 s when every package's suite runs at once.
  }, 20_000);

  it("POST /session/usage: never on a fine-grained token, though it's the agent's own", async () => {
    await world();
    const asked = async (token: "full" | "fine-grained"): Promise<number> =>
      (
        await call(
          ACCOUNTS.agent,
          await principalSeal("agent", token),
          "POST",
          "/session/usage",
          { session: "s1", turns: [turn("t1", 1, 10)] },
        )
      ).status;
    expect(await asked("fine-grained")).toBe(403);
    expect(await asked("full")).toBe(200);
  });

  it("POST /budget/fund: never on a fine-grained token, its owner's or an administrator's", async () => {
    await world();
    for (const as of ["person", "admin"] as const)
      await expect(
        counted(
          ACCOUNTS.agent,
          await callerOf(await principalSeal(as, "fine-grained")),
          (access) => BudgetMoneyOps.fund(access, { amount: 1000 }, Date.now()),
        ),
      ).rejects.toMatchObject({ status: 403 });
  });

  it("POST /budget/fund: a chain member no longer a member, then an administrator's check; the delivery waits on the queue", async () => {
    await world();
    // The worst its guard asks: the chain's membership (1), then the administrator's check (1).
    await setChain("agent", ["admin", "person"]);
    await funded(100);
    await report([turn("t1", 1, 10)]);
    const calls = await counted(
      ACCOUNTS.agent,
      await callerOf(await seal("admin")),
      (access) => BudgetMoneyOps.fund(access, { amount: 1000 }, Date.now()),
    );
    expect(calls).toEqual([
      "t" + String(ACCOUNTS.person),
      Account.objectName({ accountId: ACCOUNTS.admin }),
    ]);
    // Beside asking the budget above, which this one has none of (below).
    expect(calls.length).toBeLessThanOrEqual(ceiling("POST /budget/fund"));
  });

  it("PUT /budget/children/:id: whether it may be funded, then its money landing", async () => {
    await world();
    await funded(1000);
    const childId = ACCOUNTS.agent + 102;
    await child(childId, ACCOUNTS.agent);
    const calls = await counted(
      ACCOUNTS.agent,
      await callerOf(await seal("agent")),
      (access) =>
        BudgetMoneyOps.handOn(access, childId, { amount: 10 }, Date.now()),
    );
    const at = Account.objectName({ accountId: childId });
    expect(calls).toEqual([at, at]);
    expect(calls.length).toBeLessThanOrEqual(
      ceiling("PUT /budget/children/:id"),
    );
  });

  it("GET /budget and GET /usage/goals: the chain's membership", async () => {
    await world();
    // A reader in the chain, still a member of the owner's: one call to its Tenant each.
    await setChain("agent", ["stranger", "person"]);
    await setMembers("person", [], ["stranger"]);
    const reader = await callerOf(await seal("stranger"));
    const budget = await counted(ACCOUNTS.agent, reader, (access) =>
      BudgetOps.getBudget(access, new URLSearchParams()),
    );
    const goals = await counted(ACCOUNTS.agent, reader, (access) =>
      UsageOps.getGoals(access, new URLSearchParams()),
    );
    expect(budget).toEqual(["t" + String(ACCOUNTS.person)]);
    // The ceiling is a deputy's: its Tenant and its Account (DeputyOps), read in deputy.test.
    expect(budget.length).toBeLessThanOrEqual(ceiling("GET /budget"));
    expect(goals).toEqual(["t" + String(ACCOUNTS.person)]);
    expect(goals.length).toBeLessThanOrEqual(ceiling("GET /usage/goals"));
  });
});

describe("a funding named by its Idempotency-Key", () => {
  const budgetOf = async (id: number): Promise<number | null> =>
    (await stateOf(id)).budget;

  it("a person's, asked again, applies once and answers as the first did; another amount under it is 422", async () => {
    await world();
    await funded(1_000_000);
    const fund = async (amount: number, key: string) =>
      await call(ACCOUNTS.agent, await seal("person"), "POST", "/budget/fund", {
        amount,
        key,
      });
    const first = await fund(500_000, "retry-1");
    expect(first.status).toBe(200);
    const again = await fund(500_000, "retry-1");
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...(first.body as object), replayed: true });
    expect(await budgetOf(ACCOUNTS.agent)).toBe(1_500_000);
    expect((await fund(700_000, "retry-1")).status).toBe(422);
    expect(await budgetOf(ACCOUNTS.agent)).toBe(1_500_000);
    // Another key is another funding.
    expect((await fund(500_000, "retry-2")).status).toBe(200);
    expect(await budgetOf(ACCOUNTS.agent)).toBe(2_000_000);
    expect(
      (
        await call(
          ACCOUNTS.agent,
          await seal("person"),
          "POST",
          "/budget/fund",
          {
            amount: 1,
            key: "not a key",
          },
        )
      ).status,
    ).toBe(422);
  });

  it("an agent's allotment, asked again, neither allots nor funds twice", async () => {
    await world();
    await funded(5_000_000);
    const childId = ACCOUNTS.agent + 103;
    await child(childId, ACCOUNTS.agent);
    const give = async (amount: number) =>
      await call(
        ACCOUNTS.agent,
        await seal("agent"),
        "PUT",
        "/budget/children/" + String(childId),
        { amount, key: "allot-1" },
      );
    const first = await give(1_000_000);
    expect(first.status).toBe(200);
    const childBudget = await budgetOf(childId);
    const again = await give(1_000_000);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ child: { replayed: true } });
    expect(await budgetOf(childId)).toBe(childBudget);
    expect((await stateOf(ACCOUNTS.agent)).allotted).toBe(1_000_000);
    expect((await give(2_000_000)).status).toBe(422);
  });
});

describe("a call to Claude in githost's container", () => {
  const ask = async (id: number): Promise<unknown> =>
    (
      await call(
        id,
        await serviceSeal("auth", "budget", { for: ACCOUNTS.person }),
        "POST",
        "/budget/ask",
        null,
      )
    ).body;

  it("goes while anything is left, however little, and stops once it's spent", async () => {
    await world();
    expect(await ask(ACCOUNTS.agent)).toEqual({
      kind: "go",
      budgetId: ACCOUNTS.agent,
    });
    await funded(1e6);
    await spendMicros(ACCOUNTS.agent, 999_999);
    // Calls at once don't wait for each other, or hold anything.
    for (let i = 0; i < 3; i++)
      expect(await ask(ACCOUNTS.agent)).toEqual({
        kind: "go",
        budgetId: ACCOUNTS.agent,
      });
    // Each of them counts for what it cost, past the number.
    for (let i = 0; i < 3; i++) await spendMicros(ACCOUNTS.agent, 50_000);
    expect(await ask(ACCOUNTS.agent)).toEqual({ kind: "spent" });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ spent: 1_149_999 });
    await funded(1e6);
    expect(await ask(ACCOUNTS.agent)).toMatchObject({ kind: "go" });
  });

  it("asks the one budget an agent with none of its own spends from, with one call", async () => {
    const MID = 1_099_511_700_003;
    await world();
    await funded(1e6);
    await child(MID, ACCOUNTS.agent);
    expect(await ask(MID)).toEqual({ kind: "go", budgetId: ACCOUNTS.agent });
    const auth = await callerOf(
      await serviceSeal("auth", "budget", { for: ACCOUNTS.person }),
    );
    const calls = await counted(MID, auth, (access) =>
      BudgetSpendOps.ask(access),
    );
    expect(calls).toEqual(["a" + String(ACCOUNTS.agent)]);
    await spendMicros(ACCOUNTS.agent, 1e6);
    expect(await ask(MID)).toEqual({ kind: "spent" });
  });

  it("is refused once the agent is stopped, whatever is left, and goes again once it's started", async () => {
    await world();
    await funded(1e6);
    const stop = async (method: "PUT" | "DELETE"): Promise<void> => {
      const { status } = await call(
        ACCOUNTS.agent,
        await seal("person"),
        method,
        "/stop",
        null,
      );
      expect(status).toBeLessThan(300);
    };
    await stop("PUT");
    expect(await ask(ACCOUNTS.agent)).toEqual({ kind: "ended", by: "stop" });
    await stop("DELETE");
    expect(await ask(ACCOUNTS.agent)).toMatchObject({ kind: "go" });
  });

  it("is asked for auth's own word alone", async () => {
    await world();
    const { status } = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "POST",
      "/budget/ask",
      null,
    );
    expect(status).toBe(403);
  });
});
