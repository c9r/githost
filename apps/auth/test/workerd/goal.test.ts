// An agent's goal at its own object: set with no session and by whom, followed by its live session and
// the next start, claimed by the agent and called by whoever set it or someone above them; a call
// overruled only from above; a goal called done not taken up again; and each act's rows.
import type { Principal } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, inject, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import type * as Goal from "../../src/goal/goal.ts";
import * as GoalOps from "../../src/goal/goal-ops.ts";
import * as GoalSql from "../../src/goal/goal-sql.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Who } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  sentTo,
  storeRunner,
  stubOf,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
/** An agent of the person's, above AGENT in its chain where a test puts it there. */
const LEAD = 2 ** 40 + 77;
type As = Who | "lead";

/** A caller's seal: one of the world's, or the lead's. */
async function sealOf(as: As): Promise<string> {
  if (as !== "lead") return await principalSeal(as, "session");
  const sub: Principal = {
    kind: "agent",
    id: LEAD,
    login: "mona/lead",
    owner: ACCOUNTS.person,
    chain: [ACCOUNTS.person],
    grantVersion: 0,
    token: null,
    credential: { kind: "session" },
    session: null,
  };
  const key = await importSigningKey(inject("rings").principal, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(key, {
    sub,
    aud: ["auth"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}
const WORDS: Goal.Words = {
  sentence: "Keep main green",
  body: "Every red is yours until it's green.",
  issue: null,
};

async function call(
  as: As,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await sealOf(as)),
      "Content-Type": "application/json",
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

async function inAgent<T>(run: (c: Account.Context) => T): Promise<T> {
  return await runInDurableObject(stubOf("agent"), (instance) => {
    if (!(instance instanceof AccountDomain) || instance.context === undefined)
      throw new Error("no context");
    return run(instance.context);
  });
}

const set = (goal: Goal.Words | null = WORDS, as: As = "person") =>
  call(as, "PUT", "/goal", { goal });
const claim = (evidence: readonly Goal.Evidence[] = []) =>
  call("agent", "POST", "/goal/claim", { evidence });
const judge = (verdict: Goal.Verdict, as: As = "person", more: object = {}) =>
  call(as, "POST", "/goal/calls", { verdict, reason: "Because.", ...more });

const start = async (goal: unknown): Promise<void> => {
  const answer = await call("person", "POST", "/session", {
    runner: null,
    goal,
    message: null,
    role: null,
    fresh: false,
    resume: false,
  });
  expect(answer.status, JSON.stringify(answer.body)).toBe(202);
  await runDurableObjectAlarm(stubOf("agent"));
};
const turn = (nudged: Goal.TurnBody["nudged"], as: As = "agent") =>
  call(as, "POST", "/goal/turn", { nudged });
const rest = (more: object, as: As = "agent") =>
  call(as, "POST", "/goal/rest", { version: 1, as: "idle", ...more });
const goalState = () => inAgent((c) => GoalSql.select(c.sql, AGENT)?.state);
const lastRest = () =>
  inAgent((c) => {
    const session = SessionSql.selectLive(c.sql, AGENT);
    return session === undefined ? null : GoalSql.selectRest(c.sql, session);
  });
const wakesQueued = () =>
  inAgent((c) =>
    c.sql
      .exec<{ scheduled: number }>(
        "SELECT scheduled FROM actor_queue WHERE type = 'session/rested'",
      )
      .toArray()
      .map((r) => r.scheduled),
  );
const moveTo = (state: "running" | "asleep") =>
  inAgent((c) => {
    const session = SessionSql.selectLive(c.sql, AGENT);
    if (session === undefined) throw new Error("no live session");
    SessionSql.move(c.sql, session, state, Date.now(), {});
  });
const live = () => inAgent((c) => SessionSql.selectLive(c.sql, AGENT));

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("rr1"),
    async (_i, state) => {
      await state.storage.deleteAll();
    },
  );
});

describe("an agent's goal", () => {
  it("is kept with no session, and its next start goes on with it", async () => {
    expect((await call("person", "GET", "/goal")).body).toEqual({
      goal: null,
      lastCall: null,
      mayCall: false,
    });
    expect(await set()).toMatchObject({
      status: 200,
      body: {
        goal: {
          ...WORDS,
          state: "working",
          setBy: ACCOUNTS.person,
          version: 1,
          claim: null,
        },
        mayCall: true,
      },
    });
    // The agent reads it, and can't set or call it.
    expect((await call("agent", "GET", "/goal")).body).toMatchObject({
      goal: WORDS,
      mayCall: false,
    });
    expect((await set(WORDS, "agent")).status).toBe(404);
    expect((await judge("done", "agent")).status).toBe(404);
    await start(null);
    expect((await live())?.goal).toEqual({ text: WORDS.sentence });
  });

  it("gives its brief to whoever reads the agent's transcript: its owner's fine-grained token gets the goal without it", async () => {
    await set();
    const narrow = await principalSeal("person", "fine-grained");
    const read = async (path: string): Promise<unknown> => {
      const response = await stubOf("agent").fetch("https://auth" + path, {
        headers: { Authorization: "Bearer " + narrow },
      });
      expect(response.status, path).toBe(200);
      return await response.json();
    };
    expect(await read("/goal")).toMatchObject({
      goal: { ...WORDS, body: null },
    });
    expect(await read("/goal/history")).toMatchObject({
      acts: [{ kind: "set", goal: { ...WORDS, body: null } }],
    });
    expect((await call("person", "GET", "/goal/history")).body).toMatchObject({
      acts: [{ kind: "set", goal: WORDS }],
    });
    // The agent itself reads it on any credential of its own: it was said to the agent.
    const own = await principalSeal("agent", "fine-grained");
    for (const path of ["/goal", "/goal/history"]) {
      const response = await stubOf("agent").fetch("https://auth" + path, {
        headers: { Authorization: "Bearer " + own },
      });
      expect(response.status, path).toBe(200);
      expect(JSON.stringify(await response.json()), path).toContain(WORDS.body);
    }
  });

  it("is what a start names, and a live session's follows it", async () => {
    await start({ repo: "mona/site", number: 7 });
    expect((await call("person", "GET", "/goal")).body).toMatchObject({
      goal: {
        sentence: "mona/site#7",
        issue: { repository: "mona/site", number: 7 },
        version: 1,
      },
    });
    await set({
      ...WORDS,
      issue: { repository: "mona/site", number: 8 },
    });
    expect(await live()).toMatchObject({
      goal: { repo: "mona/site", number: 8, text: WORDS.sentence },
      message: WORDS.body,
      goalVersion: 1,
    });
    // The session's own route sets the same goal.
    await call("person", "PUT", "/session/goal", {
      goal: { text: "Cut the rows" },
      message: null,
    });
    expect((await call("person", "GET", "/goal")).body).toMatchObject({
      goal: { sentence: "Cut the rows", issue: null, version: 3 },
    });
  });

  it("says so when only its brief changes", async () => {
    await start(null);
    await set();
    await set({ ...WORDS, body: "Now with a bisect." });
    const lines = await inAgent((c) =>
      c.sql
        .exec<{ payload: string }>("SELECT payload FROM actor_queue")
        .toArray()
        .flatMap((r) =>
          r.payload.includes("Keep main green") ? [r.payload] : [],
        ),
    );
    expect(lines.at(-1)).toContain("changed: read it again");
  });

  it("is claimed by the agent alone, and whoever set it hears what shows it", async () => {
    expect((await claim()).status).toBe(409);
    await set();
    const evidence = [{ kind: "pull_request", ref: "mona/site#12" }] as const;
    expect((await call("person", "POST", "/goal/claim", {})).status).toBe(403);
    expect((await claim(evidence)).body).toMatchObject({
      goal: { state: "says_done", claim: { evidence } },
    });
    await runDurableObjectAlarm(stubOf("agent"));
    const heard = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    ).filter((s) => JSON.stringify(s.body).includes("goal-message:"));
    expect(heard).toHaveLength(1);
    expect(heard[0]?.body).toMatchObject({
      reason: "message",
      subject: { type: "Message" },
      actor: { accountId: AGENT, kind: "Bot" },
    });
    expect(JSON.stringify(heard[0]?.body)).toContain("mona/site#12");
  });

  it("called not yet stays, with why; called done is gone, and no start takes it up again", async () => {
    await start(null);
    await set();
    await claim([{ kind: "comment", ref: "mona/site#12" }]);
    expect(await judge("not_yet")).toMatchObject({
      status: 201,
      body: {
        goal: { state: "working", claim: null },
        lastCall: {
          verdict: "not_yet",
          reason: "Because.",
          evidence: [{ ref: "mona/site#12" }],
          overrules: null,
        },
      },
    });
    expect((await live())?.goal).toEqual({ text: WORDS.sentence });
    await claim();
    expect((await judge("done")).body).toMatchObject({
      goal: null,
      lastCall: { verdict: "done" },
    });
    expect((await live())?.goal).toBeNull();
    expect((await claim()).status).toBe(409);
    await call("person", "DELETE", "/session");
    await inAgent((c) => {
      c.sql.exec("UPDATE Session SET state = 'ended' RETURNING id").toArray();
    });
    await start(null);
    expect((await live())?.goal).toBeNull();
    const { body } = await call("person", "GET", "/goal/history?limit=2");
    expect(body).toMatchObject({
      acts: [
        { seq: 5, kind: "call", verdict: "done" },
        { seq: 4, kind: "claim", by: AGENT },
      ],
      next: 4,
    });
    expect(
      (await call("person", "GET", "/goal/history?before=4")).body,
    ).toMatchObject({
      acts: [{ kind: "call" }, { kind: "claim" }, { kind: "set", goal: WORDS }],
      next: null,
    });
  });

  it("refuses a call or a claim on a goal that has changed since", async () => {
    await set();
    await set({ ...WORDS, sentence: "Keep main greener" });
    expect((await judge("done", "person", { version: 1 })).status).toBe(409);
    expect((await judge("done", "person", { version: 2 })).status).toBe(201);
    expect((await judge("not_yet", "person", { reason: " " })).status).toBe(
      422,
    );
  });

  it("is called by whoever set it or above, and a call is overruled only from above", async () => {
    await inAgent((c) =>
      c.sql
        .exec(
          "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?1, ?2, ?3) " +
            "ON CONFLICT (accountId) DO UPDATE SET creatorId = ?2, chain = ?3 RETURNING accountId",
          AGENT,
          LEAD,
          JSON.stringify([LEAD, ACCOUNTS.person]),
        )
        .toArray(),
    );
    await set(WORDS, "lead");
    expect((await judge("done", "lead")).status).toBe(201);
    // Above the lead: the goal is back, and the lead hears it was overruled.
    expect((await judge("not_yet")).body).toMatchObject({
      goal: { ...WORDS, state: "working" },
      lastCall: { overrules: 2, by: ACCOUNTS.person },
    });
    expect((await judge("done", "lead")).status).toBe(403);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(
      (await sentTo(env.InboxDomain, "i" + String(LEAD))).filter((s) =>
        JSON.stringify(s.body).includes("overruled, not yet"),
      ),
    ).toHaveLength(1);
    // Claimed anew, it's the lead's to call again; a goal the person set isn't.
    await claim();
    expect((await judge("done", "lead")).status).toBe(201);
    await set();
    expect((await judge("done", "lead")).status).toBe(403);
  });

  it("ranks who may call by the chain: a setter gone from it holds nobody back", () => {
    const [a, b, gone] = [2 ** 40 + 1, 2 ** 40 + 2, 2 ** 40 + 3];
    const chain = [a, b, 11];
    expect(GoalOps.standsOver(chain, a, b)).toBe(false);
    expect(GoalOps.standsOver(chain, b, a)).toBe(true);
    expect(GoalOps.standsOver(chain, a, gone)).toBe(true);
    expect(GoalOps.standsOver(chain, gone, a)).toBe(false);
    expect(GoalOps.standsOver(chain, b, 11)).toBe(false);
    expect(GoalOps.standsOver(chain, 11, b)).toBe(true);
  });

  it("goes idle when the agent rests on nothing, and whoever set it hears once", async () => {
    await start(null);
    await set();
    const heard = async (): Promise<number> => {
      await runDurableObjectAlarm(stubOf("agent"));
      const sent = await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person));
      return sent.filter((s) => /goal (is )?unmet/.test(JSON.stringify(s.body)))
        .length;
    };
    expect((await rest({}, "person")).status).toBe(403);
    expect((await turn(null, "person")).status).toBe(403);
    expect((await turn(null)).body).toEqual({
      goal: {
        sentence: WORDS.sentence,
        issue: null,
        version: 1,
        state: "working",
      },
    });
    // Waiting on something, or said of a goal since changed: still working, and nobody hears.
    expect((await rest({ as: "waiting", on: ["check"] })).status).toBe(204);
    expect((await rest({ version: 9 })).status).toBe(204);
    expect(await goalState()).toBe("working");
    expect(await lastRest()).toMatchObject({ as: "waiting", on: ["check"] });
    await rest({});
    await rest({});
    expect(await goalState()).toBe("idle");
    expect(await heard()).toBe(1);
    // Its next turn works on it again, so the next stop is said too.
    expect((await turn({ usedTool: true })).body).toMatchObject({
      goal: { state: "working" },
    });
    await turn({ usedTool: false });
    await rest({ as: "stalled" });
    expect(await heard()).toBe(2);
    expect(
      await inAgent((c) =>
        c.sql.exec("SELECT nudges, nudgesWorked FROM GoalRest").one(),
      ),
    ).toEqual({ nudges: 2, nudgesWorked: 1 });
    expect((await rest({ on: ["Lunch!"] })).status).toBe(422);
    await set(null);
    expect((await turn(null)).body).toEqual({ goal: null });
  });

  it("wakes an asleep session at the time its newest rest asked for, and no other", async () => {
    await start(null);
    await set();
    const later = Date.now() + 3_600_000;
    await rest({ as: "waiting", on: ["wake"], wakeAt: later });
    const first = await lastRest();
    await rest({ as: "waiting", on: ["wake"], wakeAt: later });
    expect(await lastRest()).toEqual(first);
    await rest({ as: "waiting", on: ["wake"], wakeAt: later + 1 });
    expect(await wakesQueued()).toEqual([later + 1]);
    const fire = (wakeAt: number) =>
      runInDurableObject(stubOf("agent"), async (instance) => {
        if (
          !(instance instanceof AccountDomain) ||
          instance.context === undefined
        )
          throw new Error("no context");
        const { context } = instance;
        const session = SessionSql.selectLive(context.sql, AGENT)?.id ?? "";
        await SessionOps.tellRested(context, { session, wakeAt });
      });
    const woken = async (): Promise<number> =>
      (await sentTo(env.RunnerQueueDomain, "rr1")).filter((s) =>
        JSON.stringify(s.body).includes('"kind":"wake"'),
      ).length;
    // Running, its own timer does it.
    await moveTo("running");
    await fire(later + 1);
    expect(await woken()).toBe(0);
    await moveTo("asleep");
    await fire(later);
    expect(await woken()).toBe(0);
    await fire(later + 1);
    expect(await woken()).toBe(1);
    // A rest that asks for none takes back the one before.
    await rest({ as: "waiting", on: ["review"] });
    expect(await wakesQueued()).toEqual([]);
  });

  it("writes two rows for each act", async () => {
    const rows = await inAgent((c) => {
      const spent: number[] = [0];
      const sql = new Proxy(c.sql, {
        get: (target, name) =>
          name === "exec"
            ? (query: string, ...binds: unknown[]) => {
                const cursor = target.exec(query, ...binds);
                const all = cursor.toArray();
                spent[spent.length - 1] =
                  (spent.at(-1) ?? 0) + cursor.rowsWritten;
                return { toArray: () => all, one: () => all[0] };
              }
            : (Reflect.get(target, name) as unknown),
      });
      const act = { by: ACCOUNTS.person, now: 1 };
      c.storage.transactionSync(() => {
        GoalSql.set(sql, AGENT, WORDS, act);
        spent.length = 0;
        spent.push(0);
        GoalSql.set(sql, AGENT, WORDS, act);
        spent.push(0);
        const goal = GoalSql.claim(sql, AGENT, [], 2);
        spent.push(0);
        GoalSql.call(
          sql,
          AGENT,
          goal,
          { verdict: "done", reason: "r", evidence: [], overrules: null },
          act,
        );
      });
      return spent;
    });
    expect(rows).toEqual([2, 2, 2]);
  });

  it("keeps each act's whole request within its rows", async () => {
    // Every statement the object runs while one request is answered, as Cloudflare bills them.
    let cursors: { rowsRead: number; rowsWritten: number }[] = [];
    await runInDurableObject(stubOf("agent"), (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const sql = instance.context?.sql ?? state.storage.sql;
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]) => {
          const cursor = exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      });
    });
    const rowsOf = async (act: () => Promise<{ status: number }>) => {
      cursors = [];
      const { status } = await act();
      expect(status).toBeLessThan(300);
      return [
        cursors.reduce((n, c) => n + c.rowsRead, 0),
        cursors.reduce((n, c) => n + c.rowsWritten, 0),
      ] as const;
    };
    await set();
    const spent = {
      set: await rowsOf(() => set({ ...WORDS, sentence: "Keep it green" })),
      claim: await rowsOf(() => claim()),
      call: await rowsOf(() => judge("not_yet")),
    };
    await start(null);
    await moveTo("running");
    await turn(null);
    const waiting = { version: 2, as: "waiting", on: ["review"] };
    const turns = {
      plain: await rowsOf(() => turn(null)),
      rest: await rowsOf(() => rest(waiting)),
      again: await rowsOf(() => rest(waiting)),
    };
    // A plain turn reads the goal and writes nothing: what it reads is what any request here does.
    const floor = turns.plain[0];
    const past = Object.fromEntries(
      Object.entries({ ...spent, ...turns }).map(([act, [read, written]]) => [
        act,
        [read - floor, written],
      ]),
    );
    // An act's own rows are two, and telling its home is two more. A set and a call are audited too
    // (10), and a claim queues the word to whoever set the goal (2).
    expect(past).toEqual({
      set: [26, 14],
      claim: [14, 6],
      call: [26, 14],
      plain: [0, 0],
      rest: [2, 1],
      again: [2, 0],
    });
  });
});
