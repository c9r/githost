// Sessions beyond their fixtures: a start on the owner's pick, undone when its runner refuses; a
// renew and a resume; a stop that bumps the grant before the runner's stop job; goal and role set
// anew, each recast strictly later; moves applied in seq order, asleep told to the Inbox; the wake
// check's author rule; a runner's session token and the hour a retired agent's keeps; the list's
// pages; the owner told where it runs; usage let go with pruned sessions; the queue consumers; and
// each route's calls counted against its row in routes.ts.
import type {
  DurableObjectNamespace,
  Fetcher,
  Message,
  MessageBatch,
} from "@cloudflare/workers-types";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import type * as Inbound from "@githost/lib/inbound";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import * as Money from "./money.ts";
import type { Env } from "../../src/cloudflare.ts";
import type { Caller } from "../../src/route-guard.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as Session from "../../src/session/session.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionQueue from "../../src/session/session-queue.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import * as UsageSql from "../../src/usage/usage-sql.ts";
import { REPO_FILES } from "../fixtures/repo-files.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  runnerSeal,
  sentTo,
  serviceSeal,
  stubOf,
  storeRunner,
} from "./replay.ts";

/** Matchers, typed (vitest types them `any`). */
const anyNumber: unknown = expect.any(Number);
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
}

const seal = (as: FixtureAccount): Promise<string> =>
  principalSeal(as, "session");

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

/** The person starts the agent's session: its view. */
async function start(
  over: Partial<Session.StartBody> = {},
): Promise<{ status: number; body: unknown }> {
  return await call(AGENT, await seal("person"), "POST", "/session", {
    ...startBody(over),
  });
}

async function started(over: Partial<Session.StartBody> = {}): Promise<string> {
  const answer = await start(over);
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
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
      reasons: ["mention"],
      writer: null,
      asked: null,
      ...body,
    },
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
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
      expiresAt: null,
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

describe("starting", () => {
  it("starts on the owner's pick, records it starting, and queues the start on that runner", async () => {
    await world();
    const answer = await start();
    expect(answer.status).toBe(201);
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
        agent: { login: "mona/scout" },
        goal: { repo: "mona/site", number: 7 },
      },
      agentId: AGENT,
      ownerId: ACCOUNTS.person,
    });
    expect(text(job, "spec", "agent", "email")).toMatch(
      new RegExp("^" + String(AGENT) + "\\+mona\\.scout@noreply\\."),
    );
    // One live session: a second start is busy.
    expect((await start()).status).toBe(409);
    expect(await jobs()).toHaveLength(1);
  });

  it("a stranger is told there's no such agent; a site administrator may start it", async () => {
    await world();
    const stranger = await call(
      AGENT,
      await seal("stranger"),
      "POST",
      "/session",
      startBody(),
    );
    expect(stranger.status).toBe(404);
    const admin = await call(
      AGENT,
      await seal("admin"),
      "POST",
      "/session",
      startBody(),
    );
    expect(admin.status).toBe(201);
    expect(admin.body).toMatchObject({ startedBy: ACCOUNTS.admin });
  });

  it("is undone when the runner refuses or its queue is down: it ends, and nothing stays live", async () => {
    await world();
    await nextEnqueue({ refuse: "busy" });
    const refused = await start();
    expect(refused.status).toBe(409);
    expect(field(refused.body, "type")).toBe("busy");
    expect(await newest()).toMatchObject({ state: "ended" });
    expect(text(await newest(), "endedWhy")).toContain("busy");
    await nextEnqueue("down");
    expect((await start()).status).toBe(503);
    expect(await newest()).toMatchObject({
      state: "ended",
      endedWhy: "refused by the runner: unavailable",
    });
    await nextEnqueue({ refuse: "wrong-owner" });
    expect((await start()).status).toBe(422);
    // Nothing live: the next start goes.
    expect((await start()).status).toBe(201);
  });

  it("refuses a start whose agent is revoked or retired during the owner's pick, leaving nothing live", async () => {
    await world();
    for (const column of ["revokedAt", "retiredAt"] as const) {
      const refused = await inAccount(AGENT, async (context) => {
        // The pick's call is where the start awaits: the agent goes meanwhile.
        const meanwhile: DurableObjectNamespace = new Proxy(
          context.env.AccountDomain,
          {
            get(target, prop): unknown {
              if (prop !== "getByName") {
                const value: unknown = Reflect.get(target, prop);
                return value;
              }
              return (name: string) => {
                AccountSql.update(context.sql, {
                  accountId: AGENT,
                  [column]: Date.now(),
                });
                return target.getByName(name);
              };
            },
          },
        );
        const access: Account.ContextAccess = {
          context: {
            ...context,
            env: { ...context.env, AccountDomain: meanwhile },
          },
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
          AccountSql.update(context.sql, { accountId: AGENT, [column]: null });
        }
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
    // A renew needs a live session past starting, on its own runner.
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(201);
    const second = text(renew.body, "id");
    expect(renew.body).toMatchObject({
      renews: first,
      goal: { repo: "mona/site", number: 7 },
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
    expect(resumed.status).toBe(201);
    expect(resumed.body).toMatchObject({ resumes: second, runner: "r1" });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "resume", resumes: second, native_id: "n-" + second },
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
  it("bumps the grant version, then queues the runner's stop; a runner with nothing to stop ends it", async () => {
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
    expect(await version()).toBe((before ?? 0) + 1);
    expect(await newest()).toMatchObject({
      state: "stopping",
      endedBy: ACCOUNTS.person,
    });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "stop", session: id, by: "mona" },
    });
    // Stopping again changes nothing.
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    expect(await jobs()).toHaveLength(2);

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
      await inAccount(ACCOUNTS.person, (c) =>
        SessionSql.selectListed(c.sql, ACCOUNTS.person, AGENT),
      ),
    ).toMatchObject({ session: { state: "none", session: null } });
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
    expect((await start()).status).toBe(201);
  });
});

describe("goal and role", () => {
  it("a role set at the start is set at its startedAt; each recast is strictly later, even in the same ms", async () => {
    await world();
    const answer = await start({
      role: { role: "lead", program: "mona/program" },
    });
    expect(answer.status).toBe(201);
    const startedAt = num(answer.body, "startedAt");
    expect(num(answer.body, "guide", "setAt")).toBe(startedAt);
    const setAts = await inAccount(AGENT, async (context) => {
      const access = {
        context,
        caller: {
          kind: "claims" as const,
          opened: await open(await seal("person")),
        },
        rid: "test",
      };
      const out: number[] = [];
      for (const role of ["scout", "scout", "lead"]) {
        const view = await SessionOps.setRole(
          access,
          { role: { role, program: "mona/program" } },
          startedAt,
        );
        out.push(view.guide?.setAt ?? -1);
      }
      return out;
    });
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
      expect(answer.status).toBe(200);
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

describe("a role's guide", () => {
  it("is read from its program's tip on the agent's own seal, and pinned to that commit", async () => {
    await world();
    const claims: string[] = [];
    const id = await inAccount(AGENT, async (context) => {
      const repo = context.env.RepoService;
      const RepoService: Fetcher = {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          claims.push(new Headers(init?.headers).get("Authorization") ?? "");
          return repo.fetch(input, init);
        },
        connect: (...args: Parameters<Fetcher["connect"]>) =>
          repo.connect(...args),
      };
      const view = await SessionOps.startSession(
        {
          context: { ...context, env: { ...context.env, RepoService } },
          caller: {
            kind: "claims",
            opened: await open(await seal("person")),
          },
          rid: "test",
        },
        startBody({ role: { role: "lead", program: "mona/program" } }),
        Date.now(),
      );
      return view.id;
    });
    const program = REPO_FILES["mona/program"];
    expect(field(await newest(), "guide")).toMatchObject({
      role: "lead",
      program: "mona/program",
      commit: program?.commit,
      files: ["roles/lead.md", "CLAUDE.md", "notes/style.md"],
      cut: false,
    });
    const guide = text(await newest(), "guide", "text");
    expect(
      guide.startsWith(
        "# Lead\n\nYou lead the program.\n\n# Working on githost\n",
      ),
    ).toBe(true);
    expect(
      guide.endsWith("# The program\n\nWrite plainly.\n\nKeep the record.\n"),
    ).toBe(true);
    // Each read (the program's two, the goal's config): auth's session claim on the agent's own
    // seal, for this session, to repo.
    expect(claims).toHaveLength(3);
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    for (const claim of claims)
      expect(
        await getAuthClaims(
          new Request("https://repo/", { headers: { Authorization: claim } }),
          { keys, self: "repo" },
        ),
      ).toMatchObject({
        iss: "auth",
        claims: {
          kind: "service",
          purpose: "session",
          acting: {
            kind: "on",
            claims: {
              kind: "agent",
              id: AGENT,
              owner: ACCOUNTS.person,
              chain: [ACCOUNTS.person],
              session: id,
            },
          },
        },
      });
  });

  it("refuses a start whose role or program isn't there, recording nothing; reads a role where the config keeps them", async () => {
    await world();
    const before = (await jobs()).length;
    const noRole = await start({
      role: { role: "nobody", program: "mona/program" },
    });
    expect(noRole).toMatchObject({ status: 422, body: { type: "no-role" } });
    const noProgram = await start({
      role: { role: "lead", program: "mona/hidden" },
    });
    expect(noProgram).toMatchObject({
      status: 422,
      body: { type: "no-program" },
    });
    expect(await jobs()).toHaveLength(before);
    expect(
      (await call(AGENT, await seal("person"), "GET", "/session", null)).status,
    ).toBe(404);
    // Its config keeps the crew's roles in crew/, and it has no CLAUDE.md.
    await started({ role: { role: "lead", program: "mona/crew" } });
    expect(field(await newest(), "guide")).toMatchObject({
      commit: REPO_FILES["mona/crew"]?.commit,
      files: ["crew/lead.md"],
    });
    // Set anew: read again, from its program.
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/role",
      {
        role: { role: "scout", program: "mona/program" },
      },
    );
    expect(set.status).toBe(200);
    expect(field(set.body, "guide")).toMatchObject({
      role: "scout",
      commit: REPO_FILES["mona/program"]?.commit,
      files: ["roles/scout.md", "CLAUDE.md", "notes/style.md"],
    });
    expect(text(set.body, "guide", "text")).toMatch(/^# Scout\n/);
    // A role that isn't there leaves the one it has.
    const none = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/role",
      {
        role: { role: "nobody", program: "mona/program" },
      },
    );
    expect(none).toMatchObject({ status: 422, body: { type: "no-role" } });
    expect(field(await newest(), "guide")).toMatchObject({ role: "scout" });
  });
});

describe("a session's transcript", () => {
  /** The transcript row a start began for `session`, if any. */
  const transcriptOf = (session: string) =>
    inAccount(AGENT, (context) =>
      TranscriptSql.select(context.sql, { accountId: AGENT, session }),
    );

  it("keeps none when its goal's repository says `transcripts: off`: the runner uploads none", async () => {
    await world();
    const id = await started({ goal: { repo: "mona/crew", number: 1 } });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "start", session: id, transcripts: false },
    });
    const row = await transcriptOf(id);
    expect(row).toMatchObject({ keepDays: 0, bytes: 0 });
    if (row === undefined) throw new Error("no transcript");
    expect(Transcript.check(row, 0, 10)).toEqual({ refused: "closed" });
  });

  it("keeps it the days its goal's repository says; a renew keeps them; no config is the default", async () => {
    await world();
    const first = await started({ goal: { repo: "mona/brief", number: 1 } });
    expect(await transcriptOf(first)).toMatchObject({ keepDays: 7 });
    expect(field((await jobs()).at(-1), "spec", "transcripts")).toBeUndefined();
    await move(moveOf(first, 1, "running"));
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(201);
    const second = text(renew.body, "id");
    expect(await transcriptOf(second)).toMatchObject({ keepDays: 7 });
    // A goal whose repository has no config: githost's default, no row until its runner appends.
    await move(moveOf(second, 1, "running"));
    const third = await start({
      fresh: true,
      goal: { repo: "mona/site", number: 7 },
    });
    expect(third.status).toBe(201);
    expect(await transcriptOf(text(third.body, "id"))).toBeUndefined();
  });

  it("reads the goal's config with the guide when the goal is in the program", async () => {
    await world();
    const calls = await counted(await seal("person"), (a) =>
      SessionOps.startSession(
        a,
        startBody({
          goal: { repo: "mona/crew", path: "issues/next.md" },
          role: { role: "lead", program: "mona/crew" },
        }),
        Date.now(),
      ),
    );
    // The owner's pick, the program's two reads (its roles are in crew/), the runner: no third.
    expect(calls).toEqual([
      "a" + String(ACCOUNTS.person),
      "repo",
      "repo",
      "rr1",
    ]);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { transcripts: false },
    });
  });
});

/** A namespace whose objects answer every fetch with `status`. */
function answering(
  namespace: DurableObjectNamespace,
  status: number,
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
            return () =>
              Promise.resolve(
                Response.json(
                  { type: "status-" + String(status), message: "No" },
                  { status },
                ),
              );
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
            repo: "mona/site",
            ref: "scout/wip",
            sha: "abc",
            result: null,
            notes: [],
          },
        ],
      }),
    );
    expect(await newest()).toMatchObject({
      state: "ended",
      endedWhy: "stopped",
      kept: [
        {
          repo: "mona/site",
          ref: "scout/wip",
          sha: "abc",
          result: null,
          notes: [],
        },
      ],
    });
  });
});

describe("the wake check", () => {
  it("wakes an asleep session for its tree; asks once about anyone else; a teammate is trusted", async () => {
    await world();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "no-session" });
    const id = await started();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "no-session" });
    await move(moveOf(id, 1, "asleep"));
    expect(await wakeCheck({})).toMatchObject({
      wake: true,
      ask: null,
      runner: "r1",
      session: id,
      ownerId: ACCOUNTS.person,
      agent: { login: "mona/scout" },
    });
    // The session says who woke it ("Woken by …").
    expect(await newest()).toMatchObject({ wokenBy: ACCOUNTS.person });
    // Its own deliveries wake nothing.
    expect(await wakeCheck({ authors: [AGENT] })).toEqual({
      wake: false,
      why: "not-trusted",
    });
    const stranger = ACCOUNTS.stranger;
    expect(await wakeCheck({ authors: [stranger] })).toMatchObject({
      wake: true,
      ask: stranger,
    });
    expect(
      await wakeCheck({
        authors: [stranger],
        asked: { id: stranger, chain: [], ownerId: null },
      }),
    ).toEqual({ wake: false, why: "not-trusted" });
    // Refused or asked about: who woke it last stands.
    expect(await newest()).toMatchObject({ wokenBy: ACCOUNTS.person });
    // Below the agent, by its chain.
    expect(
      await wakeCheck({
        authors: [stranger],
        asked: { id: stranger, chain: [AGENT, ACCOUNTS.person], ownerId: null },
      }),
    ).toMatchObject({ wake: true, ask: null });
    expect(await newest()).toMatchObject({
      wokenBy: stranger,
      wokenAt: expect.any(Number) as unknown,
    });
    // A message from under the same root.
    expect(
      await wakeCheck({
        authors: [stranger],
        reasons: ["message"],
        asked: { id: stranger, chain: [ACCOUNTS.person], ownerId: null },
      }),
    ).toMatchObject({ wake: true, ask: null });
    // An agent of the same owner, whatever its chain (an organization's agents made by different
    // members): a message wakes it, anything else doesn't; another owner's agent wakes nothing.
    const peer = {
      id: stranger,
      chain: [ACCOUNTS.admin],
      ownerId: ACCOUNTS.person,
    };
    expect(
      await wakeCheck({
        authors: [stranger],
        reasons: ["message"],
        asked: peer,
      }),
    ).toMatchObject({ wake: true, ask: null });
    expect(
      await wakeCheck({
        authors: [stranger],
        reasons: ["mention"],
        asked: peer,
      }),
    ).toEqual({ wake: false, why: "not-trusted" });
    expect(
      await wakeCheck({
        authors: [stranger],
        reasons: ["message"],
        asked: { ...peer, ownerId: ACCOUNTS.org },
      }),
    ).toEqual({ wake: false, why: "not-trusted" });
    // A teammate the producer judged: trusted, in one call.
    expect(
      await wakeCheck({ authors: [stranger], writer: stranger }),
    ).toMatchObject({ wake: true, ask: null });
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
    await inAccount(AGENT, (c) => {
    });
    expect(await wakeCheck({})).toEqual({ wake: false, why: "budget" });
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
    const listed = (): Promise<Session.Compact | undefined> =>
      inAccount(
        ACCOUNTS.person,
        (c) => SessionSql.selectListed(c.sql, ACCOUNTS.person, AGENT)?.session,
      );
    await tell();
    expect(await loads()).toBe(1);
    expect(await listed()).toMatchObject({ state: "starting", session: id });
    const agents = await call(
      ACCOUNTS.person,
      await seal("person"),
      "GET",
      "/agents",
      null,
    );
    expect(field(agents.body, "agents")).toMatchObject([
      { session: { state: "starting", session: id } },
    ]);
    await move(moveOf(id, 1, "ended", { why: "crashed" }));
    await tell();
    expect(await loads()).toBe(0);
    expect(await listed()).toMatchObject({ state: "none", session: null });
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
        usage: null,
        budget: null,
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
        usage: null,
        budget: null,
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
    const listed = (): Promise<Session.Compact | undefined> =>
      inAccount(
        ACCOUNTS.person,
        (c) => SessionSql.selectListed(c.sql, ACCOUNTS.person, AGENT)?.session,
      );
    expect(await listed()).toMatchObject({ state: "starting" });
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
    expect(await listed()).toMatchObject({ state: "starting" });
    expect(await loads()).toBe(1);
    await runInDurableObject(stubOf("agent"), (_instance, state) =>
      state.storage.sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/listed' RETURNING messageId",
        )
        .toArray(),
    );
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await listed()).toMatchObject({ state: "none", session: null });
    expect(await loads()).toBe(0);
    await inAccount(AGENT, (c) => {
      expect(SessionSql.selectState(c.sql, AGENT)?.listedDirty).toBe(0);
      expect(listedQueued(c)).toEqual([]);
    });
  });

  it("clears the mark only for the generation it told: a change during the push is told next", async () => {
    await world();
    await started();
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
  it("lets go of pruned sessions' usage rows, keeping the totals; only a session not ended reports", async () => {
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
    expect((await report("nope")).status).toBe(404);
    await inAccount(AGENT, (c) => {
      SessionSql.move(c.sql, { accountId: AGENT, id: "old" }, "ended", 1, {
        why: "stopped",
      });
      for (let i = 0; i < Session.KEEP_SESSIONS; i++)
        endedSession(c, "kept-" + String(i), 10 + i);
    });
    expect((await report("old")).status).toBe(404);
    const before = await inAccount(AGENT, (c) =>
      UsageSql.selectTotals(c.sql, AGENT),
    );
    await started();
    const after = await inAccount(AGENT, (c) => ({
      session: SessionSql.select(c.sql, { accountId: AGENT, id: "old" }),
      budget: Money.stateOf(c),
      kept: SessionSql.select(c.sql, { accountId: AGENT, id: "kept-0" }),
    }));
    expect(after.session).toBeUndefined();
    expect(after.budget).toEqual(before);
    expect(after.kept).toBeDefined();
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

  it("githost-wake: asks an unknown author's tree once, and a teammate among the writers wakes it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const base: Inbound.WakeMessage = {
      kind: "wake",
      agentId: AGENT,
      authors: [ACCOUNTS.stranger],
      reasons: ["mention"],
      at: Date.now(),
    };
    expect(await SessionQueue.wakeOne(workerEnv(), base)).toEqual({
      skipped: "not-trusted",
    });
    expect(
      await SessionQueue.wakeOne(workerEnv(), {
        ...base,
        writers: [ACCOUNTS.stranger],
      }),
    ).toMatchObject({ woke: id });
  });

  it("githost-wake: a message from an agent of the same owner wakes it, whatever member made that agent", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    // A peer: the person's agent too, made under another root (as an organization's agents are).
    const peer = AGENT + 7;
    await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: peer })),
      async (instance, state) => {
        await state.storage.deleteAll();
        if (instance instanceof AccountDomain) instance.context = undefined;
      },
    );
    const made = await call(
      peer,
      await serviceSeal("auth", "create", { for: peer }),
      "POST",
      "/",
      {
        accountId: peer,
        login: "mona/peer",
        type: "Bot",
        name: "peer",
        ownerId: ACCOUNTS.person,
        grant: null,
        creatorId: ACCOUNTS.admin,
        chain: [ACCOUNTS.admin],
      } satisfies Account.CreateBody,
    );
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const base: Inbound.WakeMessage = {
      kind: "wake",
      agentId: AGENT,
      authors: [peer],
      reasons: ["mention"],
      at: Date.now(),
    };
    expect(await SessionQueue.wakeOne(workerEnv(), base)).toEqual({
      skipped: "not-trusted",
    });
    expect(
      await SessionQueue.wakeOne(workerEnv(), {
        ...base,
        reasons: ["message"],
      }),
    ).toMatchObject({ woke: id });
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

/** A service binding that counts each fetch as `name`. */
function countingService(
  fetcher: Fetcher,
  name: string,
  calls: string[],
): Fetcher {
  return new Proxy(fetcher, {
    get(target, prop): unknown {
      if (prop !== "fetch") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (...args: Parameters<typeof target.fetch>) => {
        calls.push(name);
        return target.fetch(...args);
      };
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
  const caller: Caller = { kind: "claims", opened: await open(bearer) };
  await inAccount(AGENT, async (context) => {
    const countedEnv: Env = {
      ...context.env,
      AccountDomain: counting(context.env.AccountDomain, calls),
      TenantDomain: counting(context.env.TenantDomain, calls),
      InboxDomain: counting(context.env.InboxDomain, calls),
      RepoDomain: counting(context.env.RepoDomain, calls),
      RunnerQueueDomain: counting(context.env.RunnerQueueDomain, calls),
      RepoService: countingService(context.env.RepoService, "repo", calls),
    };
    await run({
      context: { ...context, env: countedEnv },
      caller,
      rid: "test",
    });
  });
  return calls;
}

describe("each route's calls, within its row", () => {
  it("a site administrator's acts: its own Account's check, then the owner's pick, the program and the goal's config, the home and the runner", async () => {
    await world();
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
          // A role whose CLAUDE.md imports a note (the program's two reads), and a goal in
          // another repository (its config).
          const role = { role: "lead", program: "mona/program" };
          id = (
            await SessionOps.startSession(a, startBody({ role }), Date.now())
          ).id;
        },
        [self, owner, "repo", "repo", "repo", runner],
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
        [self, runner],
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
        [self, "repo", "repo", runner],
      ],
      ["POST /session/wake", (a) => SessionOps.wakeSession(a), [self, runner]],
      [
        "DELETE /session",
        (a) => SessionOps.stopSession(a, Date.now()),
        [self, home, runner],
      ],
    ];
    for (const [key, run, expected] of runs) {
      if (key === "PUT /session/goal") await move(moveOf(id, 1, "asleep"));
      const calls = await counted(admin, run);
      expect(calls, key).toEqual(expected);
      expect(calls.length, key).toBeLessThanOrEqual(ceiling(key));
      expect(calls.length, key).toBe(ceiling(key));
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
              reasons: [],
              writer: null,
              asked: null,
            },
            Date.now(),
          ),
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
