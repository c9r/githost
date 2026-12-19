// Sessions beyond their fixtures: a start on the owner's pick, undone when its runner refuses; a
// renew and a resume; a stop that bumps the grant before the runner's stop job; goal and role set
// anew, each recast strictly later; moves applied in seq order, asleep told to the Inbox; the wake
// check's author rule; a runner's session token and the hour a retired agent's keeps; the list's
// pages; the owner told where it runs; usage let go with pruned sessions; the queue consumers; and
// each route's calls counted against its row in routes.ts.
import type {
  DurableObjectNamespace,
  DurableObjectState,
  SqlStorageValue,
  Message,
  MessageBatch,
} from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  type Principal,
} from "@githost/lib/claims";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as AgentsOps from "../../src/agents/agents-ops.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as AgentsRetellOps from "../../src/agents/agents-retell-ops.ts";
import * as AccountActor from "../../src/account/account-actor.ts";
import * as StreamOps from "../../src/stream/stream-ops.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import * as Money from "./money.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as CredentialOps from "../../src/credential/credential-ops.ts";
import type { Env } from "../../src/cloudflare.ts";
import type { Caller } from "../../src/route-guard.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as Session from "../../src/session/session.ts";
import * as SessionClient from "../../src/session/session-client.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionQueue from "../../src/session/session-queue.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { mintTunnelToken } from "../../src/session/tunnel-token.ts";
import type * as Stop from "../../src/stop/stop.ts";
import * as StopOps from "../../src/stop/stop-ops.ts";
import * as StopSql from "../../src/stop/stop-sql.ts";
import * as TranscriptOps from "../../src/transcript/transcript-ops.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import FAILED_CAUSES from "../../migrations/session-causes/0001-failed-causes.sql";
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
  runnerSeal,
  sentTo,
  serviceSeal,
  setChain,
  setMembers,
  stubOf,
  storeRunner,
} from "./replay.ts";

/** Matchers, typed (vitest types them `any`). */
const anyNumber: unknown = expect.any(Number);
const anyString: unknown = expect.any(String);
const having = (some: object): unknown => expect.objectContaining(some);
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const AGENT = ACCOUNTS.agent;

/** The world: the agent, its person owner (with runner r1), and an administrator; r1's queue empty. */
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("rr1"),
    async (_instance, state) => {
      await state.storage.deleteAll();
    },
  );
  await program({ lead: "Lead it.", scout: "Scout ahead." });
}

/** `mona/program` in the directory, and its Repo's roles (or hidden from the caller, or down). */
const PROGRAM = 901;
async function program(
  how: Readonly<Record<string, string>> | "hidden" | "down",
): Promise<void> {
  await env.directory
    .prepare(
      "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
        "VALUES (?, ?, 'program', 'program', 0, 'ready', 0) RETURNING id",
    )
    .bind(PROGRAM, ACCOUNTS.person)
    .all();
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(PROGRAM)),
    async (_instance, state) => {
      await state.storage.deleteAll();
      if (typeof how === "string") await state.storage.put(how, true);
      else await state.storage.put("roles", how);
    },
  );
}

/** The principal a seal from auth names. */
async function principalIn(bearer: string): Promise<Principal> {
  const opened = await getAuthClaims(
    new Request("https://auth/", {
      headers: { Authorization: "Bearer " + bearer },
    }),
    {
      keys: await importIssuerKeys(
        env.PRINCIPAL_PUBLIC_KEYS,
        env.SERVICE_PUBLIC_KEYS,
      ),
      self: "auth",
    },
  );
  if (opened?.claims.kind !== "agent") throw new Error("not an agent's seal");
  return opened.claims;
}

const seal = (as: FixtureAccount): Promise<string> =>
  principalSeal(as, "session");

/** The caller a route's guard makes of `bearer`. */
async function callerOf(bearer: string): Promise<Caller> {
  return { kind: "claims", opened: await open(bearer), seal: bearer };
}

/** A call to one of the world's Accounts with `bearer`, answered as status and JSON. */
async function call(
  account: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: account }),
  ).fetch("https://auth" + path, {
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

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

function text(value: unknown, ...path: string[]): string {
  const at = field(value, ...path);
  if (typeof at !== "string")
    throw new Error(path.join(".") + ": " + JSON.stringify(value));
  return at;
}

function num(value: unknown, ...path: string[]): number {
  const at = field(value, ...path);
  if (typeof at !== "number")
    throw new Error(path.join(".") + ": " + JSON.stringify(value));
  return at;
}

const startBody = (
  over: Partial<Session.StartBody> = {},
): Session.StartBody => ({
  runner: null,
  goal: { repo: "mona/site", number: 7 },
  message: null,
  role: null,
  fresh: false,
  resume: false,
  ...over,
});

/**
 * The person starts the agent's session: its view, as the start answered it (202: recorded, still
 * preparing). Then the agent's queue runs what's due, so its guide is read and its job queued
 * (session/prepare), as the alarm does moments after.
 */
async function start(
  over: Partial<Session.StartBody> = {},
): Promise<{ status: number; body: unknown }> {
  const answer = await call(AGENT, await seal("person"), "POST", "/session", {
    ...startBody(over),
  });
  if (answer.status === 202) await runDurableObjectAlarm(stubOf("agent"));
  return answer;
}

async function started(over: Partial<Session.StartBody> = {}): Promise<string> {
  const answer = await start(over);
  expect(answer.status, JSON.stringify(answer.body)).toBe(202);
  return text(answer.body, "id");
}

/** The agent's newest session, as its owner reads it. */
async function newest(): Promise<unknown> {
  const answer = await call(
    AGENT,
    await seal("person"),
    "GET",
    "/session",
    null,
  );
  expect(answer.status).toBe(200);
  return answer.body;
}

/** The jobs r1's queue was sent, in order. */
async function jobs(): Promise<unknown[]> {
  return (await sentTo(env.RunnerQueueDomain, "rr1"))
    .filter((s) => s.method === "POST" && s.path === "/jobs")
    .map((s) => s.body);
}

/** Make r1's queue's next enqueue answer `how`. */
async function nextEnqueue(
  how: { refuse: string } | { status: number } | "down",
): Promise<void> {
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("rr1"),
    async (_instance, state) => {
      if (how === "down") await state.storage.put("down", true);
      else if ("status" in how) await state.storage.put("status", how.status);
      else await state.storage.put("refuse", how.refuse);
    },
  );
}

const moveOf = (
  session: string,
  seq: number,
  state: Inbound.SessionState,
  over: Partial<Inbound.SessionMovedMessage> = {},
): Inbound.SessionMovedMessage => ({
  kind: "session/moved",
  agentId: AGENT,
  session,
  runner: "r1",
  seq,
  state,
  why: null,
  nativeId: "n-" + session,
  workdir: "/work/scout",
  kept: null,
  ...over,
});

/** The session-moved consumer's call: a runner moved the session. */
async function move(message: Inbound.SessionMovedMessage): Promise<void> {
  const answer = await call(
    AGENT,
    await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
    "POST",
    "/session/moved",
    message,
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(204);
}

/** The wake consumer's check, as it calls it. */
async function wakeCheck(
  body: Partial<Session.WakeCheckBody>,
): Promise<unknown> {
  const answer = await call(
    AGENT,
    await serviceSeal("auth", "inbox/wake", { for: AGENT }),
    "POST",
    "/session/wake-check",
    {
      authors: [ACCOUNTS.person],
      at: Date.now(),
      ...body,
    },
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}

/** Let `who` start agents on the person's computer, r1, as the person would on its page. */
async function allowOnLaptop(who: number): Promise<void> {
  await inAccount(ACCOUNTS.person, (context) => {
    RunnerSql.changeAllowed(
      context.sql,
      { accountId: ACCOUNTS.person, id: "r1" },
      {
        allowedId: who,
        change: "added",
        changedBy: ACCOUNTS.person,
        through: "session",
        at: Date.now(),
      },
    );
  });
}

/** Run `change` as an act by nobody, as a step no caller began: what a stop's audit entry needs. */
function acted<T>(context: Account.Context, change: () => T): T {
  return AuditSql.act(
    context.storage,
    { actor: Audit.NOBODY, now: Date.now() },
    change,
  );
}

function inAccount<R>(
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

/** An ended session `id` in the agent's record, started at `at`. */
function endedSession(context: Account.Context, id: string, at: number): void {
  const ref = { accountId: AGENT, id };
  SessionSql.insert(
    context.sql,
    {
      ...ref,
      runner: "r1",
      runnerOwnerId: ACCOUNTS.person,
      startedBy: ACCOUNTS.person,
      goal: null,
      message: null,
      renews: null,
      resumes: null,
      metered: false,
    },
    at,
  );
  SessionSql.move(context.sql, ref, "ended", at, { why: "stopped" });
}

/** What the agent's maker has been told about it, by title. */
async function makerHeard(): Promise<string[]> {
  return (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
    .filter((s) => s.path === "/deliver")
    .map((s) =>
      String(
        Reflect.get(Object(Reflect.get(Object(s.body), "subject")), "title"),
      ),
    );
}

/** The agent's session moments, told its home or still to be, oldest first, without until. */
async function startMoments(): Promise<unknown[]> {
  const sent = (
    await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
  ).flatMap((s): readonly unknown[] => {
    const events = field(s.body, "events");
    return Array.isArray(events) ? events : [];
  });
  const waiting = await inAccount(AGENT, (context) =>
    context.sql
      .exec<{ event: string }>("SELECT event FROM StreamEvent ORDER BY seq")
      .toArray()
      .map((r): unknown => JSON.parse(r.event)),
  );
  // One told and not yet let go is in both.
  const bySeq = new Map(
    [...sent, ...waiting]
      .filter(
        (e) =>
          field(e, "type") === "account/session" &&
          field(e, "accountId") === AGENT,
      )
      .map((e) => [Number(field(e, "seq")), e]),
  );
  return [...bySeq]
    .sort(([a], [b]) => a - b)
    .map(([, e]) => ({
      moment: field(e, "moment"),
      why: field(e, "why"),
      detail: field(e, "detail"),
    }));
}

describe("an agent's own seal at its Account", () => {
  it("is refused once its grant version moved past it, as at its home", async () => {
    await world();
    const sealed = await seal("agent");
    expect(
      (await call(ACCOUNTS.agent, sealed, "GET", "/budget", null)).status,
    ).toBe(200);
    // Its grant narrowed, its token revoked or it stopped: the version moves on.
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentGrant SET version = version + 1 WHERE accountId = ? RETURNING version",
          ACCOUNTS.agent,
        )
        .toArray();
    });
    const stale = await call(ACCOUNTS.agent, sealed, "GET", "/budget", null);
    expect(stale.status).toBe(401);
    expect(stale.body).toMatchObject({ type: "grant-stale" });
    // Not at another account: a person's seal there has no grant to compare.
    expect(
      (await call(ACCOUNTS.agent, await seal("person"), "GET", "/budget", null))
        .status,
    ).toBe(200);
  });
});

describe("a fine-grained token", () => {
  it("starts, steers and wakes no session: the runner would hold more than it does", async () => {
    await world();
    for (const as of ["person", "admin"] as const) {
      const narrow = await principalSeal(as, "fine-grained");
      for (const [method, path, body] of [
        ["POST", "/session", startBody()],
        ["PUT", "/session/goal", { goal: null, message: "go" }],
        ["POST", "/session/wake", null],
      ] as const)
        expect(
          (await call(ACCOUNTS.agent, narrow, method, path, body)).status,
          as + " " + method + " " + path,
        ).toBe(403);
    }
  });
});

describe("what a session was told as it started", () => {
  it("is read, as its transcript is, with a full credential: its owner's fine-grained token gets the session without it", async () => {
    await world();
    const id = await started({ message: "the words it began with" });
    const full = await seal("person");
    const narrow = await principalSeal("person", "fine-grained");
    for (const [bearer, message] of [
      [full, "the words it began with"],
      [narrow, null],
    ] as const) {
      const one = await call(AGENT, bearer, "GET", "/session", null);
      const byId = await call(AGENT, bearer, "GET", "/session/" + id, null);
      const list = await call(AGENT, bearer, "GET", "/session/list", null);
      expect([one.status, byId.status, list.status]).toEqual([200, 200, 200]);
      expect(one.body).toMatchObject({ id, message });
      expect(byId.body).toMatchObject({ id, message });
      expect(list.body).toMatchObject({ sessions: [{ id, message }] });
    }
  });
});

describe("a session's principal", () => {
  it("makes, rotates and revokes no token, and changes no profile; the agent unbound may", async () => {
    await world();
    const bound = await principalSeal("agent", "session", false, "s-bound");
    const body = {
      name: "ci",
      full: false,
      permissions: { contents: "read" },
      repositories: [7],
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    };
    const made = await call(ACCOUNTS.agent, bound, "POST", "/tokens", body);
    expect(made).toMatchObject({ status: 403 });
    for (const [method, path, b] of [
      ["DELETE", "/tokens/t1", null],
      ["POST", "/tokens/t1/rotate", null],
      ["PATCH", "/", { name: "renamed" }],
    ] as const)
      expect((await call(ACCOUNTS.agent, bound, method, path, b)).status).toBe(
        403,
      );
    // The same agent, not bound to a session, still makes its own.
    const own = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "POST",
      "/tokens",
      body,
    );
    expect(own.status).toBe(201);
  });
});

/** The agent's budget, $20, with nothing left: `allotted` handed to agents it made, the rest spent. */
function spendAll(context: Account.Context, allotted = 0): void {
  Money.given(context, 20_000_000);
  Money.spent(context, 20_000_000 - allotted);
  if (allotted === 0) return;
  const other = AGENT + 900;
  LedgerSql.append(
    context,
    Ledger.moneyEntry({
      id: "fund:" + crypto.randomUUID(),
      kind: "open",
      at: Date.now(),
      microUsd: -allotted,
      agentId: other,
      otherId: other,
      byId: AGENT,
    }),
  );
}

/** The person funds the agent with a dollar more. */
async function fund(): Promise<void> {
  const answer = await call(
    AGENT,
    await seal("person"),
    "POST",
    "/budget/fund",
    { amount: 1_000_000 },
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

const SPENT = {
  status: 422,
  body: {
    type: "budget",
    message: "mona/scout has nothing left of its $20.00 budget: fund it first",
  },
};

/**
 * The person starts the agent, and `meanwhile` happens to it while the owner picks its runner, where
 * the start awaits: what the start threw. Nothing may be left live.
 */
async function startDuringPick(
  meanwhile: (context: Account.Context) => void,
): Promise<unknown> {
  return await inAccount(AGENT, async (context) => {
    const AccountDomain: DurableObjectNamespace = new Proxy(
      context.env.AccountDomain,
      {
        get(target, prop): unknown {
          if (prop !== "getByName") {
            const value: unknown = Reflect.get(target, prop);
            return value;
          }
          return (name: string) => {
            meanwhile(context);
            return target.getByName(name);
          };
        },
      },
    );
    const access: Account.ContextAccess = {
      context: { ...context, env: { ...context.env, AccountDomain } },
      caller: { kind: "claims", opened: await open(await seal("person")) },
      rid: "test",
    };
    try {
      await SessionOps.startSession(access, startBody(), Date.now());
      return undefined;
    } catch (error) {
      return error;
    } finally {
      expect(SessionSql.selectLive(context.sql, AGENT)).toBeUndefined();
      expect(SessionSql.list(context.sql, AGENT, null, 10)).toEqual([]);
    }
  });
}

describe("an agent with nothing left of its budget", () => {
  it("isn't started, by anyone who may start it, until it's funded", async () => {
    await world();
    await inAccount(AGENT, (c) => {
      spendAll(c);
    });
    expect(await start()).toMatchObject(SPENT);
    // Naming the runner skips the owner's pick, not the check.
    expect(await start({ runner: "r1" })).toMatchObject(SPENT);
    expect(
      await call(AGENT, await seal("admin"), "POST", "/session", startBody()),
    ).toMatchObject(SPENT);
    expect(await jobs()).toEqual([]);
    expect(
      (await call(AGENT, await seal("person"), "GET", "/session", null)).status,
    ).toBe(404);
    await fund();
    await started();
    expect(await jobs()).toHaveLength(1);
  });

  it("is told apart when it handed its budget on rather than spent it", async () => {
    await world();
    await inAccount(AGENT, (context) => {
      spendAll(context, 18_000_000);
    });
    expect(await start()).toMatchObject({
      status: 422,
      body: {
        type: "budget",
        message:
          "mona/scout has nothing left of its $20.00 budget (it handed $18.00 to agents it made): fund it first",
      },
    });
    expect(await jobs()).toEqual([]);
  });

  it("isn't resumed, renewed or woken; its live session stays as it was", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    await inAccount(AGENT, (c) => {
      spendAll(c);
    });
    const count = (await jobs()).length;
    expect(await start({ fresh: true })).toMatchObject(SPENT);
    const wake = async (): Promise<{ status: number; body: unknown }> =>
      await call(AGENT, await seal("person"), "POST", "/session/wake", null);
    expect(await wake()).toMatchObject(SPENT);
    expect(await jobs()).toHaveLength(count);
    expect(await newest()).toMatchObject({ id, state: "asleep" });
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await start({ resume: true })).toMatchObject(SPENT);
    expect(await jobs()).toHaveLength(count);
  });

  it("keeps a goal or role set meanwhile, and isn't woken for it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    await inAccount(AGENT, (c) => {
      spendAll(c);
    });
    const count = (await jobs()).length;
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      { goal: { repo: "mona/site", number: 8 }, message: null },
    );
    expect(set).toMatchObject({
      status: 200,
      body: { goal: { repo: "mona/site", number: 8 }, goalVersion: 1 },
    });
    expect(await jobs()).toHaveLength(count);
    // With headroom again, the same change wakes it.
    await fund();
    await call(AGENT, await seal("person"), "PUT", "/session/goal", {
      goal: { repo: "mona/site", number: 9 },
      message: null,
    });
    expect(await jobs()).toHaveLength(count + 1);
    // Each in the agent's audit log as the person's, by version: never the goal's words.
    const goals = await inAccount(AGENT, (c) =>
      AuditSql.selectAfter(c.sql, 0, 50)
        .map((r) => r.entry)
        .filter((e) => e.what === "goal"),
    );
    expect(
      goals.map((e) => [
        e.before?.["version"],
        e.after?.["version"],
        e.after?.["set"],
      ]),
    ).toEqual([
      [0, 1, true],
      [1, 2, true],
    ]);
    expect(JSON.stringify(goals)).not.toContain("mona/site");
  });

  it("with none of its own, isn't started or woken while the budget it spends from is spent", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const HOLDER = 1_099_511_799_999;
    await Money.holder(HOLDER, 5_000_000);
    await inAccount(HOLDER, (c) => {
      Money.spent(c, 5_000_000);
    });
    await inAccount(AGENT, (c) => {
      Money.spendsFrom(c, HOLDER);
    });
    const above = {
      status: 422,
      body: {
        type: "budget",
        message:
          "mona/scout has no budget of its own, and the budget above it that it spends from is spent: fund that one, or give mona/scout a budget of its own",
      },
    };
    const count = (await jobs()).length;
    expect(
      await call(AGENT, await seal("person"), "POST", "/session/wake", null),
    ).toMatchObject(above);
    expect(await start({ fresh: true })).toMatchObject(above);
    expect(await jobs()).toHaveLength(count);
    // A budget of its own, and it goes on.
    await fund();
    expect(
      (await call(AGENT, await seal("person"), "POST", "/session/wake", null))
        .status,
    ).toBe(204);
  });

  it("a raise above wakes it only when money stopped it: not one a person stopped or retired", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const HOLDER = 1_099_511_799_999;
    await Money.holder(HOLDER, 5_000_000);
    await inAccount(AGENT, (c) => {
      Money.spendsFrom(c, HOLDER);
    });
    const spentAbove = (): Promise<void> =>
      inAccount(HOLDER, (c) => {
        const { budget, spent } = Money.stateOf(c);
        Money.spent(c, (budget ?? 0) - spent, { agentId: AGENT });
      });
    const raise = async (): Promise<void> => {
      await inAccount(HOLDER, (c) => {
        Money.given(c, 4_000_000);
      });
      const answer = await call(
        AGENT,
        await serviceSeal("auth", "budget", { for: HOLDER }),
        "POST",
        "/budget/above",
        { budgetId: HOLDER, left: 4_000_000 },
      );
      expect(answer.status).toBe(204);
    };
    const funded = async (): Promise<number> =>
      (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
        (s) =>
          s.path === "/deliver" &&
          JSON.stringify(s.body).includes(
            "the budget you spend from was raised",
          ),
      ).length;
    // Stopped for money, then raised: told, and the delivery may wake it.
    await spentAbove();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "budget" });
    await raise();
    expect(await funded()).toBe(1);
    expect(await wakeCheck({})).toMatchObject({ wake: true, session: id });
    // Stopped by a person, and the money runs out meanwhile: a raise tells it, but nothing it hears
    // wakes it, as it has no live session; only a start lifts the stop.
    await spentAbove();
    const stop = await call(AGENT, await seal("person"), "PUT", "/stop", null);
    expect(stop.status).toBe(200);
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    await raise();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "no-session" });
    // Retired: not even told.
    await spentAbove();
    const told = await funded();
    await inAccount(AGENT, (c) => {
      AccountSql.update(c.sql, { accountId: AGENT, retiredAt: Date.now() });
    });
    await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
      (instance) => {
        if (instance instanceof AccountDomain) {
          instance.context = undefined;
          instance.schema.forget();
        }
      },
    );
    await raise();
    expect(await funded()).toBe(told);
  });

  it("is refused when the spend lands during the owner's pick", async () => {
    await world();
    const refused = await startDuringPick(spendAll);
    expect(refused).toMatchObject({ status: 422, type: "budget" });
    expect(await jobs()).toEqual([]);
  });
});

describe("starting", () => {
  it("takes a goal in words, alone or with an issue, and passes them to the runner", async () => {
    await world();
    const words = "Make the login page load in under a second.";
    const answer = await start({ goal: { text: words } });
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    expect(answer.body).toMatchObject({ goal: { text: words } });
    const [job] = await jobs();
    expect(job).toMatchObject({
      spec: { kind: "start", goal: { text: words } },
    });
    // Words alone name no repository, so the runner clones none of its own accord.
    expect(field(job, "spec", "repos")).toBeUndefined();
    // Set again: an issue with words.
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      {
        goal: { repo: "mona/site", number: 8, text: "Only the mobile half." },
        message: null,
      },
    );
    expect(set).toMatchObject({
      status: 200,
      body: {
        goal: { repo: "mona/site", number: 8, text: "Only the mobile half." },
      },
    });
    // Keys: what an agent's list says it's on.
    expect(Session.goalKey({ text: "  Make it\n fast " })).toBe(
      '"Make it fast"',
    );
    expect(
      Session.goalKey({
        repo: "mona/site",
        number: 8,
        text: "Only the mobile half.",
      }),
    ).toBe("mona/site#8");
    // Words that are empty, or past the most, aren't a goal.
    for (const goal of [
      { text: "  " },
      { text: "x".repeat(Session.MAX_GOAL_TEXT + 1) },
    ]) {
      const refused = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/goal",
        {
          goal,
          message: null,
        },
      );
      expect(refused.status).toBe(422);
    }
  });

  it("starts on the owner's pick, records it starting, and queues the start on that runner", async () => {
    await world();
    const answer = await start();
    expect(answer.status).toBe(202);
    expect(answer.body).toMatchObject({
      runner: "r1",
      runnerOwnerId: ACCOUNTS.person,
      state: "starting",
      startedBy: ACCOUNTS.person,
      goal: { repo: "mona/site", number: 7 },
    });
    const [job] = await jobs();
    expect(job).toMatchObject({
      spec: {
        kind: "start",
        session: text(answer.body, "id"),
        by: "mona",
        agent: { login: "mona/scout", budget: false },
        goal: { repo: "mona/site", number: 7 },
      },
      agentId: AGENT,
      ownerId: ACCOUNTS.person,
    });
    expect(text(job, "spec", "agent", "email")).toMatch(
      new RegExp("^" + String(AGENT) + "\\+mona\\.scout@noreply\\."),
    );
    // The same start asked again answers the session it started, queueing nothing more; another
    // start is busy while that one is live.
    const again = await start();
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      id: text(answer.body, "id"),
      again: true,
    });
    expect((await start({ message: "Another." })).status).toBe(409);
    expect(await jobs()).toHaveLength(1);
  });

  it("a job says its agent has a budget, so a runner that can't keep one refuses it", async () => {
    await world();
    await inAccount(AGENT, (c) => {
      Money.given(c, 5_000_000);
    });
    expect((await start()).status).toBe(202);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "start", agent: { login: "mona/scout", budget: true } },
    });
  });

  it("a stranger is told there's no such agent; a site administrator may start it, on a computer that lets them", async () => {
    await world();
    const stranger = await call(
      AGENT,
      await seal("stranger"),
      "POST",
      "/session",
      startBody(),
    );
    expect(stranger.status).toBe(404);
    // Not on the person's laptop, which takes only those the person adds.
    const refused = await call(
      AGENT,
      await seal("admin"),
      "POST",
      "/session",
      startBody(),
    );
    expect(refused.status).toBe(422);
    expect(refused.body).toEqual({
      type: "not-allowed",
      message:
        "laptop is mona's computer, whose list doesn't have " +
        "ada" +
        " on it. Ask mona to add " +
        "ada" +
        " on laptop's page",
    });
    await allowOnLaptop(ACCOUNTS.admin);
    const admin = await call(
      AGENT,
      await seal("admin"),
      "POST",
      "/session",
      startBody(),
    );
    expect(admin.status).toBe(202);
    expect(admin.body).toMatchObject({ startedBy: ACCOUNTS.admin });
  });

  it("fails when its runner refuses for good, tries again while it may pass, and never stays starting", async () => {
    await world();
    // Refused for good: answered 202 as recorded, then its queue fails it, saying why.
    await nextEnqueue({ refuse: "busy" });
    const refused = await start();
    expect(refused.status).toBe(202);
    expect(refused.body).toMatchObject({
      state: "starting",
      pending: ["runner"],
      again: false,
    });
    expect(await newest()).toMatchObject({
      id: text(refused.body, "id"),
      state: "ended",
      endedWhy: matching(/^failed: /),
      failed: having({ why: "start" }),
    });
    await nextEnqueue({ refuse: "wrong-owner" });
    expect((await start()).status).toBe(202);
    expect(await newest()).toMatchObject({ state: "ended" });
    // Down: still starting, tried again with backoff, and queued once it's back.
    await nextEnqueue("down");
    const down = text((await start()).body, "id");
    expect(await newest()).toMatchObject({ id: down, state: "starting" });
    const tries = async (): Promise<number> =>
      (await jobs()).filter((j) => field(j, "spec", "session") === down).length;
    expect(await tries()).toBe(1);
    const due = (): Promise<void> =>
      inAccount(AGENT, (c) => {
        c.sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/prepare'",
        );
      });
    await due();
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await tries()).toBe(2);
    expect(await newest()).toMatchObject({ id: down, state: "starting" });
    expect(
      await inAccount(AGENT, (c) =>
        SessionSql.selectPrepare(c.sql, { accountId: AGENT, id: down }),
      ),
    ).toBeUndefined();
    // The two refused for good were told; the one that got through on a retry tells nobody. (A retry
    // whose first try reached the queue is answered its job again there: runner-queue-domain.test.)
    expect(await makerHeard()).toHaveLength(2);
  });

  it("no start stays starting: one still failing ten minutes on ends failed, its maker hears, and the next start goes", async () => {
    await world();
    await nextEnqueue("down");
    const id = text((await start()).body, "id");
    expect(await newest()).toMatchObject({ id, state: "starting" });
    // Ten minutes on, its next try is its last.
    await nextEnqueue("down");
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE SessionPrepare SET giveUpAt = ?", Date.now());
      c.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/prepare'",
      );
    });
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await newest()).toMatchObject({
      id,
      state: "ended",
      endedWhy: "failed: The queue is down",
    });
    // Its maker hears, and its supervisors' timeline has it, as a start its runner refuses.
    expect(await makerHeard()).toEqual([
      "mona/scout didn't start: githost couldn't run it just now",
    ]);
    expect(await startMoments()).toEqual([
      { moment: "failed", why: "start", detail: "The queue is down" },
    ]);
    expect(
      await inAccount(AGENT, (c) => ({
        prepare: SessionSql.selectPrepare(c.sql, { accountId: AGENT, id }),
        queued: c.sql
          .exec(
            "SELECT messageId FROM actor_queue WHERE type = 'session/prepare'",
          )
          .toArray().length,
      })),
    ).toEqual({ prepare: undefined, queued: 0 });
    // A guide that can't be read is the same: the start fails, saying why.
    await program("down");
    const role = { role: "lead", program: "mona/program" };
    const guided = text((await start({ role })).body, "id");
    // The check passed; the read came back down, and is tried again.
    expect(await newest()).toMatchObject({ id: guided, state: "starting" });
    // Nothing live after a failure: the next start goes.
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE SessionPrepare SET giveUpAt = ?", Date.now());
      c.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/prepare'",
      );
    });
    await program("down");
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await newest()).toMatchObject({
      id: guided,
      state: "ended",
      endedWhy: matching(/^failed: mona\/program didn't answer/),
    });
    expect((await start()).status).toBe(202);
    expect(await newest()).toMatchObject({ state: "starting" });
  });

  it("refuses a start whose agent is revoked or retired during the owner's pick, leaving nothing live", async () => {
    await world();
    for (const column of ["revokedAt", "retiredAt"] as const) {
      const refused = await startDuringPick((context) => {
        AccountSql.update(context.sql, {
          accountId: AGENT,
          [column]: Date.now(),
        });
      });
      await inAccount(AGENT, (context) => {
        AccountSql.update(context.sql, { accountId: AGENT, [column]: null });
      });
      expect(refused, column).toMatchObject({ status: 422, type: "revoked" });
    }
    expect(await jobs()).toEqual([]);
  });

  it("renews the live session on its runner, keeping its goal and role, and resumes a stopped one", async () => {
    await world();
    const first = await started({
      runner: "r1",
      role: { role: "lead", program: "mona/program" },
    });
    await move(moveOf(first, 1, "running"));
    // A renew needs a live session, on its own runner.
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(202);
    const second = text(renew.body, "id");
    // Its guide is read from its queue: pending in the answer, the session's once read.
    expect(renew.body).toMatchObject({
      renews: first,
      goal: { repo: "mona/site", number: 7 },
      guide: null,
      pending: ["guide", "runner"],
    });
    expect(await newest()).toMatchObject({
      id: second,
      guide: { role: "lead", program: "mona/program" },
    });
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "sessions")).toMatchObject([
      { id: second, state: "starting" },
      { id: first, state: "stopping" },
    ]);
    // By id: the renewed session names what renewed it; neither has reported usage yet.
    const renewed = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(renewed.status).toBe(200);
    expect(renewed.body).toMatchObject({
      id: first,
      usage: null,
      renewedBy: { id: second, startedBy: ACCOUNTS.person },
    });
    expect(
      (
        await call(
          AGENT,
          await seal("stranger"),
          "GET",
          "/session/" + first,
          null,
        )
      ).status,
    ).toBe(404);
    expect(
      (await call(AGENT, await seal("person"), "GET", "/session/nope", null))
        .status,
    ).toBe(404);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "fresh", session: second, ends: first },
    });
    // The renewed one ends; the new one runs, then stops as asked.
    await move(moveOf(first, 2, "ended", { why: "renewed" }));
    await move(moveOf(second, 1, "running"));
    const stop = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(stop.status).toBe(204);
    await move(moveOf(second, 2, "ended", { why: "stopped" }));
    // Resumed: its conversation, on its runner.
    const resumed = await start({ resume: true });
    expect(resumed.status).toBe(202);
    expect(resumed.body).toMatchObject({ resumes: second, runner: "r1" });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "resume", resumes: second, native_id: "n-" + second },
    });
  });

  it("starts on a computer named by its name, resumes there by name, and refuses a name that's none of the owner's, listing theirs", async () => {
    await world();
    const first = await started({ runner: "Laptop" });
    expect(await newest()).toMatchObject({ id: first, runner: "r1" });
    await move(moveOf(first, 1, "running"));
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    const unknown = await start({ runner: "studio" });
    expect(unknown.status).toBe(422);
    expect(unknown.body).toMatchObject({ type: "no-runner" });
    expect(text(unknown.body, "message")).toContain("laptop (r1)");
    const resumed = await start({ resume: true, runner: " LAPTOP " });
    expect(resumed.status).toBe(202);
    expect(resumed.body).toMatchObject({ resumes: first, runner: "r1" });
  });

  it("puts a renewed session back to work when its runner never answered the renewal, unless it was stopped since", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(202);
    const second = text(renew.body, "id");
    // The renewal is never answered: its queue says the old one may still run, and the new one failed.
    // The queue sends the new one's end first, but a retry can put it behind: the old one's move is
    // refused, retryably, until that end lands (an agent has one live session).
    const early = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/moved",
      moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED }),
    );
    expect(early.status).toBe(503);
    await move(
      moveOf(second, 1, "ended", {
        why: "failed: its runner took it and never answered",
      }),
    );
    await move(moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED }));
    // Whoever made it hears the renewal didn't start, and that the old session goes on.
    expect(await makerHeard()).toEqual([
      expect.stringContaining("didn't start"),
      "mona/scout is back at work in its session: its renewal didn't start, so that one goes on",
    ]);
    expect((await startMoments()).slice(-2)).toEqual([
      expect.objectContaining({ moment: "failed", why: "start" }),
      { moment: "resumed", why: null, detail: null },
    ]);
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "sessions")).toMatchObject([
      { id: second, state: "ended" },
      { id: first, state: "running" },
    ]);
    // It's the agent's session again: what acts on "its session" by id finds it.
    const current = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session",
      null,
    );
    expect(current.body).toMatchObject({ id: first, state: "running" });
    // Its agent stopped meanwhile, a session isn't put back.
    expect(
      (await call(AGENT, await seal("person"), "PUT", "/stop", null)).status,
    ).toBe(200);
    const stopped = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(stopped.body).toMatchObject({ id: first, state: "stopping" });
    await move(moveOf(first, 3, "running", { why: Inbound.NOT_RENEWED }));
    const after = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(after.body).toMatchObject({ id: first, state: "stopping" });
  });

  it("puts a session back to work though its renewal was itself renewed meanwhile", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const second = text((await start({ fresh: true, goal: null })).body, "id");
    // Its own words: the same start said again is taken as a retry of the second.
    const third = text(
      (await start({ fresh: true, goal: null, message: "Again." })).body,
      "id",
    );
    expect(third).not.toBe(second);
    await move(moveOf(second, 1, "ended", { why: "failed: no answer" }));
    // The third, which the runner's queue refuses, is still starting here: the move comes back later.
    const back = moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED });
    const early = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/moved",
      back,
    );
    expect(early.status).toBe(503);
    await move(moveOf(third, 1, "ended", { why: "failed: refused" }));
    await move(back);
    const after = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(after.body).toMatchObject({ id: first, state: "running" });
  });

  it("puts a session that was asleep back to sleep when its renewal didn't start: no word of work, what it waits on kept, its Inbox told", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const until = Date.now() + 60_000;
    await move(moveOf(first, 2, "asleep", { until }));
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(202);
    const told = async (): Promise<number> =>
      (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
        (s) => s.path === "/asleep",
      ).length;
    const before = await told();
    await move(
      moveOf(text(renew.body, "id"), 1, "ended", {
        why: "failed: no room here",
      }),
    );
    const heard = (await makerHeard()).length;
    await move(moveOf(first, 3, "asleep", { why: Inbound.NOT_RENEWED }));
    expect(await makerHeard()).toHaveLength(heard);
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(list.body).toMatchObject({ id: first, state: "asleep" });
    const kept = await runInDurableObject(stubOf("agent"), (_i, state) =>
      state.storage.sql
        .exec("SELECT waitsUntil, wakeRefused FROM Session WHERE id = ?", first)
        .one(),
    );
    expect(kept).toEqual({ waitsUntil: until, wakeRefused: null });
    expect(await told()).toBe(before + 1);
    // Still held until its limit resets, as before its renewal.
    expect(await wakeCheck({})).toEqual({ wake: false, why: "waiting" });
  });

  it("renews a session still starting, whose runner never answered, though a plain start over it is busy", async () => {
    await world();
    const first = await started();
    expect((await start({ message: "Another." })).status).toBe(409);
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status, JSON.stringify(renew.body)).toBe(202);
    const second = text(renew.body, "id");
    expect(renew.body).toMatchObject({
      renews: first,
      state: "starting",
      goal: { repo: "mona/site", number: 7 },
    });
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "sessions")).toMatchObject([
      { id: second, state: "starting" },
      { id: first, state: "stopping", endedBy: ACCOUNTS.person },
    ]);
    expect(await jobs()).toMatchObject([
      { spec: { kind: "start", session: first } },
      { spec: { kind: "fresh", session: second, ends: first } },
    ]);
    // The new one is live and starting: a plain start over it is still busy.
    expect((await start({ message: "Another." })).status).toBe(409);
  });

  it("an undo of a renew of a session that never started puts it back starting, and a refused renew leaves it so", async () => {
    await world();
    const first = await started();
    // Refused by its runner, the renew fails, and the session it renewed is put back starting.
    await nextEnqueue({ refuse: "busy" });
    const refused = text((await start({ fresh: true, goal: null })).body, "id");
    const sessions = async (): Promise<unknown> =>
      field(
        (await call(AGENT, await seal("person"), "GET", "/session/list", null))
          .body,
        "sessions",
      );
    expect(await sessions()).toMatchObject([
      { id: refused, state: "ended", endedWhy: matching(/^failed: /) },
      { id: first, state: "starting" },
    ]);
    const second = text((await start({ fresh: true, goal: null })).body, "id");
    expect(
      (
        await call(
          AGENT,
          await serviceSeal("auth", "session", { for: AGENT }),
          "POST",
          "/session/undo",
          { session: second, why: "the queue didn't answer" },
        )
      ).status,
    ).toBe(204);
    expect(await sessions()).toMatchObject([
      { id: second, state: "ended" },
      { id: refused, state: "ended" },
      { id: first, state: "starting" },
    ]);
  });

  it("resumes the last conversation past starts since that never ran", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    // A start given up before its container came: ended, with no conversation of its own.
    const refused = await started({ resume: true });
    await move(
      moveOf(refused, 1, "ended", {
        why: "githost couldn't run it",
        nativeId: null,
      }),
    );
    const resumed = await start({ resume: true });
    expect(resumed.status).toBe(202);
    expect(resumed.body).toMatchObject({ resumes: first, runner: "r1" });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "resume", resumes: first, native_id: "n-" + first },
    });
  });

  it("an undo of a renew's start puts the renewed session back, asleep; twice changes nothing", async () => {
    await world();
    const first = await started();
    await move(moveOf(first, 1, "running"));
    const second = text((await start({ fresh: true })).body, "id");
    const undo = async (): Promise<number> =>
      (
        await call(
          AGENT,
          await serviceSeal("auth", "session", { for: AGENT }),
          "POST",
          "/session/undo",
          { session: second, why: "the queue didn't answer" },
        )
      ).status;
    expect(await undo()).toBe(204);
    expect(await undo()).toBe(204);
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "sessions")).toMatchObject([
      { id: second, state: "ended", endedWhy: "the queue didn't answer" },
      { id: first, state: "asleep" },
    ]);
  });
});

describe("stopping", () => {
  it("ends the session alone, the agent unsuspended: it queues the runner's stop; a runner with nothing to stop ends it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const version = (): Promise<number | undefined> =>
      inAccount(AGENT, (c) => AgentsSql.selectGrant(c.sql, AGENT)?.version);
    const before = await version();
    const stop = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(stop.status).toBe(204);
    // Not suspended: its grant, and every token it holds elsewhere, are as they were.
    expect(await version()).toBe(before);
    expect(
      await inAccount(AGENT, (c) => StopSql.selectMark(c.sql, AGENT)),
    ).toBeUndefined();
    expect(await newest()).toMatchObject({
      state: "stopping",
      endedBy: ACCOUNTS.person,
    });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "stop", session: id, by: "mona" },
    });
    // Asked again, the runner is asked again (its queue keeps one), and nothing else changes.
    await nextEnqueue("down");
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(503);
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    expect((await jobs()).slice(1)).toMatchObject([
      { spec: { kind: "stop", session: id } },
      { spec: { kind: "stop", session: id } },
      { spec: { kind: "stop", session: id } },
    ]);
    expect(await version()).toBe(before);
    // A refusal that doesn't say it's gone leaves it stopping.
    await nextEnqueue({ refuse: "jobs-full" });
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(409);
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    await move(moveOf(id, 2, "ended"));

    const next = await started({ runner: "r1" });
    await move(moveOf(next, 1, "asleep"));
    await nextEnqueue({ refuse: "no-session" });
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    expect(await newest()).toMatchObject({ id: next, state: "ended" });
  });
});

describe("an agent revoked or retired while its session runs", () => {
  /** The agent running a session on r1, and a token its runner holds for it. */
  const running = async (): Promise<{ id: string; held: string }> => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    return { id, held: text(await runnersToken(id), "token") };
  };
  const runnersToken = async (id: string): Promise<unknown> =>
    (
      await call(
        AGENT,
        await runnerSeal("r1", "person"),
        "GET",
        "/session/token?session=" + id,
        null,
      )
    ).body;
  const stands = async (token: string): Promise<boolean> => {
    const hash = await Credential.hash(token);
    return await inAccount(AGENT, (c) =>
      CredentialOps.standsByHash(c, hash, Date.now()),
    );
  };
  const verify = (token: string): Promise<{ status: number; body: unknown }> =>
    call(AGENT, token, "POST", "/verify", {
      aud: ["auth"],
      rid: "test",
      meter: null,
    });
  /** What its home was told of `type`, in order. */
  const told = async (type: string): Promise<readonly unknown[]> =>
    (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))).flatMap(
      (s) => {
        const events = field(s.body, "events");
        const list: readonly unknown[] = Array.isArray(events) ? events : [];
        return list.filter((e) => field(e, "type") === type);
      },
    );
  const grantTold = async (): Promise<unknown> =>
    (await told("account/grant")).at(-1);
  const stopJob = (id: string, by: string): unknown =>
    having({ spec: having({ kind: "stop", session: id, by }) });
  const retireJob = (id: string, by: string): unknown =>
    having({ spec: having({ kind: "retire", session: id, by }) });

  it("revoked, is stopped on its runner, and its token is done at once", async () => {
    const { id, held } = await running();
    expect(await stands(held)).toBe(true);
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/revoke",
      null,
    );
    expect(answer.status).toBe(200);
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    expect(await stands(held)).toBe(false);
    expect((await verify(held)).status).toBe(401);
    expect(await runnersToken(id)).toEqual({ refused: "ended" });
    expect(await grantTold()).toMatchObject({
      grant: { repos: [] },
      stopped: null,
    });
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).at(-1)).toEqual(stopJob(id, "mona"));
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await newest()).toMatchObject({ id, state: "ended" });
  });

  it("revoked, is stopped on its runner in the same drain while a billing event is held on Stripe", async () => {
    const { id } = await running();
    const HOUR_MS = 3_600_000;
    // A Stripe event whose receiver threw, held for six hours as at its later attempts.
    await inAccount(AGENT, (c) => {
      QueueSql.enqueue(
        c.sql,
        {
          type: "billing/stripe",
          event: {
            id: "evt_held",
            type: "customer.subscription.updated",
            customer: "cus_held",
            subscription: "sub_held",
          },
        },
        { priority: Queue.PRIORITY_FOREGROUND },
      );
      const held = QueueSql.claim(c.sql, Date.now()).claimed;
      if (held?.type !== "billing/stripe") throw new Error("not claimed");
      QueueSql.hold(c.sql, held, {
        until: Date.now() + 6 * HOUR_MS,
        attempts: 12,
      });
    });
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/revoke",
      null,
    );
    expect(answer.status).toBe(200);
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).at(-1)).toEqual(stopJob(id, "mona"));
    // Billing's lane waits out its hold; the stop's own follow-up, scheduled for later, isn't held.
    const now = Date.now();
    expect(
      await inAccount(AGENT, (c) =>
        c.sql
          .exec<{ type: string; heldUntil: number | null; scheduled: number }>(
            "SELECT type, heldUntil, scheduled FROM actor_queue ORDER BY messageId",
          )
          .toArray()
          .map((r) => [r.type, r.heldUntil !== null, r.scheduled > now]),
      ),
    ).toEqual([
      ["billing/stripe", true, true],
      ["session/stop", false, true],
    ]);
  });

  it("retired, is retired on its runner, and until then its token may only save its work", async () => {
    const { id, held } = await running();
    const own = await rawToken("agent", "personal", "agent");
    const before = await grantTold();
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/retire",
      {},
    );
    expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    const by = { by: "mona", at: anyNumber };
    expect(await stands(held)).toBe(true);
    const verified = await verify(held);
    expect(verified.status).toBe(200);
    expect((await principalIn(text(verified.body, "seal"))).stopped).toEqual(
      by,
    );
    expect(await runnersToken(id)).toMatchObject({ token: anyString });
    // Any other token of its own is done.
    expect((await verify(own)).status).toBe(401);
    expect(await told("account/retired")).toMatchObject([{ accountId: AGENT }]);
    // Its home admits what the stop does, which an empty grant wouldn't.
    expect(await grantTold()).toMatchObject({
      grant: field(before, "grant") ?? null,
      stopped: by,
    });
    await runDurableObjectAlarm(stubOf("agent"));
    // A retire, which ends it as a stop does and then reclaims its folder there once its work is kept.
    expect(await jobs()).toContainEqual(retireJob(id, "mona"));
    expect(await jobs()).not.toContainEqual(stopJob(id, "mona"));
    // The stop is what keeps it to saving its work, so nobody lifts it.
    const lift = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/stop",
      null,
    );
    expect(lift).toMatchObject({ status: 422, body: { type: "revoked" } });
    // Nor does stopping it answer as if it cut off what it was left to finish. Revoking it does.
    const stop = async () =>
      await call(AGENT, await seal("person"), "PUT", "/stop", null);
    expect(await stop()).toMatchObject({
      status: 422,
      body: { type: "revoked" },
    });
    const after = await verify(held);
    expect((await principalIn(text(after.body, "seal"))).stopped).toEqual(by);
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await stands(held)).toBe(false);
    expect((await verify(held)).status).toBe(401);
    // Its work is saved: its home holds nothing for it any more.
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await grantTold()).toMatchObject({ grant: { repos: [] } });
    expect((await stop()).status).toBe(422);
    const revoked = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/revoke",
      {},
    );
    expect(revoked.status, JSON.stringify(revoked.body)).toBeLessThan(300);
    expect(await told("account/revoked")).toMatchObject([{ accountId: AGENT }]);
  });

  it("retired after its session ended, its runner is told to reclaim its folder, and again after a failure", async () => {
    const { id } = await running();
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    const before = (await jobs()).length;
    await nextEnqueue("down");
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/retire",
      {},
    );
    expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    await runDurableObjectAlarm(stubOf("agent"));
    // Its runner's queue was down: asked, and not taken.
    expect((await jobs()).slice(before)).toEqual([retireJob(id, "mona")]);
    // Tried again with backoff: brought forward, it reaches the runner.
    await inAccount(AGENT, (c) =>
      c.sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/retire' RETURNING messageId",
        )
        .toArray(),
    );
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(before)).toEqual([
      retireJob(id, "mona"),
      retireJob(id, "mona"),
    ]);
    // A revoke after it asks nothing more of the runner.
    expect(
      (await call(AGENT, await seal("person"), "POST", "/revoke", {})).status,
    ).toBeLessThan(300);
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(before)).toHaveLength(2);
  });

  it("retired, ends when its runner hasn't stopped it in an hour, and its home hears", async () => {
    const { id, held } = await running();
    let tries = 0;
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    await inAccount(AGENT, async (c) => {
      const since = SessionSql.select(c.sql, { accountId: AGENT, id })?.since;
      // Told, it looks again when the hour is up.
      expect(
        c.sql
          .exec("SELECT scheduled FROM actor_queue WHERE type = 'session/stop'")
          .toArray(),
      ).toEqual([{ scheduled: (since ?? 0) + Session.LAST_HOUR_MS }]);
      c.sql
        .exec(
          "UPDATE Session SET since = ? WHERE id = ? RETURNING id",
          Date.now() - Session.LAST_HOUR_MS,
          id,
        )
        .toArray();
      await SessionOps.tellStop(
        {
          ...c,
          env: {
            ...c.env,
            RunnerQueueDomain: answering(
              c.env.RunnerQueueDomain,
              503,
              "down",
              () => {
                tries++;
              },
            ),
          },
        },
        { session: id },
      );
    });
    // Its runner is told a last time, and reached or not, the session is over.
    expect(tries).toBe(1);
    expect(await newest()).toMatchObject({
      id,
      state: "ended",
      endedWhy: "stopped; its runner didn't finish stopping within the hour",
    });
    expect(await stands(held)).toBe(false);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await grantTold()).toMatchObject({ grant: { repos: [] } });
  });

  it("retired, ends at once when its runner has nothing to stop, and its home hears", async () => {
    const { id } = await running();
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await inAccount(AGENT, async (c) => {
      await SessionOps.tellStop(
        {
          ...c,
          env: {
            ...c.env,
            RunnerQueueDomain: answering(
              c.env.RunnerQueueDomain,
              409,
              "no-session",
            ),
          },
        },
        { session: id },
      );
    });
    expect(await newest()).toMatchObject({ id, state: "ended" });
    // The retire's own session/stop comes first, then the delivery.
    for (let i = 0; i < 2; i++) await runDurableObjectAlarm(stubOf("agent"));
    expect(await grantTold()).toMatchObject({ grant: { repos: [] } });
  });

  it("is stopped when the agent that made it is revoked, by a runner that answers late", async () => {
    const { id } = await running();
    await inAccount(AGENT, async (c) => {
      const queued = (): unknown[] =>
        c.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'session/stop' ORDER BY messageId",
          )
          .toArray()
          .map((r) => JSON.parse(r.payload) as unknown);
      c.storage.transactionSync(() => {
        expect(
          SessionOps.stopEnded(c, { id: 7, login: undefined }, Date.now()),
        ).toBe(true);
      });
      expect(queued()).toEqual([{ type: "session/stop", session: id }]);
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/stop' RETURNING messageId",
        )
        .toArray();
      await SessionOps.tellStop(
        {
          ...c,
          env: {
            ...c.env,
            RunnerQueueDomain: answering(c.env.RunnerQueueDomain, 503),
          },
        },
        { session: id, attempt: 2 },
      );
      expect(queued()).toEqual([
        { type: "session/stop", session: id, attempt: 3 },
      ]);
      // Once the session ended there's nothing left to tell.
      SessionSql.move(c.sql, { accountId: AGENT, id }, "ended", Date.now(), {
        why: "stopped",
      });
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/stop' RETURNING messageId",
        )
        .toArray();
      await SessionOps.tellStop(c, { session: id, attempt: 3 });
      expect(queued()).toEqual([]);
    });
  });
});

describe("when an agent's run ends", () => {
  it("says since when it's been revoked, stopped or spent, to its owner's runner only", async () => {
    await world();
    const ask = async (token: string) =>
      await call(AGENT, token, "GET", "/session/ends", null);
    const mine = await runnerSeal("r1", "person");
    expect((await ask(mine)).body).toEqual({
      revokedAt: null,
      retiredAt: null,
      stoppedAt: null,
      spentAt: null,
      remoteControl: false,
      remoteControlBy: null,
      // The person it answers to, whose Remote Control login it may use (cs-2).
      personId: ACCOUNTS.person,
    });
    // Whether it runs under Remote Control and who turned it on, as of now (the login store asks).
    await inAccount(AGENT, (c) => {
      SessionSql.setRemoteControl(c.sql, ACCOUNTS.agent, { by: 7, at: 1 });
    });
    expect((await ask(mine)).body).toMatchObject({
      remoteControl: true,
      remoteControlBy: 7,
    });
    // Turned on again by another person (the login re-seeded for someone else): it names them now.
    await inAccount(AGENT, (c) => {
      SessionSql.setRemoteControl(c.sql, ACCOUNTS.agent, { by: 9, at: 2 });
    });
    expect((await ask(mine)).body).toMatchObject({
      remoteControl: true,
      remoteControlBy: 9,
    });
    await inAccount(AGENT, (c) => {
      SessionSql.setRemoteControl(c.sql, ACCOUNTS.agent, undefined);
    });
    expect((await ask(mine)).body).toMatchObject({
      remoteControl: false,
      remoteControlBy: null,
    });
    await call(AGENT, await seal("person"), "PUT", "/stop", null);
    expect((await ask(mine)).body).toMatchObject({ stoppedAt: anyNumber });
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Account SET revokedAt = 7");
    });
    expect((await ask(mine)).body).toMatchObject({ revokedAt: 7 });
    expect((await ask(await seal("person"))).status).toBe(403);
    expect((await ask(await runnerSeal("r1", "org"))).status).toBe(404);
  });
});

describe("a renewal that fails while its agent is stopped or ended", () => {
  // One test per way: each builds its own world, and three in one ran past the timeout under load.
  it.each(["stopped", "revoked", "retired"] as const)(
    "has the session it was renewing stopped, not put back to work: %s",
    async (way) => {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await inAccount(AGENT, async (c) => {
        const by = { id: ACCOUNTS.person, login: "mona" };
        const now = Date.now();
        const meanwhile = (): void => {
          if (way === "revoked")
            AccountSql.update(c.sql, { accountId: AGENT, revokedAt: now });
          if (way === "retired")
            AccountSql.update(c.sql, { accountId: AGENT, retiredAt: now });
          SessionOps.stopEnded(c, by, now);
          if (way === "stopped")
            acted(c, () =>
              StopOps.putStop(c, { ...by, rank: "person" }, "", now),
            );
          if (way === "retired") StopOps.putRetired(c, by, now);
        };
        const access: Account.ContextAccess = {
          context: c,
          caller: { kind: "claims", opened: await open(await seal("person")) },
          rid: "test",
        };
        const renew = await SessionOps.startSession(
          access,
          startBody({ fresh: true }),
          now,
        );
        // Its job refused by its runner while the agent is stopped or ended meanwhile.
        const queue = c.env.RunnerQueueDomain;
        await SessionOps.tellPrepare(
          {
            ...c,
            env: {
              ...c.env,
              RunnerQueueDomain: answering(queue, 409, "busy", meanwhile),
            },
          },
          { session: renew.id },
        );
        // The session it renewed stays stopping, not put back to work. (The renew's own session,
        // whose job never reached its runner, is stopped with it.)
        expect(
          SessionSql.select(c.sql, { accountId: AGENT, id }),
          way,
        ).toMatchObject({ id, state: "stopping" });
        await SessionOps.tellStop(c, { session: id, by: "mona" });
      });
      // A retired agent's is a retire, which ends it as a stop does and then reclaims its folder.
      expect((await jobs()).at(-1), way).toMatchObject({
        spec: {
          kind: way === "retired" ? "retire" : "stop",
          session: id,
          by: "mona",
        },
      });
    },
  );
});

describe("a stopped agent", () => {
  /** The stop in the seal a token is exchanged for: undefined while it isn't stopped. */
  const sealedStop = async (token: string): Promise<unknown> => {
    const verified = await call(AGENT, token, "POST", "/verify", {
      aud: ["auth"],
      rid: "test",
      meter: null,
    });
    expect(verified.status).toBe(200);
    return (await principalIn(text(verified.body, "seal"))).stopped;
  };
  /** The stop its home was last told, with the grant. */
  const toldHome = async (): Promise<unknown> => {
    const told = (
      await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
    ).flatMap((s) => {
      const events = field(s.body, "events");
      const list: readonly unknown[] = Array.isArray(events) ? events : [];
      return list.filter((e) => field(e, "type") === "account/grant");
    });
    return field(told.at(-1), "stopped");
  };
  const as = async (
    who: FixtureAccount,
    method: string,
    path: string,
    body: unknown = null,
  ): Promise<{ status: number; body: unknown }> =>
    await call(AGENT, await seal(who), method, path, body);
  const stoppedIn = async (): Promise<unknown> =>
    field((await as("person", "GET", "/tree")).body, "stopped");

  it("records its suspension and the lift in its audit log, and copies both to its home", async () => {
    await world();
    expect((await as("person", "PUT", "/stop")).status).toBe(200);
    expect((await as("person", "DELETE", "/stop")).status).toBe(204);
    const id = await started();
    await move(moveOf(id, 1, "running"));
    // Who did it, by id, as what; never a login or the why. (Its making and grant come first.)
    const entries = await inAccount(AGENT, (c) =>
      AuditSql.selectAfter(c.sql, 0, 10)
        .map((r) => r.entry)
        .filter((e) => e.what === "stop"),
    );
    expect(
      entries.map((e) => [e.what, e.by?.id, e.on, e.before, e.after]),
    ).toEqual([
      [
        "stop",
        ACCOUNTS.person,
        { kind: "agent", id: AGENT },
        null,
        { at: anyNumber, by: ACCOUNTS.person, rank: "person" },
      ],
      [
        "stop",
        ACCOUNTS.person,
        { kind: "agent", id: AGENT },
        { at: anyNumber, by: ACCOUNTS.person, rank: "person" },
        null,
      ],
    ]);
    // Its copies go to its home, the person's Tenant, named a<id>, on its own queue.
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    );
    for (let i = 0; i < 5 && (await runDurableObjectAlarm(stub)); i++);
    const copies = (
      await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
    ).filter((s) => s.path === "/audit/copies");
    expect(copies.map((s) => field(s.body, "origin"))).toEqual([
      "a" + String(AGENT),
    ]);
    const sent = field(copies[0]?.body, "copies");
    // Its making and first grant, then the suspension and its lift.
    expect(Array.isArray(sent) ? sent.length : 0).toBe(4);
    expect(await inAccount(AGENT, (c) => AuditSql.drained(c.sql))).toBe(true);
  });

  it("is suspended for every token of its own, isn't started so, and works again with the same ones once lifted", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    expect(await sealedStop(own)).toBeUndefined();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const stop = await as("person", "PUT", "/stop");
    expect(stop.status).toBe(200);
    const by = { by: "mona", at: anyNumber };
    expect(stop.body).toEqual({
      stopped: { ...by, why: "" },
      session: { id, state: "stopping" },
    });
    expect(await sealedStop(own)).toEqual(by);
    // Its home is told why too, for its owner's listing.
    expect(await toldHome()).toEqual({ ...by, why: "" });
    expect(await stoppedIn()).toEqual({ reason: "stopped", ...by, why: "" });
    const held = text(
      (
        await call(
          AGENT,
          await runnerSeal("r1", "person"),
          "GET",
          "/session/token?session=" + id,
          null,
        )
      ).body,
      "token",
    );
    expect(await sealedStop(held)).toEqual(by);
    // Its session gone, it's still stopped.
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await sealedStop(own)).toEqual(by);
    // A start doesn't lift it: that's its own act, and says who suspended it.
    const refused = await start({ resume: true });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      type: "suspended",
      message: matching(/^Suspended by mona at .*: lift it first/),
    });
    expect((await as("person", "DELETE", "/stop")).status).toBe(204);
    const again = await started({ resume: true });
    expect(field((await jobs()).at(-1), "spec", "kind")).toBe("resume");
    expect(await sealedStop(own)).toBeUndefined();
    expect(await toldHome()).toBeNull();
    expect(await stoppedIn()).toBeNull();
    expect(await newest()).toMatchObject({ id: again, state: "starting" });
  });

  it("needs no session: one working outside githost is stopped, and let work again without starting one", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    expect((await as("person", "DELETE", "/session")).status).toBe(404);
    expect(await sealedStop(own)).toBeUndefined();
    const stop = await as("person", "PUT", "/stop");
    expect(stop.body).toMatchObject({ session: null });
    expect(await jobs()).toEqual([]);
    expect(await sealedStop(own)).toEqual({ by: "mona", at: anyNumber });
    expect((await as("person", "DELETE", "/stop")).status).toBe(204);
    expect(await sealedStop(own)).toBeUndefined();
    expect(await toldHome()).toBeNull();
    expect((await as("person", "DELETE", "/stop")).status).toBe(204);
  });

  it("stays suspended when a start is asked, and a lift sees another suspension that came meanwhile", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    await as("person", "PUT", "/stop");
    const first = await sealedStop(own);
    expect((await start()).status).toBe(409);
    expect(await jobs()).toEqual([]);
    expect(await sealedStop(own)).toEqual(first);
    await inAccount(AGENT, (c) => {
      const before = StopOps.markOf(c);
      const admin: Stop.Standing = {
        id: ACCOUNTS.admin,
        login: "hubot",
        rank: "owner",
      };
      acted(c, () => StopOps.putStop(c, admin, "", Date.now() + 1));
      expect(() => StopOps.requireSameStop(c, before)).toThrow(
        /hubot stopped it while it was starting/,
      );
    });
  });

  it("isn't stopped by a renewal, though its old session is stopping", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await started({ fresh: true });
    expect(await sealedStop(own)).toBeUndefined();
    expect(await stoppedIn()).toBeNull();
  });

  it("is started again only by whoever stopped it, or someone level with them or above", async () => {
    await world();
    await setChain("agent", ["stranger", "admin", "person"]);
    const agent = (id: number): Stop.Standing => ({
      id,
      login: "a" + String(id),
      rank: "agent",
    });
    const near = agent(ACCOUNTS.stranger);
    const far = agent(ACCOUNTS.admin);
    const gone = agent(7);
    const person: Stop.Standing = { id: 1, login: "mona", rank: "person" };
    const other: Stop.Standing = { id: 2, login: "ines", rank: "person" };
    const owner: Stop.Standing = { id: 3, login: "olga", rank: "owner" };
    // Who stopped it, and who may start it again.
    const rows: readonly [Stop.Standing, readonly Stop.Standing[]][] = [
      [gone, [near, far, person, other, owner]],
      [near, [near, far, person, other, owner]],
      [far, [far, person, other, owner]],
      [person, [person, other, owner]],
      [owner, [owner]],
    ];
    await inAccount(AGENT, (c) => {
      for (const [by, may] of rows)
        for (const who of [near, far, person, other, owner]) {
          const mark: Stop.Mark = { at: 1, by, why: "" };
          const lift = (): void => {
            StopOps.requireMayLift(c, who, mark);
          };
          const name = who.login + " after " + by.login;
          if (may.includes(who)) expect(lift, name).not.toThrow();
          else expect(lift, name).toThrow(/can start it again/);
        }
      // A stop by someone above takes over; one by anyone else leaves it as it was.
      expect(acted(c, () => StopOps.putStop(c, far, "", 1))).toBe(true);
      expect(acted(c, () => StopOps.putStop(c, near, "", 2))).toBe(false);
      expect(acted(c, () => StopOps.putStop(c, person, "", 3))).toBe(true);
      expect(acted(c, () => StopOps.putStop(c, other, "", 4))).toBe(false);
      expect(acted(c, () => StopOps.putStop(c, far, "", 5))).toBe(false);
      expect(acted(c, () => StopOps.putStop(c, owner, "", 6))).toBe(true);
      expect(StopOps.factOf(c)).toEqual({ at: 6, by: "olga" });
    });
  });

  it("of an organization: an owner's suspension waits for an owner, and a maker who left can neither suspend nor start it", async () => {
    await world();
    expect((await construct("stranger")).status).toBe(201);
    // Headed by someone other than the account that owns it, as an organization's is.
    await setChain("agent", ["stranger"]);
    await setMembers("person", ["admin"], ["admin", "stranger"]);
    expect((await as("admin", "PUT", "/stop")).status).toBe(200);
    // Its maker can't lift it, and a start is refused while it stands.
    const refused = await as("stranger", "DELETE", "/stop");
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      type: "stopped",
      message: matching(/an owner of its organization/),
    });
    expect((await as("stranger", "POST", "/session", startBody())).status).toBe(
      409,
    );
    expect((await as("admin", "DELETE", "/stop")).status).toBe(204);
    // An owner outside its chain reads its sessions, as it reads and funds its budget.
    expect((await as("admin", "GET", "/session/list")).status).toBe(200);
    expect((await as("admin", "GET", "/budget")).status).toBe(200);
    // And may choose what it runs on, as they may start it.
    expect(
      await as("admin", "PUT", "/session/model", { effort: "high" }),
    ).toMatchObject({ status: 200, body: { effort: "high" } });
    expect((await as("stranger", "PUT", "/stop")).status).toBe(200);
    expect((await as("stranger", "DELETE", "/stop")).status).toBe(204);

    await setMembers("person", ["admin"], ["admin"]);
    for (const [method, path, body] of [
      ["PUT", "/stop", null],
      ["DELETE", "/stop", null],
      ["DELETE", "/session", null],
      ["POST", "/session", startBody()],
      ["PUT", "/session/model", { effort: "low" }],
      ["GET", "/session/list", null],
    ] as const)
      expect((await as("stranger", method, path, body)).status, path).toBe(404);
  });

  it("can't start itself again, nor can a fine-grained token of its owner's", async () => {
    await world();
    await as("person", "PUT", "/stop");
    expect((await as("agent", "DELETE", "/stop")).status).not.toBe(204);
    const narrow = await principalSeal("person", "fine-grained");
    for (const method of ["PUT", "DELETE"])
      expect((await call(AGENT, narrow, method, "/stop", null)).status).toBe(
        403,
      );
    expect(await stoppedIn()).toMatchObject({ reason: "stopped" });
  });
});

describe("a stop that never finishes", () => {
  it("keeps the session's tokens an hour from when it began stopping; a stop past that ends it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const stop = async (): Promise<number> =>
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status;
    const token = async (): Promise<unknown> =>
      (
        await call(
          AGENT,
          await runnerSeal("r1", "person"),
          "GET",
          "/session/token?session=" + id,
          null,
        )
      ).body;
    expect(await stop()).toBe(204);
    expect(await newest()).toMatchObject({ state: "stopping" });
    expect(text(await token(), "token")).not.toBe("");
    // Within the hour, a repeat stop leaves it stopping.
    expect(await stop()).toBe(204);
    expect(await newest()).toMatchObject({ state: "stopping" });
    // Its runner never finishes: an hour after it began stopping, no token.
    await inAccount(AGENT, (c) =>
      c.sql
        .exec(
          "UPDATE Session SET since = ? WHERE id = ? RETURNING id",
          Date.now() - Session.LAST_HOUR_MS,
          id,
        )
        .toArray(),
    );
    expect(await token()).toEqual({ refused: "ended" });
    // The repeat stop ends it, and the owner hears it: listed none, not placed on r1.
    expect(await stop()).toBe(204);
    expect(await newest()).toMatchObject({
      state: "ended",
      endedWhy: "stopped; its runner didn't finish stopping within the hour",
    });
    await inAccount(AGENT, (c) => SessionOps.tellListed(c, 0));
    expect(
      await inAccount(
        ACCOUNTS.person,
        (c) =>
          RunnerSql.selectLoads(c.sql, ACCOUNTS.person).find(
            (l) => l.runner.id === "r1",
          )?.live,
      ),
    ).toBe(0);
    // Nothing live: a start goes.
    expect((await start()).status).toBe(202);
  });
});

describe("the repositories a start clones", () => {
  it("those named, once each; left out, the goal's", async () => {
    await world();
    const cloned = async (): Promise<unknown> =>
      field((await jobs()).at(-1), "spec", "repos");
    const first = await started({
      repos: ["mona/site", "mona/tools", "Mona/Tools"],
    });
    expect(await cloned()).toMatchObject([
      { url: matching(/\/mona\/site\.git$/) },
      { url: matching(/\/mona\/tools\.git$/) },
    ]);
    expect(await cloned()).toHaveLength(2);
    await move(moveOf(first, 1, "running"));
    await started({ fresh: true, goal: null });
    expect(await cloned()).toMatchObject([
      { url: matching(/\/mona\/site\.git$/) },
    ]);
  });

  it("a list the runner couldn't clone whole is refused, saying why", async () => {
    await world();
    for (const [repos, says] of [
      [["site"], /owner\/name/],
      [["mona/../x"], /owner\/name/],
      ["mona/site", /owner\/name/],
      [
        Array.from({ length: 11 }, (_, i) => `mona/r${String(i)}`),
        /at most 10/,
      ],
      [["mona/site", "hubot/Site"], /one folder/],
    ] as const) {
      const answer = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session",
        {
          ...startBody(),
          repos,
        },
      );
      expect(answer.status, JSON.stringify(repos)).toBe(422);
      expect(text(answer.body, "message")).toMatch(says);
    }
    expect(await jobs()).toEqual([]);
  });
});

describe("goal and role", () => {
  const role = (name: string): { role: string; program: string } => ({
    role: name,
    program: "mona/program",
  });
  const guideText = (): Promise<string | undefined> =>
    inAccount(
      AGENT,
      (c) => SessionSql.selectLive(c.sql, AGENT)?.guide?.text ?? undefined,
    );

  it("a role's guide is its program's text, read again by a renew and by the same role set anew", async () => {
    await world();
    const first = await started({ role: role("lead") });
    expect(await guideText()).toBe("Lead it.");
    // Read from the agent's queue for its starter by id: a person has no owner to send (an
    // agent starter's is where the Repo finds its grant, canStill).
    expect(
      await runInDurableObject(
        env.RepoDomain.getByName("r" + String(PROGRAM)),
        (_i, state) => state.storage.get("guideFor"),
      ),
    ).toEqual({ owner: null });
    await move(moveOf(first, 1, "running"));
    await program({ lead: "Lead it well." });
    const renewed = await start({ fresh: true, goal: null });
    expect(renewed.status).toBe(202);
    expect(await guideText()).toBe("Lead it well.");
    await program({ lead: "Lead it better." });
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/role",
      { role: role("lead") },
    );
    // Asked now, read from the agent's queue.
    expect(set.status).toBe(202);
    expect(set.body).toMatchObject({ pending: ["guide"] });
    expect(await guideText()).toBe("Lead it well.");
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await guideText()).toBe("Lead it better.");
  });

  it("a start keeps its last session's goal unless given one, resumed or afresh", async () => {
    await world();
    const stopped = async (): Promise<void> => {
      const live = await inAccount(
        AGENT,
        (c) => SessionSql.selectLive(c.sql, AGENT)?.id ?? "",
      );
      await move(moveOf(live, 1, "running"));
      await move(moveOf(live, 2, "ended", { why: "stopped" }));
    };
    const goalNow = async (): Promise<unknown> =>
      await inAccount(AGENT, (c) => SessionSql.selectLive(c.sql, AGENT)?.goal);
    await started({ goal: { repo: "mona/site", number: 7 } });
    await stopped();
    await started({ resume: true, goal: null });
    expect(await goalNow()).toEqual({ repo: "mona/site", number: 7 });
    await stopped();
    await started({ resume: true, goal: { repo: "mona/site", number: 9 } });
    expect(await goalNow()).toEqual({ repo: "mona/site", number: 9 });
    await stopped();
    // Started again afresh, as a failed start is restarted: the goal it had.
    await started({ goal: null });
    expect(await goalNow()).toEqual({ repo: "mona/site", number: 9 });
  });

  it("a resumed session keeps its role, read again; a start afresh has none", async () => {
    await world();
    const stopped = async (): Promise<void> => {
      const live = await inAccount(
        AGENT,
        (c) => SessionSql.selectLive(c.sql, AGENT)?.id ?? "",
      );
      await move(moveOf(live, 1, "running"));
      await move(moveOf(live, 2, "ended", { why: "stopped" }));
    };
    await started({ role: role("lead") });
    await stopped();
    await program({ lead: "Lead it on." });
    await started({ resume: true });
    expect(await guideText()).toBe("Lead it on.");
    await stopped();
    await started();
    expect(await guideText()).toBeUndefined();
  });

  it("a role's program kit rides its start's job, read again by a renew; none, and the job has none", async () => {
    await world();
    const kit = {
      settings: { env: { PROGRAM_BROWSER: "ws://127.0.0.1:7700/chromium" } },
      mcpServers: {
        "cloudflare-docs": {
          type: "http",
          url: "https://docs.mcp.cloudflare.com/mcp",
        },
      },
    };
    const kitOfJob = (job: unknown): unknown =>
      (job as { spec: { kit?: unknown } }).spec.kit;
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(PROGRAM)),
      async (_instance, state) => state.storage.put("kit", kit),
    );
    const first = await started({ role: role("lead") });
    expect(kitOfJob((await jobs()).at(-1))).toEqual(kit);
    await move(moveOf(first, 1, "running"));
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(PROGRAM)),
      async (_instance, state) => state.storage.delete("kit"),
    );
    expect((await start({ fresh: true, goal: null })).status).toBe(202);
    expect(kitOfJob((await jobs()).at(-1))).toBeUndefined();
  });

  describe("a model and an effort", () => {
    const ranOn = async (): Promise<unknown> => {
      const s = await newest();
      return {
        model: field(s, "model"),
        effort: field(s, "effort"),
        from: [field(s, "modelFrom"), field(s, "effortFrom")],
      };
    };
    const jobOn = async (): Promise<unknown[]> => {
      const agent = field((await jobs()).at(-1), "spec", "agent");
      return [field(agent, "model"), field(agent, "effort")];
    };
    const choose = async (body: object) =>
      await call(AGENT, await seal("person"), "PUT", "/session/model", body);
    const roleNames = async (runsOn: object): Promise<void> => {
      await runInDurableObject(
        env.RepoDomain.getByName("r" + String(PROGRAM)),
        async (_instance, state) => state.storage.put("runsOn", runsOn),
      );
    };
    /** An agent that made this one, running on `runs` (null: it never ran). */
    const MAKER = 2 ** 40 + 77;
    const madeBy = async (runs: object | null): Promise<void> => {
      await runInDurableObject(
        env.AccountDomain.getByName(Account.objectName({ accountId: MAKER })),
        async (instance, state) => {
          await state.storage.deleteAll();
          if (instance instanceof AccountDomain) {
            instance.context = undefined;
            instance.schema.forget();
          }
        },
      );
      const made = await call(
        MAKER,
        await serviceSeal("auth", "create", { for: MAKER }),
        "POST",
        "/",
        {
          accountId: MAKER,
          login: "mona/maker",
          type: "Bot",
          name: "maker",
          ownerId: ACCOUNTS.person,
          grant: {
            scopes: { contents: "read" },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            makesRepos: false,
          },
          creatorId: ACCOUNTS.person,
          chain: [ACCOUNTS.person],
        },
      );
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      if (runs !== null)
        await inAccount(MAKER, (c) => {
          const ref = { accountId: MAKER, id: "m".repeat(20) };
          SessionSql.insert(
            c.sql,
            {
              ...ref,
              runner: "r1",
              runnerOwnerId: ACCOUNTS.person,
              startedBy: ACCOUNTS.person,
              goal: null,
              message: null,
              renews: null,
              resumes: null,
              metered: false,
              chosen: runs as { model: string; effort: string },
            },
            1,
          );
        });
      await inAccount(AGENT, (c) => {
        c.sql.exec(
          "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?) " +
            "ON CONFLICT (accountId) DO UPDATE SET creatorId = excluded.creatorId, chain = excluded.chain",
          AGENT,
          MAKER,
          JSON.stringify([MAKER, ACCOUNTS.person]),
        );
      });
    };

    it("nobody chose: githost's default, recorded and named in the job", async () => {
      await world();
      await started();
      expect(await ranOn()).toEqual({
        model: "claude-opus-5-5",
        effort: "medium",
        from: ["default", "default"],
      });
      expect(await jobOn()).toEqual(["claude-opus-5-5", "medium"]);
    });

    it("chosen at a start, it's kept by a renew, and a wake's job names it", async () => {
      await world();
      const id = await started({ model: "claude-sonnet-5-5", effort: "high" });
      const on = {
        model: "claude-sonnet-5-5",
        effort: "high",
        from: ["chosen", "chosen"],
      };
      expect(await ranOn()).toEqual(on);
      await move(moveOf(id, 1, "asleep"));
      expect(await wakeCheck({})).toMatchObject({
        agent: { model: "claude-sonnet-5-5", effort: "high" },
      });
      expect((await start({ fresh: true, goal: null })).status).toBe(202);
      expect(await ranOn()).toEqual(on);
      expect(await jobOn()).toEqual(["claude-sonnet-5-5", "high"]);
    });

    it("a change starts nothing and holds from the next session; null chooses none again", async () => {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      const count = (await jobs()).length;
      expect(await choose({ effort: "high" })).toEqual({
        status: 200,
        body: { model: null, effort: "high" },
      });
      expect(await jobs()).toHaveLength(count);
      expect(await ranOn()).toMatchObject({ effort: "medium" });
      const list = await call(
        AGENT,
        await seal("person"),
        "GET",
        "/session/list",
        null,
      );
      expect(field(list.body, "chosen")).toEqual({
        model: null,
        effort: "high",
      });
      await start({ fresh: true, goal: null });
      expect(await ranOn()).toMatchObject({
        effort: "high",
        from: ["default", "chosen"],
      });
      await choose({ effort: null });
      await start({ fresh: true, goal: null, message: "again" });
      expect(await ranOn()).toMatchObject({ effort: "medium" });
      // A start says it too, in its own body.
      await start({ fresh: true, goal: null, message: "max", effort: "max" });
      expect(await ranOn()).toMatchObject({ effort: "max" });
      await start({ fresh: true, goal: null, message: "max", effort: null });
      expect(await ranOn()).toMatchObject({
        effort: "medium",
        from: ["default", "default"],
      });
    });

    it("tells its home each change of what's chosen, and again when its owner asks", async () => {
      await world();
      const told = async (): Promise<unknown[]> => {
        await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
        return (
          await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
        ).flatMap((s) => {
          const events = field(s.body, "events");
          const list: readonly unknown[] = Array.isArray(events) ? events : [];
          return list.filter((e) => field(e, "type") === "account/model");
        });
      };
      const said = {
        accountId: AGENT,
        model: null,
        effort: "high",
        modelsAllowed: null,
        effortMax: null,
      };
      await choose({ effort: "high" });
      await choose({ effort: "high" });
      expect(await told()).toMatchObject([said]);
      await started({ model: "claude-sonnet-5-5" });
      const both = { ...said, model: "claude-sonnet-5-5" };
      expect(await told()).toMatchObject([said, both]);
      const asked = await call(
        AGENT,
        await serviceSeal("auth", "retell", { for: ACCOUNTS.person }),
        "POST",
        "/session/retell",
        null,
      );
      expect(asked.status).toBe(204);
      expect(await told()).toMatchObject([said, both, both]);
    });

    it("keeps what it really ran on beside what was chosen, its last turn's included", async () => {
      await world();
      const id = await started({ effort: "hihg" });
      expect(await newest()).toMatchObject({ effort: "hihg", ran: null });
      const ran = { model: "claude-opus-5-5", effort: "medium" };
      await move(moveOf(id, 1, "running", { ran }));
      expect(await newest()).toMatchObject({ effort: "hihg", ran });
      // A move that doesn't say changes nothing.
      await move(moveOf(id, 2, "asleep"));
      expect(await newest()).toMatchObject({ ran });
      const last = { model: "claude-haiku-4-5", effort: null };
      await move(moveOf(id, 3, "ended", { ran: last }));
      expect(await newest()).toMatchObject({ state: "ended", ran: last });
    });

    it("a role's file decides what nobody chose, and an edit to it reaches the next start", async () => {
      await world();
      await roleNames({ model: null, effort: "high" });
      const id = await started({
        role: role("lead"),
        model: "claude-sonnet-5-5",
      });
      expect(await ranOn()).toEqual({
        model: "claude-sonnet-5-5",
        effort: "high",
        from: ["chosen", "role"],
      });
      expect(await jobOn()).toEqual(["claude-sonnet-5-5", "high"]);
      await move(moveOf(id, 1, "running"));
      await roleNames({ model: "claude-haiku-5-5", effort: "low" });
      await start({ fresh: true, goal: null });
      expect(await ranOn()).toEqual({
        model: "claude-sonnet-5-5",
        effort: "low",
        from: ["chosen", "role"],
      });
    });

    it("with neither, it's its maker's own, though a person starts it", async () => {
      await world();
      await madeBy({ model: "claude-fable-5-2", effort: "high" });
      await started();
      expect(await ranOn()).toEqual({
        model: "claude-fable-5-2",
        effort: "high",
        from: ["creator", "creator"],
      });
      expect(await jobOn()).toEqual(["claude-fable-5-2", "high"]);
    });

    it("a maker githost has seen run nothing isn't said to be where it came from", async () => {
      await world();
      await madeBy(null);
      await started();
      expect(await ranOn()).toEqual({
        model: "claude-opus-5-5",
        effort: "medium",
        from: ["default", "default"],
      });
    });

    it("filled in past what the agent that started it may give, it fails saying so, and queues nothing (#236)", async () => {
      await world();
      const asked = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session",
        startBody(),
      );
      expect(asked.status).toBe(202);
      // As if an agent capped to Sonnet 5.5 and high had started it: nothing chosen, so it's filled in.
      await inAccount(AGENT, (c) =>
        c.sql.exec(
          "UPDATE SessionPrepare SET limitModels = ?, limitEffort = ?",
          JSON.stringify(["claude-sonnet-5-5"]),
          "high",
        ),
      );
      await runDurableObjectAlarm(stubOf("agent"));
      expect(await newest()).toMatchObject({
        id: text(asked.body, "id"),
        state: "ended",
        endedWhy: matching(
          /^failed: .*model: claude-opus-5-5 \(yours: Sonnet 5\.5 \(claude-sonnet-5-5\)\)$/,
        ),
      });
      expect(await jobs()).toEqual([]);
      // Within it, the same start goes.
      await inAccount(AGENT, (c) => c.sql.exec("DELETE FROM SessionPrepare"));
      await roleNames({ model: "claude-sonnet-5-5", effort: "high" });
      const again = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session",
        startBody({ role: role("lead") }),
      );
      expect(again.status).toBe(202);
      await inAccount(AGENT, (c) =>
        c.sql.exec(
          "UPDATE SessionPrepare SET limitModels = ?, limitEffort = ?",
          JSON.stringify(["claude-sonnet-5-5"]),
          "high",
        ),
      );
      await runDurableObjectAlarm(stubOf("agent"));
      expect(await jobOn()).toEqual(["claude-sonnet-5-5", "high"]);
    });

    it("a recast before its start is prepared keeps the starter's limit for the new role's file (#236)", async () => {
      await world();
      await roleNames({ model: "claude-sonnet-5-5", effort: "high" });
      const asked = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session",
        startBody({ role: role("lead") }),
      );
      expect(asked.status).toBe(202);
      // As if an agent capped to Sonnet 5.5 had started it; its role's file says Sonnet, within it.
      await inAccount(AGENT, (c) =>
        c.sql.exec(
          "UPDATE SessionPrepare SET limitModels = ?",
          JSON.stringify(["claude-sonnet-5-5"]),
        ),
      );
      // Recast, before the prepare runs, to a role whose file says Fable.
      await roleNames({ model: "claude-fable-5-2", effort: "high" });
      const recast = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/role",
        { role: role("scout") },
      );
      expect(recast.status).toBe(202);
      await runDurableObjectAlarm(stubOf("agent"));
      expect(await newest()).toMatchObject({
        id: text(asked.body, "id"),
        state: "ended",
        endedWhy: matching(/model: claude-fable-5-2 \(yours: Sonnet 5\.5/),
      });
      expect(await jobs()).toEqual([]);
    });

    it("tells its home what its grant lets it start agents on, as the grant changes", async () => {
      await world();
      const told = async (): Promise<unknown[]> => {
        await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
        return (
          await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
        ).flatMap((s) => {
          const events = field(s.body, "events");
          const list: readonly unknown[] = Array.isArray(events) ? events : [];
          return list.filter((e) => field(e, "type") === "account/model");
        });
      };
      const grantNow = async () =>
        await call(AGENT, await seal("person"), "GET", "/grant", null);
      const put = async (grant: object) =>
        await call(AGENT, await seal("person"), "PUT", "/grant", {
          grant,
          version: field((await grantNow()).body, "version"),
        });
      const base = field((await grantNow()).body, "grant");
      const capped = {
        ...(base as object),
        models: ["claude-haiku-5-5"],
        effort: "low",
      };
      expect((await put(capped)).status).toBe(200);
      expect(await told()).toMatchObject([
        { modelsAllowed: ["claude-haiku-5-5"], effortMax: "low" },
      ]);
      // A change that leaves them as they are doesn't tell it again.
      expect((await put({ ...capped, refs: ["refs/heads/main"] })).status).toBe(
        200,
      );
      expect(await told()).toHaveLength(1);
    });

    it("what isn't a harness's word is refused in the answer, naming what is; a stranger chooses nothing", async () => {
      await world();
      for (const bad of [
        { model: "--dangerously-skip-permissions" },
        { model: "a b" },
        { effort: "-x" },
        { effort: 3 },
      ]) {
        const answer = await choose(bad);
        expect(answer.status, JSON.stringify(bad)).toBe(422);
        expect(text(answer.body, "message")).toMatch(/as its harness names it/);
        expect(
          (await start(bad as Partial<Session.StartBody>)).status,
          JSON.stringify(bad),
        ).toBe(422);
      }
      expect((await choose({})).status).toBe(422);
      const stranger = await call(
        AGENT,
        await seal("stranger"),
        "PUT",
        "/session/model",
        { effort: "max" },
      );
      expect(stranger.status).toBe(404);
      const read = async (who: "person" | "stranger") =>
        await call(AGENT, await seal(who), "GET", "/session/model", null);
      expect((await read("stranger")).status).toBe(404);
      await choose({ effort: "high" });
      expect(await read("person")).toEqual({
        status: 200,
        body: { model: null, effort: "high" },
      });
      // What an agent runs on is auth's own to ask.
      expect(
        (
          await call(
            AGENT,
            await seal("person"),
            "GET",
            "/session/runs-on",
            null,
          )
        ).status,
      ).toBeGreaterThanOrEqual(400);
    });
  });

  it("a role set while a renew reads the old one is the one it keeps", async () => {
    await world();
    const first = await started({ role: role("lead") });
    await move(moveOf(first, 1, "running"));
    const bearer = await seal("person");
    await inAccount(AGENT, async (context) => {
      const access = { context, caller: await callerOf(bearer), rid: "test" };
      // The renew reads the Repo first; the recast lands before its read comes back.
      let recast = false;
      const meanwhile = new Proxy(context.env.RepoDomain, {
        get(target, key) {
          if (key !== "getByName") return Reflect.get(target, key) as unknown;
          return (name: string) => {
            const stub = target.getByName(name);
            return {
              fetch: async (...args: Parameters<typeof stub.fetch>) => {
                const answer = await stub.fetch(...args);
                if (!recast) {
                  recast = true;
                  await SessionOps.setRole(
                    access,
                    { role: role("scout") },
                    Date.now(),
                  );
                }
                return answer;
              },
            };
          };
        },
      });
      await SessionOps.startSession(
        {
          ...access,
          context: {
            ...context,
            env: { ...context.env, RepoDomain: meanwhile },
          },
        },
        startBody({ fresh: true, goal: null }),
        Date.now(),
      );
    });
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await guideText()).toBe("Scout ahead.");
  });

  it("a role that can't be read refuses the start and the recast, saying why, and changes nothing", async () => {
    await world();
    // A program the starter can't read is refused in the request, saying why.
    const refusals: readonly [
      string,
      { role: string; program: string },
      Parameters<typeof program>[0],
      RegExp,
    ][] = [
      ["hidden", role("lead"), "hidden", /mona\/program you can read/],
      [
        "no such repository",
        { role: "lead", program: "mona/nowhere" },
        { lead: "x" },
        /mona\/nowhere you can read/,
      ],
    ];
    for (const [what, asked, how, message] of refusals) {
      await program(how);
      const answer = await start({ role: asked });
      expect(answer.status, what).toBe(422);
      expect(text(answer.body, "message"), what).toMatch(message);
    }
    expect(await jobs()).toEqual([]);
    // A role that isn't there is found by the read, from the queue: the start fails, saying why.
    await program({ lead: "x" });
    const ghost = await start({ role: role("ghost") });
    expect(ghost.status).toBe(202);
    expect(await newest()).toMatchObject({
      id: text(ghost.body, "id"),
      state: "ended",
      endedWhy: matching(/^failed: role: .*roles\/ghost\.md/),
    });
    expect(await jobs()).toEqual([]);
    await program({ lead: "Lead it." });
    await started({ role: role("lead") });
    for (const [what, asked, how] of refusals) {
      await program(how);
      const answer = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/role",
        { role: asked },
      );
      expect(answer.status, what).toBe(422);
    }
    // A recast to a role that isn't there is let go from the queue: the role stays as it was.
    await program({ lead: "Lead it." });
    const recast = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/role",
      { role: role("ghost") },
    );
    expect(recast.status).toBe(202);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await guideText()).toBe("Lead it.");
    expect(await newest()).toMatchObject({ state: "starting" });
    // Whoever made it hears: the 202 was long ago, and nobody else is looking.
    const heard = await makerHeard();
    expect(heard[0]).toMatch(/^mona\/scout couldn't read its role/);
    expect(heard.at(-1)).toMatch(
      /^mona\/scout keeps its role: ghost couldn't be read: /,
    );
  });

  it("a role set at the start is set at its startedAt; each recast is strictly later, even in the same ms", async () => {
    await world();
    const answer = await start({
      role: { role: "lead", program: "mona/program" },
    });
    expect(answer.status).toBe(202);
    const startedAt = num(answer.body, "startedAt");
    expect(num(await newest(), "guide", "setAt")).toBe(startedAt);
    const setAts: number[] = [];
    for (const role of ["scout", "scout", "lead"]) {
      await inAccount(AGENT, async (context) => {
        const access = {
          context,
          caller: await callerOf(await seal("person")),
          rid: "test",
        };
        await SessionOps.setRole(
          access,
          { role: { role, program: "mona/program" } },
          startedAt,
        );
        // Called here, not through the Domain's fetch, which arms the queue's alarm after a request.
        await QueueOps.scheduleNextAlarm(context, Date.now());
      });
      await runDurableObjectAlarm(stubOf("agent"));
      setAts.push(num(await newest(), "guide", "setAt"));
    }
    expect(setAts).toEqual([startedAt + 1, startedAt + 2, startedAt + 3]);
    // Cleared.
    const cleared = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/role",
      { role: null },
    );
    expect(cleared.status).toBe(200);
    expect(field(cleared.body, "guide")).toBeNull();
  });

  it("a goal set anew is recorded with who and when, and wakes an asleep session to hear it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      {
        goal: { repo: "mona/site", path: "issues/next.md" },
        message: "this next",
      },
    );
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({
      goal: { repo: "mona/site", path: "issues/next.md" },
      message: "this next",
      goalSetBy: ACCOUNTS.person,
      goalVersion: 1,
    });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "wake", session: id, by: "mona" },
    });
    expect(await newest()).toMatchObject({ wokenBy: ACCOUNTS.person });
    // Running: read at its next turn, no wake.
    await move(moveOf(id, 2, "running"));
    const count = (await jobs()).length;
    await call(AGENT, await seal("person"), "PUT", "/session/goal", {
      goal: null,
      message: null,
    });
    expect(await jobs()).toHaveLength(count);
  });

  it("a goal or role set by another is a line in the agent's Inbox, sent from its queue after the request", async () => {
    await world();
    const id = await started();
    const inbox = "i" + String(AGENT);
    const lines = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, inbox))
        .filter(
          (s) =>
            s.method === "POST" &&
            s.path === "/deliver" &&
            text(s.body, "event").includes(id),
        )
        .map((s) => s.body);
    const actor = { accountId: ACCOUNTS.person, kind: "User", ownerId: null };
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      { goal: { repo: "mona/site", path: "issues/next.md" }, message: null },
    );
    expect(set.status).toBe(200);
    // Not in the request: queued, and sent when the agent's queue runs.
    expect(await lines()).toEqual([]);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await lines()).toEqual([
      {
        event: "goal:" + id + ":1",
        repo: null,
        subject: {
          type: "Session",
          id,
          title: "Goal: mona/site:issues/next.md",
          url: "/agents/mona/scout",
        },
        reason: "goal",
        involved: null,
        actor,
        retiredMentionId: null,
        watch: null,
        state: {
          v: 1,
          now: { goal: "mona/site:issues/next.md" },
          was: { goal: "mona/site#7" },
        },
        look: false,
        admin: false,
        at: anyNumber,
      },
    ]);
    // A role set, then cleared: each a line, settled on `role`.
    for (const role of [{ role: "lead", program: "mona/program" }, null]) {
      const answer = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/role",
        { role },
      );
      // Set: its guide read from the queue, then its line. Cleared: done in the request.
      expect(answer.status).toBe(role === null ? 200 : 202);
      await runDurableObjectAlarm(stubOf("agent"));
      await runDurableObjectAlarm(stubOf("agent"));
    }
    const roles = (await lines()).slice(1);
    expect(roles).toMatchObject([
      {
        event: matching(new RegExp("^role:" + id + ":\\d+$")),
        subject: {
          type: "Session",
          title: "Role: lead",
          url: "/agents/mona/scout#role",
        },
        reason: "goal",
        actor,
        state: { now: { role: matching(/^lead@/) }, was: { role: "" } },
      },
      {
        subject: { title: "Role cleared", url: "/agents/mona/scout#role" },
        state: { now: { role: "" }, was: { role: "lead" } },
      },
    ]);
    expect(field(roles[0], "event")).not.toBe(field(roles[1], "event"));
  });

  it("a running session's goal set by another reaches its Inbox from the alarm alone, on a subject of its own session", async () => {
    await world();
    const inbox = "i" + String(AGENT);
    const goalLines = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, inbox))
        .filter(
          (s) =>
            s.method === "POST" &&
            s.path === "/deliver" &&
            text(s.body, "event").startsWith("goal:"),
        )
        .map((s) => s.body);
    const first = await started();
    await move(moveOf(first, 1, "running"));
    const clear = async (): Promise<void> => {
      const set = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/goal",
        { goal: null, message: "drop it, this instead" },
      );
      expect(set.status).toBe(200);
      // The request armed the alarm, and the alarm alone sends it.
      expect(await runDurableObjectAlarm(stubOf("agent"))).toBe(true);
    };
    await clear();
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    const second = await started();
    await move(moveOf(second, 1, "running"));
    await clear();
    // Each session counts its goal from 1: its own subject keeps the Inbox from taking the second
    // session's version 1 for the first's, heard already.
    expect(await goalLines()).toMatchObject([
      {
        event: "goal:" + first + ":1",
        subject: { type: "Session", id: first, title: "Goal cleared" },
        state: { v: 1, now: { goal: "" } },
      },
      {
        event: "goal:" + second + ":1",
        subject: { type: "Session", id: second, title: "Goal cleared" },
        state: { v: 1, now: { goal: "" } },
      },
    ]);
  });

  it("a line that fails is tried again with backoff, a throttle or a timeout too; one refused for good is let go", async () => {
    await world();
    const id = await started();
    const line: Session.Line = {
      kind: "goal",
      session: id,
      version: 1,
      now: "",
      was: "mona/site#7",
      by: ACCOUNTS.person,
      at: Date.now(),
    };
    const queuedLines = (context: Account.Context): unknown[] =>
      context.sql
        .exec<{ scheduled: number; payload: string }>(
          "SELECT scheduled, payload FROM actor_queue WHERE type = 'session/line' ORDER BY messageId",
        )
        .toArray()
        .map((r) => ({
          scheduled: r.scheduled,
          payload: JSON.parse(r.payload) as unknown,
        }));
    await inAccount(AGENT, async (c) => {
      for (const [status, retried] of [
        [503, true],
        [429, true],
        [408, true],
        [403, false],
        [404, false],
      ] as const) {
        c.sql
          .exec(
            "DELETE FROM actor_queue WHERE type = 'session/line' RETURNING messageId",
          )
          .toArray();
        const before = Date.now();
        await SessionOps.tellLine(
          {
            ...c,
            env: {
              ...c.env,
              InboxDomain: answering(c.env.InboxDomain, status),
            },
          },
          line,
          2,
        );
        const queued = queuedLines(c);
        if (!retried) {
          expect(queued, String(status)).toEqual([]);
          continue;
        }
        expect(queued, String(status)).toEqual([
          {
            scheduled: anyNumber,
            payload: { type: "session/line", line, attempt: 3 },
          },
        ]);
        expect(field(queued[0], "scheduled")).toBeGreaterThanOrEqual(
          before + Session.listedRetryMs(2),
        );
      }
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/line' RETURNING messageId",
        )
        .toArray();
    });
  });
});

/** A namespace whose objects answer every fetch with `status`. */
function answering(
  namespace: DurableObjectNamespace,
  status: number,
  type = "status-" + String(status),
  meanwhile: () => void = () => {},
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
            return () => {
              meanwhile();
              return Promise.resolve(
                Response.json({ type, message: "No" }, { status }),
              );
            };
          },
        });
    },
  });
}

describe("moves", () => {
  it("apply in seq order, from the session's runner only; asleep tells the agent's Inbox", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 2, "running"));
    await move(moveOf(id, 1, "asleep"));
    expect(await newest()).toMatchObject({ state: "running" });
    await move(moveOf(id, 3, "asleep", { runner: "r2" }));
    expect(await newest()).toMatchObject({ state: "running" });
    await move(moveOf(id, 3, "asleep"));
    expect(await newest()).toMatchObject({
      state: "asleep",
      nativeId: "n-" + id,
      workdir: "/work/scout",
    });
    const asleep = (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
      (s) => s.path === "/asleep",
    );
    expect(asleep).toHaveLength(1);
    expect(asleep[0]?.body).toMatchObject({ sessionId: id });
    await move(
      moveOf(id, 4, "ended", {
        why: "stopped",
        kept: [
          {
            repo: ".",
            repository: "mona/site",
            ref: "scout/wip",
            sha: "abc",
            result: null,
            notes: [],
          },
          // From a RunnerQueue before the repository was carried.
          { repo: "docs", ref: null, sha: null, result: "nothing", notes: [] },
        ],
      }),
    );
    expect(await newest()).toMatchObject({
      state: "ended",
      endedWhy: "stopped",
      kept: [
        {
          repo: ".",
          repository: "mona/site",
          ref: "scout/wip",
          sha: "abc",
          result: null,
          notes: [],
        },
        {
          repo: "docs",
          repository: null,
          ref: null,
          sha: null,
          result: "nothing",
          notes: [],
        },
      ],
    });
  });
});

describe("a turn the model proxy refused for a spent budget (githost#126)", () => {
  const refusedWhy =
    "failed: its last turn failed: API Error: 400 This agent's budget is spent, so the call wasn't made: whoever is above it can raise it";

  it("reads as waiting on funds, and funding it resumes it where it stopped", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    // The proxy refused with a little headroom left, so the budget never read as spent.
    await move(moveOf(id, 2, "asleep", { why: refusedWhy }));
    expect(await newest()).toMatchObject({
      state: "asleep",
      wakeRefused:
        "failed: its last turn failed: this agent's budget is spent, so the call wasn't made: whoever is above it can raise it",
    });
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter((s) =>
        JSON.stringify(s.body).includes("Budget: funded"),
      );
    const before = (await told()).length;
    const funded = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/budget/fund",
      { amount: 1_000_000 },
    );
    expect(funded.body).toMatchObject({ resumed: true });
    // Its tell is what wakes it, from the agent's queue.
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await told()).length).toBeGreaterThan(before);
  });

  it("started again once funded, wakes the same session rather than answering busy", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep", { why: refusedWhy }));
    const queued = (await jobs()).length;
    const again = await start({ message: "Carry on." });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, again: false, wokenBy: 101 });
    const woken = (await jobs()).slice(queued);
    expect(woken).toMatchObject([{ spec: { kind: "wake", session: id } }]);
  });
});

describe("a wake its runner refused", () => {
  it("isn't the session going to sleep: the Inbox isn't told, so its wakes keep their backoff", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    await move(moveOf(id, 2, "running"));
    await move(
      moveOf(id, 3, "asleep", { why: "failed: the disk is nearly full" }),
    );
    expect(await newest()).toMatchObject({
      state: "asleep",
      wakeRefused: "failed: the disk is nearly full",
    });
    const told = (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
      (s) => s.path === "/asleep",
    );
    expect(told).toHaveLength(1);

    // Whoever made it hears, once for as long as it's refused, and again only after it has run.
    const heard = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => JSON.stringify(s.body).includes("ran out of disk space"),
      );
    expect(await heard()).toMatchObject([
      {
        path: "/deliver",
        body: {
          reason: "account",
          subject: {
            title: "mona/scout ran out of disk space",
          },
        },
      },
    ]);
    const refused = { why: "failed: the disk is nearly full, still" };
    await move(moveOf(id, 4, "running"));
    await move(moveOf(id, 5, "asleep", refused));
    expect(await heard()).toHaveLength(1);
    expect(await newest()).toMatchObject({ wakeRefused: refused.why });
    await move(moveOf(id, 6, "running"));
    await move(moveOf(id, 7, "asleep"));
    expect(await newest()).toMatchObject({ wakeRefused: null });
    await move(moveOf(id, 8, "running"));
    await move(moveOf(id, 9, "asleep", refused));
    expect(await heard()).toHaveLength(2);
  });
});

describe("removing a folder from an agent's home", () => {
  it("is a job on its runner for whoever may stop it, never the agent, and its answer is told", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    // The agent itself may not: its permissions are someone's decision.
    const own = await call(AGENT, await seal("agent"), "POST", "/remove", {
      path: "program/.git",
    });
    expect(own.status).toBe(404);
    const asked = await call(AGENT, await seal("person"), "POST", "/remove", {
      path: "program/.git",
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: {
        kind: "remove",
        session: id,
        path: "program/.git",
        by_id: ACCOUNTS.person,
      },
    });
    // Its answer, from the runner's queue: whoever asked hears it, and the agent.
    const answer = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/removed",
      {
        kind: "runner/removed",
        agentId: AGENT,
        runner: "r1",
        job: "j1",
        by: ACCOUNTS.person,
        path: "program/.git",
        ok: true,
        bytes: 5_000_000_000,
        saved: false,
        why: "disk full",
        at: Date.now(),
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
    const words =
      "Removed program/.git from mona/scout's folder, freeing 5.0 GB, but it's not yet out of its saved home (disk full): the next save drops it";
    for (const to of [ACCOUNTS.person, AGENT])
      expect(
        (await sentTo(env.InboxDomain, "i" + String(to)))
          .filter((m) => m.path === "/deliver")
          .map((m) => JSON.stringify(m.body))
          .filter((b) => b.includes("Removed program/.git")),
      ).toEqual([expect.stringContaining(words)]);
  });
});

describe("a container's disk filling", () => {
  it("is told to the agent, so it can free space, and to whoever made it", async () => {
    await world();
    const answer = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/disk",
      {
        kind: "runner/disk",
        agentId: AGENT,
        runner: "r1",
        free: 300_000_000,
        total: 8_000_000_000,
        at: Date.now(),
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
    const told = async (to: number): Promise<string[]> =>
      (await sentTo(env.InboxDomain, "i" + String(to)))
        .filter((s) => s.path === "/deliver")
        .map((s) => JSON.stringify(s.body));
    expect(await told(AGENT)).toEqual([
      expect.stringContaining(
        "Your disk is nearly full: 0.3 GB free of 8.0 GB (3%). Free space now",
      ),
    ]);
    expect(await told(ACCOUNTS.person)).toEqual([
      expect.stringContaining(
        "mona/scout's disk is nearly full: 0.3 GB free of 8.0 GB (3%). It has been told to free space.",
      ),
    ]);
  });
});

describe("a session asleep on its owner's Claude limit", () => {
  it("isn't woken before the limit resets, is woken by githost then, and its maker hears each wait", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const until = Date.now() + 1_000;
    await move(moveOf(id, 2, "asleep", { until }));
    expect(await newest()).toMatchObject({
      state: "asleep",
      waitsUntil: until,
      wakeRefused: null,
    });
    // Asleep as any other: its Inbox is told. But nothing it's sent wakes it before then.
    const told = (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
      (s) => s.path === "/asleep",
    );
    expect(told).toHaveLength(1);
    expect(await wakeCheck({})).toEqual({ wake: false, why: "waiting" });
    const heard = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => JSON.stringify(s.body).includes("usage limit"),
      );
    const notices = await heard();
    expect(notices).toMatchObject([{ path: "/deliver" }]);
    expect(JSON.stringify(notices[0])).toMatch(
      /"title":"mona\/scout is waiting for its owner's Claude usage limit to reset, and carries on by itself then"/,
    );
    const before = (await jobs()).length;
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(before)).toMatchObject([
      { spec: { kind: "wake", session: id, by: "mona/scout" } },
    ]);
    // The wait stays until it runs, which is it back at work.
    expect(await newest()).toMatchObject({
      state: "asleep",
      waitsUntil: until,
      wokenBy: AGENT,
    });
    expect(await wakeCheck({})).toMatchObject({ wake: true });
    // The limit holds still: it sleeps on it again, and its maker hears the new time.
    await move(moveOf(id, 3, "running"));
    expect(await newest()).toMatchObject({ waitsUntil: null });
    await move(moveOf(id, 4, "asleep", { until: Date.now() + 60_000 }));
    expect(await heard()).toHaveLength(2);
    // Said again while it waits (a report repeated), it's no new wait.
    await move(moveOf(id, 5, "asleep", { until: Date.now() + 60_000 }));
    expect(await heard()).toHaveLength(2);
    // Heard of only once the limit had reset: it's woken in a minute, however often that's said.
    await move(moveOf(id, 6, "running"));
    // One wake is queued, whatever the waits: when it last comes, a later wait joining an earlier one's.
    const wakesAt = async (): Promise<unknown[]> =>
      await runInDurableObject(stubOf("agent"), (_i, state) =>
        state.storage.sql
          .exec<{ at: number }>(
            "SELECT COALESCE(latest, scheduled) AS at FROM actor_queue WHERE type = 'session/waited'",
          )
          .toArray()
          .map((r) => r.at),
      );
    const late = Date.now();
    await move(moveOf(id, 7, "asleep", { until: late - 5_000 }));
    const wait = await runInDurableObject(
      stubOf("agent"),
      (_i, state) =>
        state.storage.sql
          .exec<{ waitsUntil: number }>(
            "SELECT waitsUntil FROM Session WHERE id = ?",
            id,
          )
          .one().waitsUntil,
    );
    expect(wait - late).toBeGreaterThanOrEqual(60_000);
    expect(wait - late).toBeLessThan(90_000);
    await move(moveOf(id, 7, "asleep", { until: late - 5_000 }));
    await move(moveOf(id, 8, "asleep", { until: late - 5_000 }));
    expect(await newest()).toMatchObject({ waitsUntil: wait });
    expect(await wakesAt()).toEqual([wait]);
    // A why is no wait.
    await move(moveOf(id, 9, "running"));
    await move(
      moveOf(id, 10, "asleep", {
        why: "failed: x",
        until: Date.now() + 60_000,
      }),
    );
    expect(await newest()).toMatchObject({
      waitsUntil: null,
      wakeRefused: "failed: x",
    });
  });
});

describe("a session's Remote Control link", () => {
  it("is kept as its runner says it, a moment each time it's new, and shown only to the login's person", async () => {
    await world();
    const id = await started();
    // Read by the agent itself, which may read its own sessions but isn't the login's person.
    const read = async (): Promise<unknown> =>
      (await call(AGENT, await seal("agent"), "GET", "/session", null)).body;
    await move(moveOf(id, 1, "running"));
    expect(await read()).toMatchObject({
      remoteControl: false,
      remoteControlUrl: null,
    });
    const first = "https://claude.ai/code/session_01AbC";
    await move(moveOf(id, 2, "running", { remoteControlUrl: first }));
    // Said again (a respawn keeps it): no second moment.
    await move(moveOf(id, 3, "running", { remoteControlUrl: first }));
    // The agent sees that it's on, never the link: it opens only for the login's person (its owner here).
    expect(await read()).toMatchObject({
      remoteControl: true,
      remoteControlUrl: null,
    });
    const listed = await call(
      AGENT,
      await seal("agent"),
      "GET",
      "/session/list",
      null,
    );
    expect(listed.body).toMatchObject({
      sessions: [{ remoteControl: true, remoteControlUrl: null }],
    });
    const byId = await call(
      AGENT,
      await seal("agent"),
      "GET",
      "/session/" + id,
      null,
    );
    expect(byId.body).toMatchObject({ remoteControlUrl: null });
    // The login's person reads the link itself.
    expect(await newest()).toMatchObject({
      remoteControl: true,
      remoteControlUrl: first,
    });
    // A resume that couldn't reattach: a new link, a new moment.
    await move(
      moveOf(id, 4, "running", {
        remoteControlUrl: "https://claude.ai/code/session_02XyZ",
      }),
    );
    const moments = (await startMoments()).filter(
      (m) => Reflect.get(Object(m), "moment") === "remote-control",
    );
    expect(moments).toEqual([
      { moment: "remote-control", why: null, detail: null },
      { moment: "remote-control", why: null, detail: null },
    ]);
    // Nothing in the stream names the link.
    const stream = await inAccount(AGENT, (context) =>
      context.sql
        .exec<{ event: string }>("SELECT event FROM StreamEvent")
        .toArray()
        .map((r) => r.event)
        .join("\n"),
    );
    expect(stream).not.toContain("claude.ai/code");
    // Working for someone else, it answers to them: the link is theirs, and no longer its owner's.
    await setChain("agent", ["stranger"]);
    await setMembers("person", [], ["stranger"]);
    expect(await newest()).toMatchObject({ remoteControlUrl: null });
    expect(
      (await call(AGENT, await seal("stranger"), "GET", "/session", null)).body,
    ).toMatchObject({
      remoteControlUrl: "https://claude.ai/code/session_02XyZ",
    });
  });
});

describe("a session's moments, for its supervisors", () => {
  /**
   * The moments the agent's stream holds for its home, oldest first: those after `after` (a mark), as
   * ones already delivered may have gone.
   */
  const moments = async (after = 0): Promise<unknown[]> =>
    await inAccount(AGENT, (context) =>
      context.sql
        .exec<{
          event: string;
        }>("SELECT event FROM StreamEvent WHERE seq > ? ORDER BY seq", after)
        .toArray()
        .map((r): unknown => JSON.parse(r.event))
        .filter((e) => Reflect.get(Object(e), "type") === "account/session")
        .map((e) => {
          const read = (name: string): unknown => Reflect.get(Object(e), name);
          return {
            moment: read("moment"),
            why: read("why"),
            until: read("until"),
            detail: read("detail"),
          };
        }),
    );
  /** The stream's newest seq, to read the moments after it. */
  const mark = async (): Promise<number> =>
    await inAccount(
      AGENT,
      (context) =>
        context.sql
          .exec<{
            seq: number | null;
          }>("SELECT MAX(seq) AS seq FROM StreamEvent")
          .one().seq ?? 0,
    );
  const toMaker = async (): Promise<string[]> =>
    (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .filter((s) => s.path === "/deliver")
      .map((s) =>
        String(
          Reflect.get(Object(Reflect.get(Object(s.body), "subject")), "title"),
        ),
      );

  it("are its start, a wait, being back at work, a failure said once while it lasts, and its end", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    await move(moveOf(id, 3, "running"));
    const until = Date.now() + 60_000;
    await move(moveOf(id, 4, "asleep", { until }));
    await move(moveOf(id, 5, "running"));
    const failed = { why: "failed: its last turn failed: API Error: 400 away" };
    await move(moveOf(id, 6, "asleep", failed));
    // While it lasts, its session says so: the cause, never the turn's own text.
    expect(await newest()).toMatchObject({
      failed: { why: "turn", detail: "Claude's API refused the turn (400)" },
    });
    await move(moveOf(id, 7, "running"));
    // Woken, it's refused: running, then asleep with why. While it's refused, nothing more is said.
    await move(
      moveOf(id, 8, "asleep", { why: "failed: githost couldn't run it" }),
    );
    await move(moveOf(id, 9, "running"));
    await move(
      moveOf(id, 10, "asleep", { why: "failed: githost couldn't run it" }),
    );
    // Woken, a turn goes through and it sleeps plainly: back at work.
    await move(moveOf(id, 11, "running"));
    await move(moveOf(id, 12, "asleep"));
    expect(await newest()).toMatchObject({ failed: null });
    await move(moveOf(id, 13, "ended", { why: "stopped" }));
    const plain = { why: null, until: null, detail: null };
    expect(await moments()).toEqual([
      { moment: "started", ...plain },
      { moment: "waiting", why: "limit", until, detail: null },
      { moment: "resumed", ...plain },
      {
        moment: "failed",
        why: "turn",
        until: null,
        detail: "Claude's API refused the turn (400)",
      },
      { moment: "resumed", ...plain },
      { moment: "ended", why: "stopped", until: null, detail: null },
    ]);
    expect(await toMaker()).toEqual([
      "mona/scout is waiting for its owner's Claude usage limit to reset, and carries on by itself then",
      "mona/scout is back at work",
      "mona/scout had its last turn refused by Claude",
      "mona/scout is back at work",
    ]);
  });

  it("say a session the home was never told of is at work, once, at its next move", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    // As a session begun before githost kept moments: its home was never told.
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET momentToldAt = NULL WHERE id = ?", id);
      c.sql.exec("DELETE FROM StreamEvent");
    });
    await move(moveOf(id, 2, "asleep"));
    await move(moveOf(id, 3, "running"));
    await move(moveOf(id, 4, "asleep"));
    const plain = { why: null, until: null, detail: null };
    expect(await moments()).toEqual([{ moment: "resumed", ...plain }]);
  });

  /** A turn of `id`'s that Claude answered, reported by the agent's plugin at `at`. */
  const turnAt = (id: string, turn: string, at: number): Promise<number> =>
    seal("agent").then(
      async (s) =>
        (
          await call(AGENT, s, "POST", "/session/usage", {
            session: id,
            turns: [
              {
                turn,
                state: "idle",
                at,
                usage: [
                  {
                    model: "claude-opus-5-5",
                    input: 0,
                    output: 10,
                    cacheCreation: 0,
                    cacheRead: 0,
                  },
                ],
              },
            ],
          })
        ).status,
    );

  it("say a failed session is back at work at its first turn Claude answers, once, without waiting for it to sleep", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "failed: its last turn failed: You've hit your weekly limit",
      }),
    );
    // The failed turn's own report, come late: it ran before the failure, so it says nothing.
    expect(await turnAt(id, "t1", 1)).toBe(200);
    await move(moveOf(id, 3, "running"));
    expect(await turnAt(id, "t1b", 2)).toBe(200);
    // A turn since it woke, answered: back at work, while it's still running.
    expect(await turnAt(id, "t2", Date.now() + 1_000)).toBe(200);
    expect(await newest()).toMatchObject({ failed: null });
    // Said once: the next turn, and the plain sleep after it, say nothing more.
    expect(await turnAt(id, "t3", Date.now() + 2_000)).toBe(200);
    await move(moveOf(id, 4, "asleep"));
    const plain = { why: null, until: null, detail: null };
    expect(await moments()).toEqual([
      { moment: "started", ...plain },
      {
        moment: "failed",
        why: "turn",
        until: null,
        detail: "Claude's usage limit was reached",
      },
      { moment: "resumed", ...plain },
    ]);
    // Its maker heard the failure; being back is in the home's timeline, at no call.
    expect(await toMaker()).toEqual(["mona/scout is out of Claude usage"]);
  });

  it("say nothing at a turn while the newest moment is already started or resumed", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    expect(await turnAt(id, "t1", Date.now() + 1_000)).toBe(200);
    const until = Date.now() + 60_000;
    await move(moveOf(id, 2, "asleep", { until }));
    await move(moveOf(id, 3, "running"));
    expect(await turnAt(id, "t2", Date.now() + 2_000)).toBe(200);
    await move(moveOf(id, 4, "asleep"));
    const plain = { why: null, until: null, detail: null };
    expect(await moments()).toEqual([
      { moment: "started", ...plain },
      { moment: "waiting", why: "limit", until, detail: null },
      { moment: "resumed", ...plain },
    ]);
  });

  it("are each queued for delivery to the home as they're kept, not left for the next thing", async () => {
    await world();
    const id = await started();
    const queued = (): Promise<number> =>
      inAccount(AGENT, (c) => {
        const n = c.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'stream/deliver'",
          )
          .one().n;
        // Delivered, as the queue would: the mark cleared, nothing left queued.
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'stream/deliver'");
        c.sql.exec("UPDATE StreamCursor SET dueAt = NULL, acked = lastSeq");
        return n;
      });
    await queued();
    await move(moveOf(id, 1, "running"));
    expect(await queued()).toBe(1);
    // A plain sleep is no moment, and its run changed: the owner's listing hears.
    await move(moveOf(id, 2, "asleep"));
    expect(await queued()).toBe(1);
    // The same state again is nothing to deliver.
    await move(moveOf(id, 2, "asleep"));
    expect(await queued()).toBe(0);
    // But one kept and never delivered (as before deliveries were queued) goes at the next move.
    await inAccount(AGENT, (c) =>
      c.sql.exec("UPDATE StreamCursor SET acked = lastSeq - 1"),
    );
    await move(moveOf(id, 3, "running"));
    expect(await queued()).toBe(1);
    await move(moveOf(id, 4, "ended", { why: "stopped" }));
    expect(await queued()).toBe(1);
  });

  it("say who stopped it, at the end the stop asked for, and nobody at any other", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await inAccount(AGENT, (c) =>
      StopSql.putMark(c.sql, AGENT, {
        at: Date.now(),
        by: { id: ACCOUNTS.person, login: "mona", rank: "person" },
        why: "",
      }),
    );
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    const by = await inAccount(AGENT, (context) =>
      context.sql
        .exec<{ event: string }>("SELECT event FROM StreamEvent ORDER BY seq")
        .toArray()
        .map((r): unknown => JSON.parse(r.event))
        .filter((e) => Reflect.get(Object(e), "type") === "account/session")
        .map((e): unknown[] => [
          Reflect.get(Object(e), "moment"),
          Reflect.get(Object(e), "by"),
        ]),
    );
    expect(by).toEqual([
      ["started", null],
      ["ended", ACCOUNTS.person],
    ]);
  });

  it("are a start that failed, or an end nobody asked for, and its maker hears", async () => {
    await world();
    const id = await started();
    await move(
      moveOf(id, 1, "ended", { why: "failed: every container is in use" }),
    );
    expect(await moments()).toEqual([
      {
        moment: "failed",
        why: "start",
        until: null,
        detail: "every container is in use",
      },
    ]);
    expect(await toMaker()).toEqual([
      "mona/scout didn't start: githost couldn't run it just now",
    ]);
    // Starting one runs the agent's queue, which may deliver (and so drop) what came before.
    const second = await started();
    const before = await mark();
    await move(moveOf(second, 1, "running"));
    await move(moveOf(second, 2, "ended", { why: "ended on the runner" }));
    expect(await moments(before)).toEqual([
      { moment: "started", why: null, until: null, detail: null },
      {
        moment: "ended",
        why: "runner-lost",
        until: null,
        detail: "ended on the runner",
      },
    ]);
    expect((await toMaker()).slice(1)).toEqual([
      "mona/scout stopped without being asked",
    ]);
    // Its runner refuses a wake: failed, said once.
    const third = await started();
    const since = await mark();
    await move(moveOf(third, 1, "running"));
    await move(moveOf(third, 2, "asleep"));
    await move(moveOf(third, 3, "running"));
    await move(
      moveOf(third, 4, "asleep", { why: "failed: the disk is nearly full" }),
    );
    expect(await moments(since)).toEqual([
      { moment: "started", why: null, until: null, detail: null },
      {
        moment: "failed",
        why: "wake-refused",
        until: null,
        detail: "the disk is nearly full",
      },
    ]);
  });
});

describe("the wake check", () => {
  it("wakes an asleep session whoever caused what waits, and says who", async () => {
    await world();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "no-session" });
    const id = await started();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "no-session" });
    await move(moveOf(id, 1, "asleep"));
    expect(await wakeCheck({})).toEqual({
      wake: true,
      runner: "r1",
      session: id,
      ownerId: ACCOUNTS.person,
      agent: expect.objectContaining({ login: "mona/scout" }) as unknown,
    });
    // The session says who woke it ("Woken by …"): the first who caused it, the agent itself only
    // when no one else did, and no one when no one did.
    const { stranger, person } = ACCOUNTS;
    for (const [authors, wokenBy] of [
      [[person], person],
      [[stranger], stranger],
      [[AGENT, stranger, person], stranger],
      [[AGENT], AGENT],
      [[], null],
      // A workflow job's comment: its bot's id is no account's.
      [[-1], -1],
    ] as const) {
      expect(await wakeCheck({ authors }), String(authors)).toMatchObject({
        wake: true,
        session: id,
      });
      expect(await newest(), String(authors)).toMatchObject({
        wokenBy,
        wokenAt: expect.any(Number) as unknown,
      });
    }
    // What they wrote that did it goes with them, and the next wake replaces both: one that came from
    // no comment, or a wake by hand, names none, never the last one's.
    const from = {
      by: person,
      repoId: 7,
      number: 12,
      what: "review",
      id: 34,
    } as const;
    const woken = async (body: Partial<Session.WakeCheckBody>) => {
      await wakeCheck(body);
      return newest();
    };
    expect(await woken({ authors: [person], from })).toMatchObject({
      wokenBy: person,
      wokenFrom: from,
    });
    expect(await woken({ authors: [stranger], from })).toMatchObject({
      wokenBy: stranger,
      wokenFrom: null,
    });
    await wakeCheck({ authors: [person], from });
    expect(await woken({ authors: [person] })).toMatchObject({
      wokenFrom: null,
    });
  });

  it("is covered by a budget with something left, its own, never by none or a spent one", async () => {
    await world();
    const covered = async (): Promise<unknown> =>
      (
        await call(
          AGENT,
          await serviceSeal("auth", "inbox/wake", { for: AGENT }),
          "POST",
          "/session/covered",
          {},
        )
      ).body;
    expect(await covered()).toEqual({ covered: false });
    await inAccount(AGENT, (c) => {
      Money.given(c, 1);
    });
    expect(await covered()).toEqual({ covered: true });
    await inAccount(AGENT, (c) => {
      Money.spent(c, 1);
    });
    expect(await covered()).toEqual({ covered: false });
  });

  it("marks a running session unheard, unless a take came since; out of budget wakes nothing", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const compact = (): Promise<Session.Compact> =>
      inAccount(AGENT, (c) => SessionOps.compactOf(c));
    const heard = await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at: 1000 },
    );
    expect(heard.status).toBe(204);
    expect(await wakeCheck({ at: 999 })).toEqual({
      wake: false,
      why: "running",
    });
    expect(await compact()).toMatchObject({ state: "running", session: id });
    expect(await wakeCheck({ at: 1001 })).toEqual({
      wake: false,
      why: "running",
    });
    expect(await compact()).toMatchObject({ state: "unheard", session: id });
    await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at: 2000 },
    );
    expect(await compact()).toMatchObject({ state: "running", session: id });

    await move(moveOf(id, 2, "asleep"));
    // With no limit, what it has spent changes nothing.
    await inAccount(AGENT, (c) => {
      Money.spent(c, 5);
    });
    expect(await wakeCheck({})).toMatchObject({ wake: true });
    await inAccount(AGENT, (c) => {
      Money.given(c, 1);
    });
    expect(await wakeCheck({})).toMatchObject({ wake: true });
    await inAccount(AGENT, (c) => {
      Money.spent(c, 1);
    });
    expect(await wakeCheck({})).toEqual({ wake: false, why: "budget" });
  });

  it("tells its creator once if it's still unheard later, and nobody if it listened since", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => JSON.stringify(s.body).includes("hasn't taken its messages"),
      );
    // The look its queue holds for later, run now as the queue would run it.
    const later = async (): Promise<void> => {
      const looks = await inAccount(AGENT, (c) =>
        c.sql
          .exec<{ payload: string; scheduled: number }>(
            "SELECT payload, scheduled FROM actor_queue WHERE type = 'session/unheard'",
          )
          .toArray(),
      );
      for (const look of looks) {
        const m = JSON.parse(look.payload) as { session: string; at: number };
        expect(look.scheduled).toBe(m.at + Session.UNHEARD_TOLD_MS);
        await inAccount(AGENT, (c) =>
          SessionOps.tellUnheard(c, { session: m.session, at: m.at }),
        );
        await inAccount(AGENT, (c) => {
          c.sql.exec(
            "DELETE FROM actor_queue WHERE type = 'session/unheard' AND payload = ?",
            look.payload,
          );
        });
      }
    };
    // Heard again before the look: nobody hears of it.
    await wakeCheck({ at: Date.now() });
    await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at: Date.now() },
    );
    await later();
    expect(await told()).toEqual([]);
    // Still unheard at the look: its creator, the person, hears once, folded by its runner.
    await wakeCheck({ at: Date.now() + 1 });
    const at = await inAccount(
      AGENT,
      (c) => SessionSql.selectLive(c.sql, AGENT)?.unheardAt,
    );
    await later();
    await later();
    const lines = await told();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      path: "/deliver",
      body: {
        event: "unheard:" + String(AGENT) + ":" + String(at),
        reason: "account",
        subject: {
          type: "AccountNotice",
          title:
            "mona/scout is running but hasn't taken its messages for 10 minutes: its machine may have stopped answering, or the plugin that hands them over",
          many: {
            title:
              "{n} of your agents are running but haven't taken their messages for 10 minutes",
          },
        },
      },
    });
  });

  it("passes over a lead that isn't taking its own messages, and wakes one that is", async () => {
    await world();
    const LEAD = 2 ** 40 + 78;
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?) " +
          "ON CONFLICT (accountId) DO UPDATE SET creatorId = excluded.creatorId, chain = excluded.chain",
        AGENT,
        LEAD,
        JSON.stringify([LEAD, ACCOUNTS.person]),
      );
    });
    const leadIs = async (state: string): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName("t" + String(ACCOUNTS.person)),
        async (_i, st) => {
          await st.storage.put("listing", {
            [String(LEAD)]: {
              accountId: LEAD,
              run: { state, since: 0, session: null },
              retiredAt: null,
              revokedAt: null,
              readyForYou: false,
            },
          });
        },
      );
    };
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const unheardThenLook = async (): Promise<void> => {
      await call(
        AGENT,
        await serviceSeal("auth", "inbox/wake", { for: AGENT }),
        "POST",
        "/session/heard",
        { at: Date.now() },
      );
      await wakeCheck({ at: Date.now() + 1 });
      const live = await inAccount(AGENT, (c) =>
        SessionSql.selectLive(c.sql, AGENT),
      );
      // Each look's rows, as the drain's meter counts them, within what its message type declares.
      const spent = await inAccount(AGENT, async (c) => {
        const cursors: { rowsRead: number; rowsWritten: number }[] = [];
        const sql = new Proxy(c.sql, {
          get: (target, name) =>
            name === "exec"
              ? (query: string, ...binds: unknown[]) => {
                  const cursor = target.exec(query, ...binds);
                  cursors.push(cursor);
                  return cursor;
                }
              : (Reflect.get(target, name) as unknown),
        });
        await SessionOps.tellUnheard(
          { ...c, sql },
          { session: live?.id ?? "", at: live?.unheardAt ?? 0 },
        );
        return {
          read: cursors.reduce((n, k) => n + k.rowsRead, 0),
          written: cursors.reduce((n, k) => n + k.rowsWritten, 0),
        };
      });
      const ceiling = AccountActor.policies["session/unheard"].rows;
      expect(spent.read).toBeLessThanOrEqual(ceiling?.read ?? 0);
      expect(spent.written).toBeLessThanOrEqual(ceiling?.written ?? 0);
    };
    const linesTo = async (to: number): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(to))).filter((s) =>
        JSON.stringify(s.body).includes("hasn't taken its messages"),
      );
    await leadIs("unheard");
    await unheardThenLook();
    expect(await linesTo(LEAD)).toEqual([]);
    expect(await linesTo(ACCOUNTS.person)).toHaveLength(1);
    await leadIs("asleep");
    await unheardThenLook();
    expect(await linesTo(ACCOUNTS.person)).toHaveLength(1);
    expect(await linesTo(LEAD)).toMatchObject([
      { body: { reason: "delegated", subject: { type: "Session" } } },
    ]);
  });

  it("logs how long a session went unheard, and what ended it, once each", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const markedAt = (): Promise<number> =>
      inAccount(AGENT, (c) => {
        const at = SessionSql.selectLive(c.sql, AGENT)?.unheardAt;
        if (at === undefined || at === null) throw new Error("not marked");
        return at;
      });
    const take = async (at: number): Promise<void> => {
      await call(
        AGENT,
        await serviceSeal("auth", "inbox/wake", { for: AGENT }),
        "POST",
        "/session/heard",
        { at },
      );
    };
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const lines = (): unknown[] =>
      info.mock.calls.filter((c) => c[0] === "session/unheard: cleared");
    try {
      await wakeCheck({ at: 1001 });
      const end = (await markedAt()) + 90_000;
      await take(end);
      // Nothing is marked now, so a second take says nothing.
      await take(end + 1);
      expect(lines()).toEqual([
        ["session/unheard: cleared", { ms: 90_000, cleared: "listen" }],
      ]);

      await wakeCheck({ at: end + 2 });
      await markedAt();
      await move(moveOf(id, 2, "asleep"));
      expect(lines()).toHaveLength(2);
      expect(lines()[1]).toMatchObject([
        "session/unheard: cleared",
        { cleared: "asleep" },
      ]);
    } finally {
      info.mockRestore();
    }
  });
});

describe("an agent whose session was canceled", () => {
  const none = { wake: false, why: "no-session" };
  const cancel = async (): Promise<void> => {
    const answer = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(answer.status).toBe(204);
  };
  /** Started by `by`, run, canceled by its owner, and ended by its runner. */
  async function canceled(
    over: Partial<Session.StartBody> = {},
  ): Promise<string> {
    const id = await started(over);
    await move(moveOf(id, 1, "running"));
    await cancel();
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    return id;
  }
  /** Asked as the wake consumer does; then the agent's queue runs, as after a start by hand. */
  const asking = async (
    by: number = ACCOUNTS.person,
    at = Date.now() + 1000,
  ): Promise<unknown> => {
    const answer = await wakeCheck({ asked: { by, at } });
    await runDurableObjectAlarm(stubOf("agent"));
    return answer;
  };
  const startedBy = (id: string, by: number): Promise<void> =>
    inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET startedBy = ? WHERE id = ?", by, id);
    });

  it("goes on with its conversation for what's addressed to it since, once however often it's asked", async () => {
    await world();
    const first = await canceled();
    expect(await asking()).toEqual({ wake: false, why: "started" });
    const now = await newest();
    expect(now).toMatchObject({
      state: "starting",
      resumes: first,
      runner: "r1",
      startedBy: ACCOUNTS.person,
      wokenBy: ACCOUNTS.person,
    });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "resume", resumes: first, native_id: "n-" + first },
    });
    const count = (await jobs()).length;
    expect(await asking()).toEqual(none);
    // Nor once that one is canceled, for something from before it.
    const second = text(now, "id");
    await move(moveOf(second, 1, "running"));
    const before = Date.now();
    await cancel();
    await move(moveOf(second, 2, "ended", { why: "stopped" }));
    expect(await asking(ACCOUNTS.person, before - 1)).toEqual(none);
    expect(
      (await jobs())
        .slice(count)
        .filter((j) => text(field(j, "spec"), "kind") === "resume"),
    ).toEqual([]);
  });

  it("stays canceled for what came before, what nobody addressed to it, a stranger, and an agent beside it", async () => {
    await world();
    const before = Date.now() - 1000;
    await canceled();
    expect(await wakeCheck({})).toEqual(none);
    expect(await asking(ACCOUNTS.person, before)).toEqual(none);
    expect(await asking(AGENT + 7)).toEqual(none);
    expect(await asking(ACCOUNTS.stranger)).toEqual(none);
    expect(await newest()).toMatchObject({ state: "ended" });
  });

  it("waits for its runner to finish, counting what came while it was stopping", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await cancel();
    const at = await inAccount(AGENT, (c) => {
      // Canceled a minute ago; its runner is slow to end it.
      c.sql.exec(
        "UPDATE Session SET stoppingAt = stoppingAt - 60000, startedAt = startedAt - 120000",
      );
      return Date.now() - 30_000;
    });
    expect(await asking(ACCOUNTS.person, at)).toEqual(none);
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await asking(ACCOUNTS.person, at)).toEqual({
      wake: false,
      why: "started",
    });
  });

  it("isn't started when whoever started it no longer may, whoever canceled it", async () => {
    await world();
    const id = await canceled();
    await startedBy(id, ACCOUNTS.stranger);
    expect(await asking()).toEqual(none);
    await startedBy(id, ACCOUNTS.person);
    expect(await asking()).toEqual({ wake: false, why: "started" });
  });

  it("is held back by a suspension and a spent budget, and started once they're gone", async () => {
    await world();
    await canceled();
    const stop = async (method: "PUT" | "DELETE"): Promise<void> => {
      const answer = await call(
        AGENT,
        await seal("person"),
        method,
        "/stop",
        null,
      );
      expect(answer.status).toBeLessThan(300);
    };
    await stop("PUT");
    expect(await asking()).toEqual(none);
    await stop("DELETE");
    await inAccount(AGENT, (c) => {
      Money.given(c, 1);
      Money.spent(c, 1);
    });
    expect(await asking()).toEqual({ wake: false, why: "budget" });
    await inAccount(AGENT, (c) => {
      Money.given(c, 5);
    });
    expect(await asking()).toEqual({ wake: false, why: "started" });
  });

  it("stays ended when its session ended by itself", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "ended", { why: "failed: it crashed" }));
    expect(await asking()).toEqual(none);
  });

  it("goes on with the role it had, its guide as it is now, read as whoever started it", async () => {
    await world();
    await canceled({ role: { program: "mona/program", role: "scout" } });
    await program({ lead: "Lead it.", scout: "Scout further." });
    expect(await asking()).toEqual({ wake: false, why: "started" });
    expect((await jobs()).at(-1)).toMatchObject({ spec: { kind: "resume" } });
    expect(await newest()).toMatchObject({
      guide: { role: "scout", text: "Scout further." },
    });
  });
});

describe("a person's web sign-in link, made with their full personal token", () => {
  const PERSON = ACCOUNTS.person;
  /** `as`'s raw token of this kind, verified: auth's own seal for it. */
  async function sealOf(
    kind: "personal" | "fine-grained" | "session",
  ): Promise<string> {
    const raw = await rawToken("person", kind, "person");
    const verified = await call(PERSON, raw, "POST", "/verify", {
      aud: ["auth"],
      rid: "t",
      meter: null,
    });
    expect(verified.status).toBe(200);
    return text(verified.body, "seal");
  }
  const codeFor = (bearer: string, body: unknown = {}) =>
    call(PERSON, bearer, "POST", "/browser/code", body);
  const signIn = async (code: string) =>
    call(
      PERSON,
      await serviceSeal("auth", "sign-in", { for: PERSON }),
      "POST",
      "/browser/sessions",
      { code },
    );
  const linkRows = () =>
    inAccount(PERSON, (c) =>
      c.sql
        .exec<{ after: string }>(
          "SELECT json_extract(entry, '$.after') AS after FROM audit_log " +
            "WHERE json_extract(entry, '$.what') = 'sign-in' ORDER BY seq",
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.after)),
    );

  it("signs a browser in once as the person, ending with the token, audited without its code", async () => {
    await world();
    const asked = await codeFor(await sealOf("personal"), { next: "/mona" });
    expect(asked.status).toBe(201);
    const code = text(asked.body, "code");
    expect(code).toMatch(/^ghb_/);
    expect(num(asked.body, "expiresAt")).toBeLessThanOrEqual(
      Date.now() + 60_000,
    );
    const opened = await signIn(code);
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({ next: "/mona" });
    const session = text(opened.body, "token");
    expect(session).not.toMatch(/^ghw_/);
    // Used once, even when asked again at once.
    expect((await signIn(code)).status).toBe(401);
    // A web session the token opened: a person's page, ending no later than the token.
    const verified = await call(PERSON, session, "POST", "/verify", {
      aud: ["auth"],
      rid: "t",
      meter: null,
      page: true,
    });
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      kind: "s",
      viewer: { signedIn: false },
    });
    // The link's making and its use, by the token's id; never the code.
    const rows = await linkRows();
    expect(rows).toMatchObject([
      { token: "t-personal", link: "made" },
      { token: "t-personal", link: "used", session: anyString },
    ]);
    const all = await inAccount(PERSON, (c) =>
      JSON.stringify(c.sql.exec("SELECT entry FROM audit_log").toArray()),
    );
    expect(all).not.toContain(code);
    expect(all).not.toContain(session);
    // No full token comes from it: a session a token opened makes none.
    const made = await call(
      PERSON,
      text(verified.body, "seal"),
      "POST",
      "/tokens",
      {
        name: "from a link",
        full: true,
        permissions: {},
        repositories: "all",
        refs: null,
        paths: null,
        agentsOrg: null,
        expires: { kind: "default" },
      },
    );
    expect(made.status).not.toBe(201);
    // Nor another link: a link's session can't chain into the next.
    const chained = await codeFor(text(verified.body, "seal"));
    expect([401, 403]).toContain(chained.status);
    expect(await linkRows()).toHaveLength(2);
  });

  it("is made with the person's own full token alone", async () => {
    await world();
    const refused: readonly [string, string][] = [
      ["fine-grained", await sealOf("fine-grained")],
      ["signed-in session", await principalSeal("person", "session")],
      ["connector", await principalSeal("person", "full", true)],
      ["agent", await principalSeal("agent", "full")],
      [
        "a service acting for them",
        await serviceSeal("api", "session", { for: PERSON }),
      ],
    ];
    for (const [what, bearer] of refused) {
      const r = await codeFor(bearer);
      expect([401, 403], what).toContain(r.status);
    }
    expect(await linkRows()).toEqual([]);
  });

  it("refuses a code whose token ended, or that expired; next stays on this site", async () => {
    await world();
    const bearer = await sealOf("personal");
    const late = text((await codeFor(bearer)).body, "code");
    await inAccount(PERSON, (c) => {
      c.sql.exec("UPDATE BrowserCode SET expiresAt = ?", Date.now() - 1);
    });
    expect((await signIn(late)).status).toBe(401);
    for (const next of [
      "//evil.example/",
      "/\\evil",
      "https://evil.example/",
      "javascript:alert(1)",
      "%2F%2Fevil",
      "/ok\n",
      "x",
    ]) {
      const r = await codeFor(bearer, { next });
      expect(r.status, next).toBe(422);
    }
    // Absent, it's the home page.
    const home = await signIn(text((await codeFor(bearer)).body, "code"));
    expect(home.body).toMatchObject({ next: "/" });
    // An encoded slash is a path on this site, as a browser reads it.
    const encoded = await signIn(
      text((await codeFor(bearer, { next: "/%2F%2Fevil" })).body, "code"),
    );
    expect(encoded.body).toMatchObject({ next: "/%2F%2Fevil" });
    // The token revoked between the link and its use (revoking keeps its row): refused.
    const revoked = text((await codeFor(bearer)).body, "code");
    const signedIn = await principalSeal("person", "session");
    expect(
      (await call(PERSON, signedIn, "DELETE", "/tokens/t-personal", null))
        .status,
    ).toBe(204);
    expect(
      await inAccount(PERSON, (c) =>
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM Token WHERE tokenId = 't-personal' AND revokedAt IS NOT NULL",
          )
          .one(),
      ),
    ).toEqual({ n: 1 });
    expect((await signIn(revoked)).status).toBe(401);
  });

  it("refuses a code whose token is gone", async () => {
    await world();
    const bearer = await sealOf("personal");
    // The token gone between the link and its use: refused.
    const code = text((await codeFor(bearer)).body, "code");
    await inAccount(PERSON, (c) => {
      c.sql.exec("DELETE FROM Token WHERE tokenId = 't-personal'");
    });
    expect((await signIn(code)).status).toBe(401);
  });
});

describe("an agent's own web sign-in link, made with its own token (docs/api/runners.md)", () => {
  /** The agent's own raw token of this kind, verified: auth's own seal for it. */
  async function ownSeal(kind: "personal" | "fine-grained"): Promise<string> {
    const raw = await rawToken("agent", kind, "agent");
    const verified = await call(AGENT, raw, "POST", "/verify", {
      aud: ["auth"],
      rid: "t",
      meter: null,
    });
    expect(verified.status).toBe(200);
    return text(verified.body, "seal");
  }
  const codeFor = (bearer: string, body: unknown = {}) =>
    call(AGENT, bearer, "POST", "/browser/code", body);
  const signIn = async (code: string) =>
    call(
      AGENT,
      await serviceSeal("auth", "sign-in", { for: AGENT }),
      "POST",
      "/browser/sessions",
      { code },
    );
  const pageVerify = (token: string, page = true) =>
    call(AGENT, token, "POST", "/verify", {
      aud: ["auth", "repo"],
      rid: "t",
      meter: null,
      ...(page ? { page: true } : {}),
    });
  /** A browser the agent's own token signed in: its `ghw_` cookie. */
  async function browser(
    kind: "personal" | "fine-grained" = "personal",
  ): Promise<string> {
    const asked = await codeFor(await ownSeal(kind));
    expect(asked.status).toBe(201);
    const opened = await signIn(text(asked.body, "code"));
    expect(opened.status).toBe(201);
    return text(opened.body, "token");
  }
  const linkRows = () =>
    inAccount(AGENT, (c) =>
      c.sql
        .exec<{ after: string }>(
          "SELECT json_extract(entry, '$.after') AS after FROM audit_log " +
            "WHERE json_extract(entry, '$.what') = 'sign-in' ORDER BY seq",
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.after)),
    );

  it("signs a browser in once as the agent, for pages only, a token-opened browser, audited without its code", async () => {
    await world();
    const own = await ownSeal("personal");
    const asked = await codeFor(own, { next: "/mona" });
    expect(asked.status).toBe(201);
    const code = text(asked.body, "code");
    expect(code).toMatch(/^ghb_/);
    expect(num(asked.body, "expiresAt")).toBeLessThanOrEqual(
      Date.now() + 60_000,
    );
    const opened = await signIn(code);
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({ next: "/mona" });
    const token = text(opened.body, "token");
    expect(token).toMatch(/^ghw_/);
    // Used once.
    expect((await signIn(code)).status).toBe(401);
    // A page's verify: the agent, never a person, its credential the token that opened it, no session.
    const verified = await pageVerify(token);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({ kind: "w", viewer: null });
    const principal = await principalIn(text(verified.body, "seal"));
    expect(principal).toMatchObject({
      kind: "agent",
      id: AGENT,
      credential: { kind: "token", id: "t-personal", opened: true },
      session: null,
      token: null,
    });
    // Pages only.
    expect((await pageVerify(token, false)).status).toBe(401);
    // No link from the browser: one a token opened opens no other.
    const browserSeal = text(verified.body, "seal");
    expect((await codeFor(browserSeal)).status).toBe(403);
    // Nor any token: none made, none rotated, so whoever sits at it gets no bearer of its own.
    const made = await call(AGENT, browserSeal, "POST", "/tokens", {
      name: "from a page",
      full: false,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    });
    expect(made.status).toBe(403);
    expect(
      (
        await call(
          AGENT,
          browserSeal,
          "POST",
          "/tokens/t-personal/rotate",
          null,
        )
      ).status,
    ).toBe(403);
    // The token itself still makes one: it's the browser that may not.
    expect(
      (
        await call(AGENT, own, "POST", "/tokens", {
          name: "by the token",
          full: false,
          permissions: {},
          repositories: "all",
          refs: null,
          paths: null,
          agentsOrg: null,
          expires: { kind: "default" },
        })
      ).status,
    ).toBe(201);
    // Its making and its use, by the token's id; never the code or the cookie.
    expect(await linkRows()).toMatchObject([
      { token: "t-personal", link: "made" },
      { token: "t-personal", link: "used" },
    ]);
    const all = await inAccount(AGENT, (c) =>
      JSON.stringify(c.sql.exec("SELECT entry FROM audit_log").toArray()),
    );
    expect(all).not.toContain(code);
    expect(all).not.toContain(token);
  });

  it("keeps a fine-grained token's limits", async () => {
    await world();
    const verified = await pageVerify(await browser("fine-grained"));
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      limits: expect.any(Object) as unknown,
    });
    const principal = await principalIn(text(verified.body, "seal"));
    expect(principal.token).not.toBeNull();
    expect(principal.token?.id).toBe("t-fine-grained");
    expect(principal.credential).toMatchObject({
      kind: "token",
      id: "t-fine-grained",
      opened: true,
    });
  });

  it("is made with the agent's own token alone", async () => {
    await world();
    const refused: readonly [string, string][] = [
      ["its person", await seal("person")],
      [
        "its session's token",
        await principalSeal("agent", "full", false, "s-1"),
      ],
      [
        "a service acting for it",
        await serviceSeal("api", "session", { for: AGENT }),
      ],
    ];
    for (const [what, bearer] of refused) {
      const r = await codeFor(bearer);
      expect([401, 403], what).toContain(r.status);
    }
    expect(await linkRows()).toEqual([]);
  });

  const changes: readonly [string, () => Promise<unknown>][] = [
    [
      "token revoked",
      async () =>
        expect(
          (
            await call(
              AGENT,
              await seal("person"),
              "DELETE",
              "/tokens/t-personal",
              null,
            )
          ).status,
        ).toBe(204),
    ],
    [
      "grant changed",
      () => inAccount(AGENT, (c) => AgentsOps.bumpGrantVersion(c, Date.now())),
    ],
    [
      "agent stopped",
      async () =>
        expect(
          (await call(AGENT, await seal("person"), "PUT", "/stop", null))
            .status,
        ).toBeLessThan(300),
    ],
  ];
  it.each(changes)("ends at its next page: %s", async (_what, change) => {
    await world();
    const own = await ownSeal("personal");
    const opened = await signIn(text((await codeFor(own)).body, "code"));
    const token = text(opened.body, "token");
    const later = text((await codeFor(own)).body, "code");
    expect((await pageVerify(token)).status).toBe(200);
    await change();
    expect((await pageVerify(token)).status).toBe(401);
    // A code made before is refused at its use.
    expect((await signIn(later)).status).toBe(401);
  });
});

describe("an agent's browser session (docs/api/runners.md)", () => {
  /** A running session, its token's seal (credential `session`) and the session's id. */
  async function running(): Promise<{ id: string; sessionSeal: string }> {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const minted = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "GET",
      "/session/token?session=" + id,
      null,
    );
    const verified = await call(
      AGENT,
      text(minted.body, "token"),
      "POST",
      "/verify",
      { aud: ["auth"], rid: "t", meter: null },
    );
    return { id, sessionSeal: text(verified.body, "seal") };
  }
  const codeFor = (bearer: string, body: unknown) =>
    call(AGENT, bearer, "POST", "/browser/code", body);
  const signIn = async (code: string) =>
    call(
      AGENT,
      await serviceSeal("auth", "sign-in", { for: AGENT }),
      "POST",
      "/browser/sessions",
      { code },
    );
  const pageVerify = (token: string, page = true) =>
    call(AGENT, token, "POST", "/verify", {
      aud: ["auth", "repo"],
      rid: "t",
      meter: null,
      ...(page ? { page: true } : {}),
    });

  it("signs a browser in once from its session's token, for pages only, as the agent with the session's limits", async () => {
    const { id, sessionSeal } = await running();
    const asked = await codeFor(sessionSeal, { session: id, next: "/mona" });
    expect(asked.status).toBe(201);
    const code = text(asked.body, "code");
    expect(code).toMatch(/^ghb_/);
    expect(num(asked.body, "expiresAt")).toBeLessThanOrEqual(
      Date.now() + 60_000,
    );
    // Only its hash is kept.
    await inAccount(AGENT, (c) => {
      expect(
        JSON.stringify(c.sql.exec("SELECT * FROM BrowserCode").toArray()),
      ).not.toContain(code);
    });

    const opened = await signIn(code);
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({ next: "/mona" });
    const token = text(opened.body, "token");
    expect(token).toMatch(/^ghw_/);
    // Used once.
    expect((await signIn(code)).status).toBe(401);

    // A page's verify: the agent, credential `browser`, the session named.
    const verified = await pageVerify(token);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({ kind: "w", viewer: null });
    const principal = await principalIn(text(verified.body, "seal"));
    expect(principal).toMatchObject({
      kind: "agent",
      id: AGENT,
      credential: { kind: "browser" },
      session: id,
      token: null,
    });
    // Pages only: a verify that isn't a page's (git, the API, MCP, a download) refuses it.
    expect((await pageVerify(token, false)).status).toBe(401);
    expect(
      (
        await call(
          AGENT,
          await serviceSeal("auth", "verify", { anonymous: true }),
          "POST",
          "/verify/front",
          {
            aud: ["auth"],
            rid: "t",
            meter: null,
            page: true,
            credential: token,
            via: "api",
          },
        )
      ).status,
    ).toBe(401);

    // The session's limits: nothing that outlasts the session, so no token made through it.
    const made = await call(
      AGENT,
      text(verified.body, "seal"),
      "POST",
      "/tokens",
      {
        name: "from a page",
        full: false,
        permissions: {},
        repositories: "all",
        refs: null,
        paths: null,
        agentsOrg: null,
        expires: { kind: "default" },
      },
    );
    expect(made.status).toBe(403);
    // Nor another code: only the session's own token asks for one.
    expect(
      (await codeFor(text(verified.body, "seal"), { session: id })).status,
    ).toBe(403);
  });

  it("is refused once its session stops, and a code made before is refused too", async () => {
    const { id, sessionSeal } = await running();
    const first = text(
      (await codeFor(sessionSeal, { session: id })).body,
      "code",
    );
    const second = text(
      (await codeFor(sessionSeal, { session: id })).body,
      "code",
    );
    const token = text((await signIn(first)).body, "token");
    expect((await pageVerify(token)).status).toBe(200);
    await move(moveOf(id, 2, "stopping"));
    // Stopping: a session token still pushes the work home, a browser sees no more pages.
    expect((await pageVerify(token)).status).toBe(401);
    expect((await signIn(second)).status).toBe(401);
    expect((await codeFor(sessionSeal, { session: id })).status).toBe(409);
  });

  it("refuses a code that's expired, another session's, or for anyone but the agent on that session's token", async () => {
    const { id, sessionSeal } = await running();
    // Another session's id, or a person's seal.
    expect((await codeFor(sessionSeal, { session: "s-other" })).status).toBe(
      403,
    );
    expect((await codeFor(await seal("person"), { session: id })).status).toBe(
      403,
    );
    // `next` stays on this site.
    for (const next of [
      "//evil.example/",
      "https://evil.example/",
      "/\\evil",
      "x",
    ])
      expect(
        (await codeFor(sessionSeal, { session: id, next })).status,
        next,
      ).toBe(422);
    const code = text(
      (await codeFor(sessionSeal, { session: id })).body,
      "code",
    );
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE BrowserCode SET expiresAt = ?", Date.now() - 1);
    });
    expect((await signIn(code)).status).toBe(401);
    // Not a code at all, or a browser session presented as one.
    expect((await signIn("ghb_nope")).status).toBe(401);
  });

  it("signs in through the public page: a form that posts itself, the cookie set, on to next", async () => {
    const { id, sessionSeal } = await running();
    const code = text(
      (await codeFor(sessionSeal, { session: id, next: "/mona/kiosk" })).body,
      "code",
    );
    const origin = "http://127.0.0.1:8787";
    const page = await SELF.fetch(
      origin + "/signin/session?code=" + encodeURIComponent(code),
      { redirect: "manual" },
    );
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    // same-origin, not no-referrer: under no-referrer browsers post the form with `Origin: null`,
    // which the Origin check refuses (browser-signin.ts `guarded`).
    expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
    const csp = page.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toMatch(
      /default-src 'none'; script-src 'nonce-[^']+'; form-action 'self'/,
    );
    const html = await page.text();
    expect(html).toContain('action="/signin/session"');
    expect(html).toContain('value="' + code + '"');
    expect(html).toContain("<button");
    // The page changed nothing: the code is still there to use.
    const post = (from: string) =>
      SELF.fetch(origin + "/signin/session", {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: from,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ code }).toString(),
      });
    const elsewhere = await post("https://evil.example");
    expect(elsewhere.status).toBe(303);
    expect(elsewhere.headers.get("Location")).toBe("/signin?error=cross_site");
    expect(elsewhere.headers.getSetCookie()).toEqual([]);
    // What a no-referrer page's own post carries: refused, which is why the page isn't no-referrer.
    const opaque = await post("null");
    expect(opaque.headers.get("Location")).toBe("/signin?error=cross_site");
    expect(opaque.headers.getSetCookie()).toEqual([]);
    const done = await post(origin);
    expect(done.status).toBe(303);
    expect(done.headers.get("Location")).toBe("/mona/kiosk");
    expect(done.headers.get("Referrer-Policy")).toBe("no-referrer");
    const [cookie = ""] = done.headers.getSetCookie();
    expect(cookie).toMatch(
      /^githost_session=ghw_[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+/,
    );
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1] ?? "0");
    expect(maxAge).toBeGreaterThan(11 * 3600);
    expect(maxAge).toBeLessThanOrEqual(12 * 3600);
    const token = /^githost_session=([^;]+)/.exec(cookie)?.[1] ?? "";
    expect((await pageVerify(token)).status).toBe(200);
    // Used: again, it says so and sets nothing.
    const again = await post(origin);
    expect(again.headers.get("Location")).toBe("/signin?error=agent_code");
    expect(again.headers.getSetCookie()).toEqual([]);
  });

  it("ends with a sign-out, and after 12 hours", async () => {
    const { id, sessionSeal } = await running();
    const sign = async (): Promise<string> =>
      text(
        (
          await signIn(
            text((await codeFor(sessionSeal, { session: id })).body, "code"),
          )
        ).body,
        "token",
      );
    const out = await sign();
    expect(
      (await call(AGENT, out, "DELETE", "/sessions/current", null)).status,
    ).toBe(204);
    expect((await pageVerify(out)).status).toBe(401);
    const old = await sign();
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE BrowserSession SET expiresAt = ?", Date.now() - 1);
    });
    expect((await pageVerify(old)).status).toBe(401);
  });
});

describe("a session's token", () => {
  it("is minted for the runner that holds it, verifies as the agent, and not once it's ended", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const ask = async (runner: string): Promise<unknown> => {
      const answer = await call(
        AGENT,
        await runnerSeal(runner, "person"),
        "GET",
        "/session/token?session=" + id,
        null,
      );
      expect(answer.status).toBe(200);
      return answer.body;
    };
    expect(await ask("r2")).toEqual({ refused: "no-session" });
    const minted = await ask("r1");
    const token = text(minted, "token");
    expect(num(minted, "expiresAt")).toBeGreaterThan(Date.now());
    const verify = (): Promise<{ status: number; body: unknown }> =>
      call(AGENT, token, "POST", "/verify", {
        aud: ["auth"],
        rid: "t",
        meter: null,
      });
    const verified = await verify();
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      kind: "a",
      principal: { accountId: AGENT },
    });
    // A person's seal never gets one.
    expect(
      (
        await call(
          AGENT,
          await seal("person"),
          "GET",
          "/session/token?session=" + id,
          null,
        )
      ).status,
    ).toBe(403);
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await ask("r1")).toEqual({ refused: "ended" });
    expect((await verify()).status).toBe(401);
  });

  it("from the suspension, only reads, reports its usage and saves its work; one verified just before is stale", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const minted = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "GET",
      "/session/token?session=" + id,
      null,
    );
    const token = text(minted.body, "token");
    const verified = async (): Promise<string> =>
      text(
        (
          await call(AGENT, token, "POST", "/verify", {
            aud: ["auth", "repo"],
            rid: "t",
            meter: null,
          })
        ).body,
        "seal",
      );
    const before = await verified();
    expect((await principalIn(before)).stopped).toBeUndefined();
    expect(
      (await call(AGENT, await seal("person"), "PUT", "/stop", null)).status,
    ).toBe(200);

    const after = await verified();
    expect((await principalIn(after)).stopped).toEqual({
      at: anyNumber,
      by: "mona",
    });
    // Reading is as before.
    expect((await call(AGENT, after, "GET", "/session", null)).status).toBe(
      200,
    );
    // Making, starting and retiring agents, and its own tokens, aren't.
    for (const [method, path] of [
      ["POST", "/agents"],
      ["POST", "/session"],
      ["POST", "/session/wake"],
      ["PUT", "/session/goal"],
      ["POST", "/retire"],
      ["POST", "/tokens/replace"],
      ["POST", "/budget/fund"],
      ["PATCH", "/"],
    ] as const)
      expect(
        await call(AGENT, after, method, path, {}),
        method + " " + path,
      ).toMatchObject({ status: 403, body: { type: "agent-stopped" } });
    // What it spent before it heard the stop still counts.
    expect(
      (await call(AGENT, after, "POST", "/session/usage", {})).status,
    ).not.toBe(403);
    // The statement it held from before the stop names an older grant version.
    expect((await principalIn(after)).grantVersion).toBe(
      ((await principalIn(before)).grantVersion ?? 0) + 1,
    );
  });

  it("a retired agent's stopping session keeps it for the hour after the retire", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const may = (retiredAt: number, state: Session.State) =>
      inAccount(AGENT, (c) => {
        AccountSql.update(c.sql, { accountId: AGENT, retiredAt });
        const agent = AccountSql.select(c.sql);
        if (agent === undefined) throw new Error("no agent");
        const session = SessionSql.select(c.sql, { accountId: AGENT, id });
        if (session === undefined) throw new Error("no session");
        return (
          Session.mayHoldToken(
            agent,
            { ...session, state, since: retiredAt },
            retiredAt + Session.LAST_HOUR_MS - 1,
          ) &&
          !Session.mayHoldToken(
            agent,
            { ...session, state, since: retiredAt },
            retiredAt + Session.LAST_HOUR_MS,
          )
        );
      });
    expect(await may(Date.now(), "stopping")).toBe(true);
    expect(await may(Date.now(), "running")).toBe(false);
  });
});

describe("reading", () => {
  it("lists newest first, a page at a time; a stranger finds no such agent", async () => {
    await world();
    await inAccount(AGENT, (c) => {
      endedSession(c, "a", 1);
      endedSession(c, "b", 2);
      endedSession(c, "c", 3);
    });
    const page = async (
      query: string,
    ): Promise<{ status: number; body: unknown }> =>
      call(AGENT, await seal("person"), "GET", "/session/list" + query, null);
    const first = await page("?limit=2");
    expect(field(first.body, "sessions")).toMatchObject([
      { id: "c" },
      { id: "b" },
    ]);
    expect(field(first.body, "next")).toBe(2);
    const second = await page("?limit=2&before=2");
    expect(field(second.body, "sessions")).toMatchObject([{ id: "a" }]);
    expect(field(second.body, "next")).toBeNull();
    expect((await page("?limit=0")).status).toBe(422);
    expect((await page("?limit=101")).status).toBe(422);
    const stranger = await call(
      AGENT,
      await seal("stranger"),
      "GET",
      "/session",
      null,
    );
    expect(stranger.status).toBe(404);
    // The agent reads its own, and whoami says it.
    const own = await call(AGENT, await seal("agent"), "GET", "/whoami", null);
    expect(field(own.body, "session")).toMatchObject({ id: "c" });
  });
});

describe("the owner's list", () => {
  it("is told the agent's run on its stream where its compact state changes, and only there", async () => {
    await world();
    const runs = async (): Promise<readonly unknown[]> =>
      (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))).flatMap(
        (s) => {
          const events = field(s.body, "events");
          const list: readonly unknown[] = Array.isArray(events) ? events : [];
          return list.filter((e) => field(e, "type") === "account/run");
        },
      );
    const id = await started();
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    expect(await runs()).toMatchObject([
      { accountId: AGENT, state: "starting", session: id },
    ]);
    await move(moveOf(id, 1, "running"));
    // The same state again records nothing.
    await move(moveOf(id, 1, "running"));
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    expect((await runs()).map((r) => field(r, "state"))).toEqual([
      "starting",
      "running",
    ]);
  });

  /** Each run its home was told (account/run), and the last of them. */
  const runsTold = async (): Promise<readonly unknown[]> =>
    (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))).flatMap(
      (s) => {
        const events = field(s.body, "events");
        const list: readonly unknown[] = Array.isArray(events) ? events : [];
        return list.filter((e) => field(e, "type") === "account/run");
      },
    );
  const lastRun = async (): Promise<unknown> => {
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    return (await runsTold()).at(-1);
  };

  it("says what stopped the agent that nobody chose, and what would put it right, as that changes", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    expect(await lastRun()).toMatchObject({ state: "running", stopped: null });
    // Its machine refuses to wake it: the same state, and now a stop about that machine.
    await move(
      moveOf(id, 2, "asleep", { why: "failed: no space left on device" }),
    );
    expect(await lastRun()).toMatchObject({
      state: "asleep",
      stopped: {
        cause: "disk-full",
        about: { kind: "runner", id: "r1" },
        until: null,
      },
    });
    // Its machine lost it: ended, unasked.
    await move(moveOf(id, 3, "ended", { why: "lost: stopped reporting" }));
    expect(await lastRun()).toMatchObject({
      state: "none",
      stopped: { cause: "machine-lost", about: { kind: "runner", id: "r1" } },
    });
  });

  it("says a spent budget above holds it once something would have woken it, until it runs", async () => {
    await world();
    const HOLDER = 1_099_511_799_999;
    await Money.holder(HOLDER, 5_000_000);
    await inAccount(AGENT, (c) => {
      Money.spendsFrom(c, HOLDER);
    });
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await inAccount(HOLDER, (c) => {
      Money.spent(c, 5_000_000, { agentId: AGENT });
    });
    const until = Date.now() + 500;
    await move(moveOf(id, 2, "asleep", { until }));
    expect(await lastRun()).toMatchObject({
      stopped: { cause: "limit" },
    });
    // The limit resets, and githost's own wake is refused: the budget is what holds it now.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await inAccount(AGENT, (c) => SessionOps.tellWaited(c, { session: id }));
    const held = {
      state: "asleep",
      stopped: {
        cause: "budget",
        about: { kind: "account", id: String(HOLDER) },
      },
    };
    expect(await lastRun()).toMatchObject(held);
    // Refused again, it's the same stop: nothing more is said.
    const said = (await runsTold()).length;
    expect(await wakeCheck({})).toEqual({ wake: false, why: "budget" });
    await lastRun();
    expect(await runsTold()).toHaveLength(said);
    await move(moveOf(id, 3, "running"));
    expect(await lastRun()).toMatchObject({ state: "running", stopped: null });
  });

  it("says its own spent budget stops it before its first session and while one is open, until it's funded or someone stops it", async () => {
    await world();
    const money = (change: (c: Account.Context) => void) =>
      inAccount(AGENT, (c) => {
        change(c);
        c.storage.transactionSync(() => {
          SessionOps.restop(c);
        });
      });
    const budget = {
      stopped: {
        cause: "budget",
        about: { kind: "account", id: String(ACCOUNTS.person) },
        until: null,
      },
    };
    await money((c) => {
      Money.given(c, 5);
      Money.spent(c, 5);
    });
    expect(await lastRun()).toMatchObject({ state: "none", ...budget });
    await money((c) => {
      Money.given(c, 5);
    });
    expect(await lastRun()).toMatchObject({ state: "none", stopped: null });
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await money((c) => {
      Money.spent(c, 5);
    });
    expect(await lastRun()).toMatchObject({ state: "running", ...budget });
    // Someone stopped it: that's what it waits on now, and they chose it.
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await lastRun()).toMatchObject({ state: "none", stopped: null });
  });

  it("has each agent it already had tell its home its run and spend, once, from the owner's next wake", async () => {
    await world();
    const id = await started();
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))).flatMap(
        (s) => {
          const events = field(s.body, "events");
          const list: readonly unknown[] = Array.isArray(events) ? events : [];
          return list.filter((e) => field(e, "type") === "account/run");
        },
      );
    const before = (await told()).length;
    // As an owner migrated with agents: agents/0012 left its row.
    const asks = await inAccount(ACCOUNTS.person, async (c) => {
      c.sql.exec("INSERT INTO AgentsRetell (id, after) VALUES (1, 0)");
      const queued = (): number =>
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'agents/retell'",
          )
          .one().n;
      AgentsRetellOps.resume(c);
      AgentsRetellOps.resume(c);
      const once = queued();
      const { due } = c.sql
        .exec<{ due: number }>(
          "SELECT scheduled AS due FROM actor_queue WHERE type = 'agents/retell'",
        )
        .one();
      await AgentsRetellOps.retell(c, { type: "agents/retell" });
      const left = AgentsSql.selectRetell(c.sql);
      return { once, left, wait: due - Date.now() };
    });
    expect(asks).toMatchObject({ once: 1, left: undefined });
    // Not before its agents' home runs the code that reads what they say.
    expect(asks.wait).toBeGreaterThan(AgentsRetellOps.FIRST_MS - 60_000);
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    const after = await told();
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toMatchObject({
      accountId: AGENT,
      state: "starting",
      session: id,
    });
    // Only its owner asks.
    const stranger = await call(
      AGENT,
      await serviceSeal("auth", "retell", { for: ACCOUNTS.stranger }),
      "POST",
      "/session/retell",
      null,
    );
    expect(stranger.status).toBe(403);
  });

  it("has an agent retired long ago say so when it's asked, with the day it was", async () => {
    await world();
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    // Retired while its home still ignored that: the home never took it off its list.
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Account SET retiredAt = 1234");
      c.entity = { ...c.entity, retiredAt: 1234 };
    });
    const sent = async (): Promise<unknown[]> =>
      (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))).flatMap(
        (s) => {
          const events = field(s.body, "events");
          const list: unknown[] = Array.isArray(events) ? events : [];
          return list;
        },
      );
    const before = (await sent()).length;
    await inAccount(ACCOUNTS.person, async (c) => {
      c.sql.exec(
        "UPDATE OwnedAgent SET retiredAt = 1234 WHERE accountId = ?",
        AGENT,
      );
      c.sql.exec("INSERT INTO AgentsRetell (id, after) VALUES (1, 0)");
      await AgentsRetellOps.retell(c, { type: "agents/retell" });
    });
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    expect((await sent()).slice(before)).toMatchObject([
      { type: "account/retired", accountId: AGENT, at: 1234 },
    ]);
  });

  it("asks hundreds of agents a page a message, and one that can't answer holds up none after it", async () => {
    await world();
    const total = 300;
    const seen = await inAccount(ACCOUNTS.person, async (c) => {
      const first = AGENT + 10_000;
      c.sql.exec(
        "WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?) " +
          "INSERT INTO OwnedAgent (accountId, name, nameLc, displayName, creatorId, createdAt, made, retiredAt) " +
          "SELECT ? + i, 'old' || i, 'old' || i, '', ?, 1, 1, 2 FROM n",
        total,
        first,
        ACCOUNTS.person,
      );
      c.sql.exec("INSERT INTO AgentsRetell (id, after) VALUES (1, 0)");
      const asked: number[] = [];
      const down = first + 3;
      const namespace = new Proxy(c.env.AccountDomain, {
        get(target, key) {
          if (key !== "getByName")
            return Reflect.get(target, key, target) as unknown;
          return (name: string) => ({
            fetch: (): Promise<Response> => {
              const id = Number(name.replace(/^\D+/, ""));
              asked.push(id);
              return Promise.resolve(
                new Response(null, { status: id === down ? 503 : 204 }),
              );
            },
          });
        },
      });
      const env = { ...c.env, AccountDomain: namespace };
      const context = { ...c, env };
      const calls: number[] = [];
      let messages = 0;
      while (AgentsSql.selectRetell(c.sql) !== undefined) {
        const before = asked.length;
        await AgentsRetellOps.retell(context, { type: "agents/retell" });
        calls.push(asked.length - before);
        messages += 1;
      }
      const page = c.sql.exec(
        "SELECT accountId FROM OwnedAgent WHERE accountId > ? AND made = 1 ORDER BY accountId LIMIT ?",
        first + 100,
        AgentsRetellOps.RETELL_PAGE,
      );
      page.toArray();
      const again = c.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'agents/retell' AND payload LIKE '%agentId%'",
        )
        .toArray()
        .map((r) => JSON.parse(r.payload) as unknown);
      return { asked, calls, messages, read: page.rowsRead, again, down };
    });
    // The fixture's own agents are asked with them.
    expect(new Set(seen.asked).size).toBe(seen.asked.length);
    expect(seen.asked.length).toBeGreaterThanOrEqual(total);
    expect(Math.max(...seen.calls)).toBe(AgentsRetellOps.RETELL_PAGE);
    expect(seen.messages).toBeLessThanOrEqual(
      Math.ceil(seen.asked.length / AgentsRetellOps.RETELL_PAGE) + 1,
    );
    expect(seen.read).toBeLessThanOrEqual(AgentsRetellOps.RETELL_PAGE + 1);
    expect(seen.again).toEqual([{ type: "agents/retell", agentId: seen.down }]);
  });

  it("hears the agent's compact state and where it runs, a stale generation changing nothing", async () => {
    await world();
    const id = await started();
    const tell = (): Promise<void> =>
      inAccount(AGENT, (c) => SessionOps.tellListed(c, 0));
    const loads = (): Promise<number | undefined> =>
      inAccount(
        ACCOUNTS.person,
        (c) =>
          RunnerSql.selectLoads(c.sql, ACCOUNTS.person).find(
            (l) => l.runner.id === "r1",
          )?.live,
      );
    await tell();
    expect(await loads()).toBe(1);
    await move(moveOf(id, 1, "ended", { why: "crashed" }));
    await tell();
    expect(await loads()).toBe(0);
    // An older generation, arriving late, changes nothing.
    const stale = await call(
      ACCOUNTS.person,
      await serviceSeal("auth", "session", { for: AGENT }),
      "PUT",
      "/session/listed",
      {
        agentId: AGENT,
        generation: 1,
        compact: { state: "running", since: 1, session: id },
        runner: "r1",
      },
    );
    expect(stale.status).toBe(204);
    expect(await loads()).toBe(0);
    // Only for itself.
    const other = await call(
      ACCOUNTS.person,
      await serviceSeal("auth", "session", { for: ACCOUNTS.stranger }),
      "PUT",
      "/session/listed",
      {
        agentId: AGENT,
        generation: 9,
        compact: { state: "running", since: 1, session: id },
        runner: "r1",
      },
    );
    expect(other.status).toBe(403);
  });
});

/** A namespace whose objects answer every fetch 503, after `meanwhile` runs (the call's await). */
function failing(
  namespace: DurableObjectNamespace,
  meanwhile: () => void = () => undefined,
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
            return () => {
              meanwhile();
              return Promise.resolve(
                Response.json(
                  { type: "unavailable", message: "The owner is down" },
                  { status: 503 },
                ),
              );
            };
          },
        });
    },
  });
}

/** The agent's queued session/listed messages: when each is due, and its attempt. */
function listedQueued(
  context: Account.Context,
): { scheduled: number; attempt: number }[] {
  return context.sql
    .exec<{ scheduled: number; payload: string }>(
      "SELECT scheduled, payload FROM actor_queue WHERE type = 'session/listed' ORDER BY messageId",
    )
    .toArray()
    .map((r) => {
      const payload: unknown = JSON.parse(r.payload);
      const attempt: unknown =
        typeof payload === "object" && payload !== null
          ? Reflect.get(payload, "attempt")
          : undefined;
      return {
        scheduled: r.scheduled,
        attempt: typeof attempt === "number" ? attempt : 0,
      };
    });
}

describe("the owner's list, when its push fails", () => {
  it("keeps the mark through a failed push and retries it, so an end is never lost", async () => {
    await world();
    const id = await started();
    await inAccount(AGENT, (c) => SessionOps.tellListed(c, 0));
    const loads = (): Promise<number | undefined> =>
      inAccount(
        ACCOUNTS.person,
        (c) =>
          RunnerSql.selectLoads(c.sql, ACCOUNTS.person).find(
            (l) => l.runner.id === "r1",
          )?.live,
      );
    expect(await loads()).toBe(1);
    // The last change: it ended. Its message is lost (dropped); the push that runs fails.
    await move(moveOf(id, 1, "ended", { why: "crashed" }));
    const before = Date.now();
    await inAccount(AGENT, async (c) => {
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/listed' RETURNING messageId",
        )
        .toArray();
      await SessionOps.tellListed(
        {
          ...c,
          env: { ...c.env, AccountDomain: failing(c.env.AccountDomain) },
        },
        0,
      );
      expect(SessionSql.selectState(c.sql, AGENT)?.listedDirty).toBe(1);
      const queued = listedQueued(c);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.attempt).toBe(1);
      expect(queued[0]?.scheduled ?? 0).toBeGreaterThanOrEqual(
        before + Session.listedRetryMs(0),
      );
    });
    // Still stale at the owner, until the retry lands.
    expect(await loads()).toBe(1);
    await runInDurableObject(stubOf("agent"), (_instance, state) =>
      state.storage.sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/listed' RETURNING messageId",
        )
        .toArray(),
    );
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await loads()).toBe(0);
    await inAccount(AGENT, (c) => {
      expect(SessionSql.selectState(c.sql, AGENT)?.listedDirty).toBe(0);
      expect(listedQueued(c)).toEqual([]);
    });
  });

  it("clears the mark only for the generation it told: a change during the push is told next", async () => {
    await world();
    // Started with its queue not yet run, so the owner hasn't been told.
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/session",
      startBody(),
    );
    expect(answer.status).toBe(202);
    await inAccount(AGENT, async (c) => {
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/listed' RETURNING messageId",
        )
        .toArray();
      const told = SessionSql.selectState(c.sql, AGENT)?.listedGeneration;
      // The push lands, but the state changed while it was out.
      const landing: DurableObjectNamespace = new Proxy(c.env.AccountDomain, {
        get(target, prop): unknown {
          if (prop !== "getByName") {
            const value: unknown = Reflect.get(target, prop);
            return value;
          }
          return (name: string) => {
            SessionSql.markListed(c.sql, AGENT);
            return target.getByName(name);
          };
        },
      });
      await SessionOps.tellListed(
        { ...c, env: { ...c.env, AccountDomain: landing } },
        0,
      );
      const state = SessionSql.selectState(c.sql, AGENT);
      expect(state?.listedGeneration).toBe((told ?? 0) + 1);
      expect(state?.listedDirty).toBe(1);
      // Its successor is due now.
      const queued = listedQueued(c);
      expect(queued.map((q) => q.attempt)).toEqual([0]);
      expect(queued[0]?.scheduled ?? Infinity).toBeLessThanOrEqual(Date.now());
      await SessionOps.tellListed(c, 0);
      expect(SessionSql.selectState(c.sql, AGENT)?.listedDirty).toBe(0);
    });
  });
});

describe("retention", () => {
  it("keeps what a pruned session spent; a session ended reports late until it's pruned", async () => {
    await world();
    await inAccount(AGENT, (c) => {
      SessionSql.insert(
        c.sql,
        {
          accountId: AGENT,
          id: "old",
          runner: "r1",
          runnerOwnerId: ACCOUNTS.person,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
        },
        1,
      );
    });
    const report = (session: string): Promise<{ status: number }> =>
      seal("agent").then((s) =>
        call(AGENT, s, "POST", "/session/usage", {
          session,
          turns: [
            {
              turn: "t-" + session,
              state: "idle",
              at: Date.now(),
              usage: [
                {
                  model: "claude-opus-5-5",
                  input: 0,
                  output: 10,
                  cacheCreation: 0,
                  cacheRead: 0,
                },
              ],
            },
          ],
        }),
      );
    expect((await report("old")).status).toBe(200);
    const fromSession = async (on: string, session: string): Promise<number> =>
      (
        await call(
          AGENT,
          await principalSeal("agent", "full", false, on),
          "POST",
          "/session/usage",
          {
            session,
            turns: [
              {
                turn: "t-old",
                state: "idle",
                at: 1,
                usage: [
                  {
                    model: "claude-opus-5-5",
                    input: 0,
                    output: 10,
                    cacheCreation: 0,
                    cacheRead: 0,
                  },
                ],
              },
            ],
          },
        )
      ).status;
    // Another session's token never reports for a session still going.
    expect(await fromSession("later", "old")).toBe(403);
    // Its usage, by id and in the list.
    const byId = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/old",
      null,
    );
    expect(field(byId.body, "usage")).toMatchObject({
      activity: "idle",
      models: [
        { model: "claude-opus-5-5", uncached: 0, cached: 0, output: 10 },
      ],
    });
    const listed = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(listed.body, "sessions")).toMatchObject([
      { id: "old", usage: { activity: "idle" }, renewedBy: null },
    ]);
    expect((await report("nope")).status).toBe(404);
    await inAccount(AGENT, (c) => {
      SessionSql.move(c.sql, { accountId: AGENT, id: "old" }, "ended", 1, {
        why: "stopped",
      });
    });
    // Ended, it still takes what it used and couldn't report before: the same turn counts once.
    const counted = () => inAccount(AGENT, (c) => Money.stateOf(c).spent);
    expect(await counted()).toBe(200);
    expect((await report("old")).status).toBe(200);
    expect(await counted()).toBe(200);
    // A later session's own token reports it late too.
    expect(await fromSession("later", "old")).toBe(200);
    // Its last word was "working", but it has ended: it isn't working (sh-sysdog's break-it run).
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "UPDATE Session SET activity = 'working', activitySince = 0 WHERE accountId = ? AND id = ?",
        AGENT,
        "old",
      );
    });
    const ended = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/old",
      null,
    );
    expect(field(ended.body, "usage")).toMatchObject({ activity: "idle" });
    await inAccount(AGENT, (c) => {
      for (let i = 0; i < Session.KEEP_SESSIONS; i++)
        endedSession(c, "kept-" + String(i), 10 + i);
    });
    const before = await inAccount(AGENT, Money.stateOf);
    await started();
    const after = await inAccount(AGENT, (c) => ({
      session: SessionSql.select(c.sql, { accountId: AGENT, id: "old" }),
      budget: Money.stateOf(c),
      kept: SessionSql.select(c.sql, { accountId: AGENT, id: "kept-0" }),
    }));
    expect(after.session).toBeUndefined();
    expect(after.budget).toEqual(before);
    expect(after.kept).toBeDefined();
    // Pruned, it's no session at all.
    expect((await report("old")).status).toBe(404);
  });
});

// ---- The queue consumers

interface Outcome {
  readonly acked: boolean;
  readonly retried: number | null;
}

/** A batch of one message each, recording what the consumer did with each. */
function batchOf(
  queue: string,
  bodies: readonly { body: unknown; attempts: number }[],
): { batch: MessageBatch<unknown>; outcomes: Outcome[] } {
  const outcomes: Outcome[] = bodies.map(() => ({
    acked: false,
    retried: null,
  }));
  const messages: Message<unknown>[] = bodies.map((b, i) => ({
    id: "m" + String(i),
    timestamp: new Date(),
    body: b.body,
    attempts: b.attempts,
    ack: () => {
      outcomes[i] = { acked: true, retried: null };
    },
    retry: (options) => {
      outcomes[i] = { acked: false, retried: options?.delaySeconds ?? 0 };
    },
  }));
  return {
    batch: {
      queue,
      messages,
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => undefined,
      ackAll: () => undefined,
    },
    outcomes,
  };
}

const workerEnv = (): Env => env;

describe("the queue consumers", () => {
  it("githost-wake: wakes an asleep session on its runner, hears a took, acks the unreadable", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const wake: Inbound.WakeMessage = {
      kind: "wake",
      agentId: AGENT,
      authors: [ACCOUNTS.person],
      reasons: ["mention"],
      at: Date.now(),
    };
    const { batch, outcomes } = batchOf("githost-wake", [
      { body: wake, attempts: 1 },
      { body: { kind: "wake" }, attempts: 1 },
      { body: { kind: "took", agentId: AGENT, at: Date.now() }, attempts: 1 },
    ]);
    await SessionQueue.consumeWakes(workerEnv(), batch);
    expect(outcomes).toEqual([
      { acked: true, retried: null },
      { acked: true, retried: null },
      { acked: true, retried: null },
    ]);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "wake", session: id, agent: { login: "mona/scout" } },
    });
  });

  it("githost-wake: wakes it for a stranger, and reads a message with fields besides its own", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const { batch, outcomes } = batchOf("githost-wake", [
      {
        body: {
          kind: "wake",
          agentId: AGENT,
          authors: [ACCOUNTS.stranger],
          writers: [ACCOUNTS.person],
          reasons: ["mention"],
          at: Date.now(),
        },
        attempts: 1,
      },
    ]);
    await SessionQueue.consumeWakes(workerEnv(), batch);
    expect(outcomes).toEqual([{ acked: true, retried: null }]);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "wake", session: id },
    });
    expect(await newest()).toMatchObject({ wokenBy: ACCOUNTS.stranger });
  });

  it("retries what may pass (a throttle too) after 2, 10, then 30 s; acks a refusal that will answer the same", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const wake: Inbound.WakeMessage = {
      kind: "wake",
      agentId: AGENT,
      authors: [ACCOUNTS.person],
      reasons: ["mention"],
      at: Date.now(),
    };
    for (const [attempts, delay] of [
      [1, 2],
      [2, 10],
      [3, 30],
      [7, 30],
    ] as const) {
      await nextEnqueue("down");
      const { batch, outcomes } = batchOf("githost-wake", [
        { body: wake, attempts },
      ]);
      await SessionQueue.consumeWakes(workerEnv(), batch);
      expect(outcomes).toEqual([{ acked: false, retried: delay }]);
    }
    // A throttle or a timeout may pass later: retried, not acked.
    for (const status of [429, 408]) {
      await nextEnqueue({ status });
      const throttled = batchOf("githost-wake", [{ body: wake, attempts: 1 }]);
      await SessionQueue.consumeWakes(workerEnv(), throttled.batch);
      expect(throttled.outcomes, String(status)).toEqual([
        { acked: false, retried: 2 },
      ]);
    }
    // Another 4xx answers the same next time: acked.
    await nextEnqueue({ status: 422 });
    const invalid = batchOf("githost-wake", [{ body: wake, attempts: 1 }]);
    await SessionQueue.consumeWakes(workerEnv(), invalid.batch);
    expect(invalid.outcomes).toEqual([{ acked: true, retried: null }]);
    // A runner that refuses is a skip, acked.
    await nextEnqueue({ refuse: "sessions-full" });
    const refused = batchOf("githost-wake", [{ body: wake, attempts: 1 }]);
    await SessionQueue.consumeWakes(workerEnv(), refused.batch);
    expect(refused.outcomes).toEqual([{ acked: true, retried: null }]);
    // An agent with no Account answers 404: acked.
    const gone = batchOf("githost-session-moved", [
      {
        body: { ...moveOf(id, 2, "running"), agentId: 2 ** 40 + 99 },
        attempts: 1,
      },
      { body: moveOf(id, 2, "running"), attempts: 1 },
    ]);
    await SessionQueue.consumeSessionMoves(workerEnv(), gone.batch);
    expect(gone.outcomes).toEqual([
      { acked: true, retried: null },
      { acked: true, retried: null },
    ]);
    expect(await newest()).toMatchObject({ state: "running" });
  });
});

// ---- Each route's calls, counted at the bindings, against its row's `subrequests`.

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

/** A bearer's seal, opened as the edge opens it. */
async function open(bearer: string) {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", {
      headers: { Authorization: "Bearer " + bearer },
    }),
    { keys, self: "auth" },
  );
  if (opened === undefined) throw new Error("the seal didn't open");
  return opened;
}

/** Run an op at the agent as `bearer`, every call it makes to a Domain counted. */
async function counted(
  bearer: string,
  run: (access: Account.ContextAccess) => unknown,
): Promise<string[]> {
  const calls: string[] = [];
  const caller = await callerOf(bearer);
  await inAccount(AGENT, async (context) => {
    const countedEnv: Env = {
      ...context.env,
      AccountDomain: counting(context.env.AccountDomain, calls),
      TenantDomain: counting(context.env.TenantDomain, calls),
      InboxDomain: counting(context.env.InboxDomain, calls),
      RepoDomain: counting(context.env.RepoDomain, calls),
      RunnerQueueDomain: counting(context.env.RunnerQueueDomain, calls),
      KeysDomain: counting(context.env.KeysDomain, calls),
    };
    await run({
      context: { ...context, env: countedEnv },
      caller,
      rid: "test",
    });
  });
  return calls;
}

/** `owner/site` in the directory, and how its Repo says transcripts are kept. */
const SITE = 900;
async function site(
  how: { days: number | null; error?: string; owner?: number } | "down",
): Promise<string> {
  const ownerId = (how === "down" ? undefined : how.owner) ?? ACCOUNTS.person;
  const owner = await env.directory
    .prepare("SELECT login FROM accounts WHERE id = ?")
    .bind(ownerId)
    .first<{ login: string }>();
  await env.directory
    .prepare(
      "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
        "VALUES (?, ?, 'site', 'site', 0, 'ready', 0) RETURNING id",
    )
    .bind(SITE, ownerId)
    .all();
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(SITE)),
    async (_instance, state) => {
      await state.storage.deleteAll();
      if (how === "down") await state.storage.put("down", true);
      else {
        if (how.days !== null)
          await state.storage.put("transcriptDays", how.days);
        if (how.error !== undefined)
          await state.storage.put("configError", how.error);
      }
    },
  );
  return (owner?.login ?? "") + "/site";
}

describe("how a session's transcript is kept", () => {
  const keptOf = (session: string): Promise<number | null | undefined> =>
    inAccount(
      AGENT,
      (c) =>
        TranscriptSql.select(c.sql, { accountId: AGENT, session })?.keepDays,
    );
  const appendAs = async (session: string): Promise<unknown> =>
    await inAccount(AGENT, async (context) => {
      const opened = await open(await runnerSeal("r1", "person"));
      return await TranscriptOps.appendTranscript(
        { context, caller: { kind: "claims", opened }, rid: "test" },
        session,
        new URLSearchParams({ start: "0" }),
        new TextEncoder().encode("{}\n").buffer,
        Date.now(),
      );
    });

  it("off in the goal's repository: the job says so, and nothing is taken, even after it ends", async () => {
    await world();
    const repo = await site({ days: 0 });
    const id = await started({ goal: { repo, number: 7 } });
    expect(field((await jobs()).at(-1), "spec", "transcripts")).toBe(false);
    expect(await appendAs(id)).toEqual({ refused: "closed" });
    await move(moveOf(id, 1, "ended"));
    await inAccount(AGENT, async (c) => {
      const mark = TranscriptSql.selectRetention(c.sql, AGENT);
      if (mark !== undefined)
        await TranscriptOps.retain(c, mark.generation, Date.now() + 1000);
    });
    expect(await appendAs(id)).toEqual({ refused: "closed" });
  });

  it("its days, its default, or a repository that doesn't exist", async () => {
    await world();
    const repo = await site({ days: 7 });
    const id = await started({ goal: { repo, number: 7 } });
    expect(await keptOf(id)).toBe(7);
    expect(field((await jobs()).at(-1), "spec", "transcripts")).toBeUndefined();
    expect(await appendAs(id)).toEqual({ bytes: 3, final: false });
    expect(await keptOf(id)).toBe(7);
    await world();
    await site({ days: null });
    expect(await keptOf(await started({ goal: { repo, number: 7 } }))).toBe(
      undefined,
    );
    await world();
    expect(await keptOf(await started())).toBe(undefined);
    // Three worlds, each start's queue run: longer than the default under the whole suite.
  }, 15_000);

  it("a renewed session without a new goal keeps its setting", async () => {
    await world();
    const repo = await site({ days: 0 });
    const id = await started({ goal: { repo, number: 7 } });
    await move(moveOf(id, 1, "running"));
    const next = await started({ fresh: true, goal: null });
    expect(await keptOf(next)).toBe(0);
    expect(field((await jobs()).at(-1), "spec", "transcripts")).toBe(false);
  });

  it("a resumed conversation that kept none still keeps none, whatever its new goal's repository says", async () => {
    await world();
    const repo = await site({ days: 0 });
    const id = await started({ goal: { repo, number: 7 } });
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    await site({ days: 30 });
    const next = await started({ resume: true, goal: { repo, number: 8 } });
    expect(field((await jobs()).at(-1), "spec", "resumes")).toBe(id);
    expect(await keptOf(next)).toBe(0);
  });

  it("only the agent's owner's repository decides: another's that says off changes nothing", async () => {
    await world();
    const repo = await site({ days: 0, owner: ACCOUNTS.admin });
    const id = await started({ goal: { repo, number: 7 } });
    expect(field((await jobs()).at(-1), "spec", "transcripts")).toBeUndefined();
    expect(await appendAs(id)).toEqual({ bytes: 3, final: false });
  });

  it("a config that doesn't parse refuses the start, naming the line", async () => {
    await world();
    const repo = await site({ days: null, error: "line 2: an empty value" });
    const answer = await start({ goal: { repo, number: 7 } });
    expect(answer.status).toBe(422);
    expect(text(answer.body, "message")).toContain("line 2: an empty value");
    expect(await jobs()).toEqual([]);
  });

  it("a repository that doesn't answer refuses the start, and nothing is recorded", async () => {
    await world();
    const repo = await site("down");
    const answer = await start({ goal: { repo, number: 7 } });
    expect(answer.status).toBe(503);
    expect(await jobs()).toEqual([]);
    expect(
      await inAccount(AGENT, (c) => SessionSql.selectLive(c.sql, AGENT)),
    ).toBeUndefined();
  });
});

describe("each route's calls, within its row", () => {
  it("a site administrator in the chain, no longer a member: the owner's Tenant, its own Account's check, then the owner's pick, the home and the runner", async () => {
    await world();
    // The worst a guard asks: the chain's membership (1), then the administrator's check (1).
    await setChain("agent", ["admin"]);
    await allowOnLaptop(ACCOUNTS.admin);
    const repo = await site({ days: null });
    const admin = await seal("admin");
    const self = "a" + String(ACCOUNTS.admin);
    const owner = "a" + String(ACCOUNTS.person);
    const runner = "rr1";
    const home = "t" + String(ACCOUNTS.person);
    let id = "";
    const runs: readonly [
      string,
      (a: Account.ContextAccess) => Promise<unknown>,
      readonly string[],
    ][] = [
      [
        "POST /session",
        async (a) => {
          const goal = { repo, number: 7 };
          const role = { role: "lead", program: "mona/program" };
          id = (
            await SessionOps.startSession(
              a,
              startBody({ goal, role }),
              Date.now(),
            )
          ).id;
        },
        // The goal's repository and the role's program: each its id from the directory (not a
        // Domain's call), then its Repo (the program's only asked whether the guide may be read).
        // Its runner hears from its queue.
        [home, self, "r" + String(SITE), "r" + String(PROGRAM), owner],
      ],
      [
        "PUT /session/goal",
        async (a) => {
          await SessionOps.setGoal(
            a,
            { goal: null, message: "go" },
            Date.now(),
          );
        },
        [home, self, runner],
      ],
      [
        "PUT /session/role",
        async (a) => {
          await SessionOps.setRole(
            a,
            { role: { role: "lead", program: "mona/program" } },
            Date.now(),
          );
        },
        // Whether it may be read; the read, and an asleep session's wake, are its queue's.
        [home, self, "r" + String(PROGRAM)],
      ],
      [
        "POST /session/wake",
        (a) => SessionOps.wakeSession(a, Date.now()),
        [home, self, runner],
      ],
      [
        "DELETE /session",
        (a) => SessionOps.endSession(a, Date.now()),
        [home, self, home, runner],
      ],
      [
        "PUT /stop",
        async (a) => {
          await SessionOps.stopAgent(a, { now: Date.now(), why: "" });
        },
        [home, self, home, runner],
      ],
      [
        "DELETE /stop",
        (a) => SessionOps.liftStop(a, Date.now()),
        [home, self, home],
      ],
    ];
    for (const [key, run, expected] of runs) {
      if (key === "PUT /session/goal") await move(moveOf(id, 1, "asleep"));
      const calls = await counted(admin, run);
      expect(calls, key).toEqual(expected);
      // Not made here: the directory's (D1), an agent with no budget of its own asking its chain
      // again for the budget above (at most 7, counted in spend.test.ts), and an agent recasting
      // reading its own grant (1, #236): a deputy agent's worst is its check (2), that, and the guide's.
      const d1 =
        {
          "POST /session": 2 + 7,
          "POST /session/wake": 7,
          "PUT /session/role": 1 + 1,
        }[key] ?? 0;
      expect(calls.length + d1, key).toBe(ceiling(key));
    }
  });

  it("the consumers' and the readers' routes: at most the Inbox's asleep", async () => {
    await world();
    const id = await started();
    const service = (purpose: string): Promise<string> =>
      serviceSeal("auth", purpose, { for: AGENT });
    const person = await seal("person");
    const runs: readonly [
      string,
      string,
      (a: Account.ContextAccess) => unknown,
    ][] = [
      [
        "POST /session/moved",
        await service("runner-queue/moved"),
        (a) => SessionOps.sessionMoved(a, moveOf(id, 1, "asleep"), Date.now()),
      ],
      [
        "POST /session/wake-check",
        await service("inbox/wake"),
        (a) =>
          SessionOps.wakeCheck(
            a,
            {
              authors: [ACCOUNTS.person],
              at: Date.now(),
            },
            Date.now(),
          ),
      ],
      [
        "POST /session/covered",
        await service("inbox/wake"),
        (a) => SessionOps.covered(a),
      ],
      [
        "POST /session/heard",
        await service("inbox/wake"),
        (a) => SessionOps.sessionHeard(a, { at: Date.now() }),
      ],
      ["GET /session", person, (a) => SessionOps.getSession(a)],
      [
        "GET /session/list",
        person,
        (a) => SessionOps.listSessions(a, new URLSearchParams()),
      ],
      [
        "GET /session/token",
        await runnerSeal("r1", "person"),
        (a) => SessionOps.sessionToken(a, id, Date.now()),
      ],
      [
        "POST /session/undo",
        await service("session"),
        (a) =>
          SessionOps.undoStart(a, { session: "none", why: "" }, Date.now()),
      ],
    ];
    for (const [key, bearer, run] of runs) {
      const calls = await counted(bearer, run);
      expect(calls, key).toEqual(
        key === "POST /session/moved" ? ["i" + String(AGENT)] : [],
      );
      expect(calls.length, key).toBeLessThanOrEqual(ceiling(key));
    }
    // A move that isn't to asleep, or not newer, calls nothing.
    const moved = await counted(await service("runner-queue/moved"), (a) =>
      SessionOps.sessionMoved(a, moveOf(id, 1, "running"), Date.now()),
    );
    expect(moved).toEqual([]);
  });
});

describe("an agent's machine (program#394)", () => {
  const open = async (
    as: FixtureAccount | "agent",
    path = "/machine/ls?path=",
  ): Promise<{ status: number; type: unknown }> => {
    const answer = await call(AGENT, await seal(as), "GET", path, null).catch(
      () => ({ status: 0, body: null }),
    );
    return { status: answer.status, type: field(answer.body, "type") };
  };

  it("opens only for a person who may steer it, only while it runs, and records each arrival", async () => {
    await world();
    const id = await started();
    // Not running yet: no machine to open.
    expect(await open("person")).toMatchObject({
      status: 409,
      type: "not-running",
    });
    await move(moveOf(id, 1, "running"));
    // Nobody else's, and never the agent's own.
    expect((await open("stranger")).status).toBe(404);
    expect((await open("agent")).status).toBe(404);
    // Its person: carried to the runner's queue (the test's stand-in answers 204), its answer as it came.
    expect((await open("person")).status).toBe(204);
    const acts = await inAccount(AGENT, (c) =>
      AuditSql.selectAfter(c.sql, 0, 50)
        .map((r) => r.entry)
        .filter((e) => e.what === "machine"),
    );
    expect(
      acts.map((e) => [e.who?.id, e.after?.["op"], e.after?.["session"]]),
    ).toEqual([[ACCOUNTS.person, "open", id]]);
    // A file read to show it isn't recorded; nor is a path, ever.
    await open("person", "/machine/file?path=notes%2Fsecret.md");
    const after = await inAccount(AGENT, (c) =>
      AuditSql.selectAfter(c.sql, 0, 50).filter(
        (r) => r.entry.what === "machine",
      ),
    );
    expect(after).toHaveLength(1);
    expect(JSON.stringify(after)).not.toContain("secret");
  });

  it("carries a file's digest from the page to the runner's queue, so the door can check the bytes", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const digest = "sha-256=:EUvRUfj7DFhkLSFw2krn18V5dyYKwsyJBTBsq2sqyrw=:";
    const res = await SessionClient.machine(
      { AccountDomain: env.AccountDomain, token: await seal("person") },
      { accountId: AGENT },
      "file",
      new Request("https://web/-/machine/file?path=x", {
        method: "PUT",
        body: "234",
        headers: { "content-digest": digest },
      }),
    );
    expect(res.status).toBe(204);
    const put = (await sentTo(env.RunnerQueueDomain, "rr1")).filter((s) =>
      s.path.startsWith("/machine/file"),
    );
    expect(put.map((s) => [s.method, s.body, s.digest])).toEqual([
      ["PUT", "234", digest],
    ]);
  });

  it("opens for a person in its chain, never a site administrator; on someone's Claude login, only for them", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await setChain("agent", ["stranger"]);
    await setMembers("person", [], ["stranger"]);
    // A site administrator may steer it, but never reaches in (rev-auth): its work and its keys are its person's.
    expect((await open("admin")).status).toBe(404);
    expect((await open("stranger")).status).toBe(204);
    // Who it's by is the Account's word alone: a caller naming someone else is carried as themselves, so a
    // machine holding that person's secrets refuses them (the engine's mayOpenHolding).
    const claimed = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/machine/ls?path=", {
      headers: {
        Authorization: "Bearer " + (await seal("stranger")),
        "x-githost-by": String(ACCOUNTS.person),
      },
    });
    expect(claimed.status).toBe(204);
    const machineCalls = (await sentTo(env.RunnerQueueDomain, "rr1")).filter(
      (s) => s.path.startsWith("/machine/"),
    );
    expect(machineCalls.map((s) => s.by)).toEqual([
      String(ACCOUNTS.stranger),
      String(ACCOUNTS.stranger),
    ]);
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      SessionSql.setRemoteControl(state.storage.sql, AGENT, {
        by: ACCOUNTS.person,
        at: Date.now(),
      });
    });
    // On the person's login: its chain may steer it, but only the person opens it.
    expect(await open("stranger")).toMatchObject({
      status: 403,
      type: "machine-login-person-only",
    });
    expect((await open("person")).status).toBe(204);
  });

  it("carries gh's tunnel on its connect token alone, for the person it names, as that person", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await setChain("agent", ["stranger"]);
    await setMembers("person", [], ["stranger"]);
    const relay = async (
      token: string,
      claim?: string,
    ): Promise<{ status: number; type: unknown }> => {
      const res = await stubOf("agent").fetch("https://auth/codespace/relay", {
        headers: {
          Authorization:
            "Bearer " +
            (claim ??
              (await serviceSeal("web", "tunnel", { anonymous: true }))),
          "x-githost-tunnel": token,
        },
      });
      const text = await res.text();
      const body: unknown = text === "" ? null : JSON.parse(text);
      return { status: res.status, type: field(body, "type") };
    };
    const tokenFor = async (
      by: number,
      purpose: "connect" | "ports" = "connect",
      agentId = AGENT,
    ): Promise<string> =>
      (
        await mintTunnelToken(
          env.SERVICE_KEYS,
          { purpose, agentId, by },
          Date.now(),
        )
      ).token;
    // Only web's claim for this route, and only a connect token for this agent: anything else, not found.
    expect(
      (await relay(await tokenFor(ACCOUNTS.person), await seal("person")))
        .status,
    ).toBe(403);
    expect((await relay("ght1.x.y")).status).toBe(404);
    expect((await relay(await tokenFor(ACCOUNTS.person, "ports"))).status).toBe(
      404,
    );
    expect(
      (await relay(await tokenFor(ACCOUNTS.person, "connect", AGENT + 1)))
        .status,
    ).toBe(404);
    // Someone the machine rule refuses now, whatever their token says: a site administrator.
    expect((await relay(await tokenFor(ACCOUNTS.admin))).status).toBe(404);
    // Its person, and a person of its chain: carried as themselves, and recorded as a shell by them.
    expect((await relay(await tokenFor(ACCOUNTS.person))).status).toBe(204);
    expect((await relay(await tokenFor(ACCOUNTS.stranger))).status).toBe(204);
    const sent = (await sentTo(env.RunnerQueueDomain, "rr1")).filter((s) =>
      s.path.startsWith("/machine/"),
    );
    expect(sent.map((s) => [s.path, s.by])).toEqual([
      ["/machine/tunnel", String(ACCOUNTS.person)],
      ["/machine/tunnel", String(ACCOUNTS.stranger)],
    ]);
    // On the person's login, the chain's tokens stop opening it.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      SessionSql.setRemoteControl(state.storage.sql, AGENT, {
        by: ACCOUNTS.person,
        at: Date.now(),
      });
    });
    expect(await relay(await tokenFor(ACCOUNTS.stranger))).toMatchObject({
      status: 403,
      type: "machine-login-person-only",
    });
    // And the page's door never carries a tunnel.
    expect((await open("person", "/machine/tunnel")).status).toBe(404);
  });

  it("wakes an asleep agent's machine for a visit, never the agent: an open job, and nothing for one running", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const before = (await jobs()).length;
    const wake = async (as: FixtureAccount): Promise<number> =>
      (await call(AGENT, await seal(as), "POST", "/machine/wake", null)).status;
    // Running: its machine is up already.
    expect(await wake("person")).toBe(202);
    expect(await jobs()).toHaveLength(before);
    await move(moveOf(id, 2, "asleep"));
    expect(await wake("stranger")).toBe(404);
    expect(await wake("admin")).toBe(404);
    expect(await wake("person")).toBe(202);
    const sent = await jobs();
    expect(sent).toHaveLength(before + 1);
    expect(sent.at(-1)).toMatchObject({
      spec: { kind: "open", session: id, by: "mona" },
    });
    // Asleep, its machine may be up for a visit: the door answers whether it is.
    expect((await open("person")).status).toBe(204);
  });
});

describe("a session on a person's own machine, beside the runners' (its plugin began it)", () => {
  const begin = async (): Promise<string> => {
    const r = await call(
      AGENT,
      await seal("agent"),
      "POST",
      "/session/machine",
      {
        nativeId: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
        machine: { id: "0b5e2a4c-6f1d", name: "Studio" },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return text(r.body, "session");
  };
  const leave = async (session: string, how: "ended" | "away") => {
    const r = await call(
      AGENT,
      await seal("agent"),
      "POST",
      "/session/machine/end",
      { session, how },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(204);
  };
  const stop = async () => {
    const r = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(204);
  };
  const plain = { why: null, detail: null };

  it("tells its home it started, came back and ended, and not its plain sleep", async () => {
    await world();
    const id = await begin();
    // The same conversation again, still running: nothing happened.
    expect(await begin()).toBe(id);
    expect(await startMoments()).toEqual([{ moment: "started", ...plain }]);
    await leave(id, "away");
    expect(await begin()).toBe(id);
    await leave(id, "ended");
    expect(await startMoments()).toEqual([
      { moment: "started", ...plain },
      { moment: "resumed", ...plain },
      { moment: "ended", ...plain },
    ]);
  });

  it("sleeps once nothing has listened for a while, and runs again when something does", async () => {
    await world();
    const id = await begin();
    const heard = async (body: unknown) => {
      const r = await call(
        AGENT,
        await serviceSeal("auth", "inbox/wake", { for: AGENT }),
        "POST",
        "/session/heard",
        body,
      );
      expect(r.status, JSON.stringify(r.body)).toBe(204);
    };
    const t = Date.now();
    // Said of before it began: it's about the session before.
    await heard({ at: t - 60_000, gone: true });
    expect(await newest()).toMatchObject({ id, state: "running" });
    // A take after the silence wins, whichever arrives first.
    await heard({ at: t + 2_000 });
    await heard({ at: t + 1_000, gone: true });
    expect(await newest()).toMatchObject({ id, state: "running" });
    await heard({ at: t + 3_000, gone: true });
    expect(await newest()).toMatchObject({ id, state: "asleep" });
    await heard({ at: Date.now() + 4_000 });
    expect(await newest()).toMatchObject({ id, state: "running" });
    // A machine napping and back is nobody's act: only the start is on the timeline.
    expect((await startMoments()).map((m) => field(m, "moment"))).toEqual([
      "started",
    ]);
  });

  it("a runner's session is its runner's to say: silence changes nothing", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const r = await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at: Date.now() + 1_000, gone: true },
    );
    expect(r.status).toBe(204);
    expect(await newest()).toMatchObject({ id, state: "running" });
  });

  it("isn't renewed from githost: it's refused in words, and goes on", async () => {
    await world();
    const id = await begin();
    expect(await start({ fresh: true })).toMatchObject({
      status: 422,
      body: { type: "on-machine" },
    });
    expect(await newest()).toMatchObject({ id, state: "running" });
    expect(await jobs()).toEqual([]);
  });

  it("running, refuses a start; left asleep, gives way to one", async () => {
    await world();
    const id = await begin();
    expect((await start()).status).toBe(409);
    await leave(id, "away");
    const next = await started();
    expect(await newest()).toMatchObject({ id: next, runner: "r1" });
    const read = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + id,
      null,
    );
    expect(read.body).toMatchObject({ state: "ended", endedWhy: "renewed" });
    // The start delivered what waited, so its home has been told.
    const told = (
      await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
    ).flatMap((sent) => {
      const events = field(sent.body, "events");
      return Array.isArray(events) ? (events as readonly unknown[]) : [];
    });
    expect(told).toContainEqual(
      having({
        type: "account/session",
        session: id,
        moment: "ended",
        why: "renewed",
      }),
    );
  });

  it("stopped, isn't what a start resumes; the goal and the folder stay those of the runner's session before it", async () => {
    await world();
    const goal = { repo: "mona/site", number: 9 };
    const first = await started({ goal });
    await move(moveOf(first, 1, "running"));
    await stop();
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    await begin();
    await stop();
    expect((await startMoments()).at(-1)).toMatchObject({
      moment: "ended",
      why: "stopped",
    });

    const removed = await call(AGENT, await seal("person"), "POST", "/remove", {
      path: "program/.git",
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(202);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "remove", session: first },
    });

    const again = await start({ resume: true, goal: null });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ resumes: first, runner: "r1", goal });
  });

  it("keeps the goal across it for a plain start too", async () => {
    await world();
    const goal = { repo: "mona/site", number: 9 };
    const first = await started({ goal });
    await move(moveOf(first, 1, "running"));
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    await leave(await begin(), "ended");
    await started({ goal: null });
    expect(await newest()).toMatchObject({ goal });
  });

  it("ends revoked when its agent is, with no job sent to a runner", async () => {
    await world();
    const id = await begin();
    const revoked = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/revoke",
      null,
    );
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    await inAccount(AGENT, async (c) => {
      await SessionOps.tellStop(c, { session: id, by: "mona" });
      expect(SessionSql.select(c.sql, { accountId: AGENT, id })).toMatchObject({
        state: "ended",
        endedWhy: "revoked",
      });
    });
    expect((await startMoments()).at(-1)).toMatchObject({
      moment: "ended",
      why: "revoked",
    });
    expect(await jobs()).toEqual([]);
  });
});

/** A failed turn's raw words as older code kept them, and the cause each becomes. */
const RAW_CAUSES: readonly (readonly [string, string])[] = [
  [
    "API Error: 400 This agent's budget is spent, so the call wasn't made: whoever is above it can raise it",
    "this agent's budget is spent, so the call wasn't made: whoever is above it can raise it",
  ],
  [
    "You've hit your weekly limit · resets 2am (UTC)",
    "Claude's usage limit was reached",
  ],
  ["5-hour limit reached", "Claude's usage limit was reached"],
  ["API Error: 401 tgraw key", "Claude refused its sign-in"],
  ["API Error: 429 tgraw", "Claude was busy and asked it to wait"],
  ["API Error: 529 tgraw", "Claude was unavailable (529)"],
  [
    "API Error: 400 tgraw too long: 210000 > 200000",
    "Claude's API refused the turn (400)",
  ],
  ["context limit reached tgraw", "Claude's API refused the turn"],
  ["You've hit your context limit tgraw", "Claude's API refused the turn"],
  ["tgraw words nobody can place", "Claude's API refused the turn"],
  // Said by githostd already: as it is.
  ["Claude was unavailable (503)", "Claude was unavailable (503)"],
  [
    "Claude's API refused the turn (413)",
    "Claude's API refused the turn (413)",
  ],
  ["Claude's usage limit was reached", "Claude's usage limit was reached"],
  [
    "It has no working sign-in for the model.",
    "It has no working sign-in for the model.",
  ],
  [
    "The model refused its last turn, and would refuse it again.",
    "The model refused its last turn, and would refuse it again.",
  ],
  // Shapes nobody expected: every one still ends as a cause, with none of its own words.
  ["", "Claude's API refused the turn"],
  ["API Error: tgraw then API Error: 500", "Claude's API refused the turn"],
  ["API Error: 40", "Claude's API refused the turn"],
  ["api error: 500 tgraw", "Claude's API refused the turn"],
  [
    "tgraw 429\nAPI Error: 503\n{'a': \"%_*[0-9]\"} é🙂",
    "Claude was unavailable (503)",
  ],
  ["Claude was unavailable (503) tgraw", "Claude's API refused the turn"],
  ["tgraw ".repeat(5000), "Claude's API refused the turn"],
];
const GAVE_UP =
  "still on its owner's Claude usage limit after 24 waits in a row, so it isn't woken again until someone does";

describe("the migration of failed turns' raw words (session-causes 0001)", () => {
  it("turns each into its cause and leaves every other row and column as it was", async () => {
    const rows = await runInDurableObject(
      stubOf("person"),
      (_instance: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        const turn = "failed: its last turn failed: ";
        const others: readonly (readonly [string, string])[] = [
          [
            "failed: " + GAVE_UP + " (its last turn failed: tgraw)",
            "failed: " + GAVE_UP,
          ],
          ["failed: " + GAVE_UP, "failed: " + GAVE_UP],
          [
            "failed: every container is in use",
            "failed: every container is in use",
          ],
          ["stopped", "stopped"],
          [
            "failed: its last turn failed:tgraw",
            turn + "Claude's API refused the turn",
          ],
          ["", ""],
          [
            "renewed; its last turn failed: kept",
            "renewed; its last turn failed: kept",
          ],
        ];
        const cases = [
          ...RAW_CAUSES.map(
            ([raw, cause]) => [turn + raw, turn + cause] as const,
          ),
          ...others,
        ];
        // An account each: only one session of an agent's is live.
        cases.forEach(([raw], i) => {
          for (const [id, state] of [
            ["asleep", "asleep"],
            ["ended", "ended"],
          ] as const)
            sql.exec(
              "INSERT INTO Session (accountId, id, runner, runnerOwnerId, harness, state, since, " +
                "startedAt, startedBy, goalSetAt, goalSetBy, goalVersion, lastMoveSeq, wakeRefused, endedWhy) " +
                "VALUES (?, ?, 'r', 1, 'h', ?, 7, 5, 1, 5, 1, 0, 3, ?, ?)",
              900_000 + i,
              id,
              state,
              state === "asleep" ? raw : null,
              state === "ended" ? raw : null,
            );
        });
        const read = () =>
          sql
            .exec<Record<string, SqlStorageValue>>(
              "SELECT * FROM Session WHERE accountId >= 900000 ORDER BY accountId, id",
            )
            .toArray();
        const before = read();
        sql.exec(FAILED_CAUSES);
        const once = read();
        sql.exec(FAILED_CAUSES);
        return { cases, before, once, twice: read() };
      },
    );
    // Only a wake's refusal carries the limit it gave up on.
    const want = rows.before.map((r, i) => {
      const [raw, cause] = rows.cases[Math.floor(i / 2)] ?? ["", ""];
      return r["id"] === "asleep"
        ? { ...r, wakeRefused: cause }
        : { ...r, endedWhy: raw.includes(" (its last") ? raw : cause };
    });
    expect(rows.once).toEqual(want);
    expect(rows.twice).toEqual(rows.once);
  });
});
