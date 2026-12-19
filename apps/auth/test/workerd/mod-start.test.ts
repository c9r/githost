// A repository's mod starting an agent (`$.start`): auth's half. The consumer asks the agent's Account
// (POST /session/mod), which starts it as whoever landed register.ts, or says why not, once per key;
// the answer goes back to the repository's hook run (POST /push-hooks/start-answer).
import type * as Inbound from "@githost/lib/inbound";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Money from "./money.ts";
import * as ModStartQueue from "../../src/session/mod-start-queue.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  storeRunner,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
/** The repository the hook ran in, as the message names it; its answers land at `r<REPO>`. */
const REPO = 977;

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  for (const name of ["rr1", "r" + String(REPO)])
    await runInDurableObject(
      name === "rr1"
        ? env.RunnerQueueDomain.getByName(name)
        : env.RepoDomain.getByName(name),
      async (_instance, state) => {
        await state.storage.deleteAll();
      },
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

/** The agent's budget: `budget` micro-dollars, all of it spent when `spent`. */
async function budget(spent: boolean): Promise<void> {
  await inAccount(AGENT, (context) => {
    Money.given(context, 20_000_000);
    if (spent) Money.spent(context, 20_000_000);
  });
}

const message = (
  over: Partial<Inbound.ModStartMessage> = {},
): Inbound.ModStartMessage => ({
  kind: "mod-start",
  key: "r" + String(REPO) + ".5",
  agentId: AGENT,
  repo: { repoId: REPO, tenantId: ACCOUNTS.person, name: "mona/site" },
  run: 5,
  hook: "triage",
  lander: { id: ACCOUNTS.person, kind: "user", login: "mona" },
  goal: 7,
  message: "Look at #7 and say what it needs.",
  cause: {
    event: "issues.labeled",
    subject: { type: "issue", id: "7" },
    by: { accountId: ACCOUNTS.person, login: "mona" },
    brought: false,
  },
  at: Date.now(),
  ...over,
});

/** What the repository was answered, in order. */
async function answers(): Promise<unknown[]> {
  return (await sentTo(env.RepoDomain, "r" + String(REPO)))
    .filter((s) => s.method === "POST" && s.path === "/push-hooks/start-answer")
    .map((s) => s.body);
}

/** The jobs r1's queue was sent, once the agent's own queue has queued what it had (session/prepare). */
async function jobs(): Promise<unknown[]> {
  await runDurableObjectAlarm(env.AccountDomain.getByName("a" + String(AGENT)));
  return (await sentTo(env.RunnerQueueDomain, "rr1"))
    .filter((s) => s.method === "POST" && s.path === "/jobs")
    .map((s) => s.body);
}

/** The agent's newest session, as its owner reads it. */
async function newest(): Promise<unknown> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth/session", {
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
    },
  });
  expect(response.status).toBe(200);
  return await response.json();
}

describe("a mod's start", () => {
  it("starts the agent as whoever landed register.ts, hearing the hook's words and keeping what caused it; once per key", async () => {
    await world();
    await budget(false);
    await ModStartQueue.modStartOne(env, message());
    const [answer] = await answers();
    expect(answer).toMatchObject({ key: "r977.5", why: null });
    const session: unknown = Reflect.get(answer as object, "session");
    expect(typeof session).toBe("string");
    const [job] = await jobs();
    expect(job).toMatchObject({
      spec: {
        kind: "start",
        session,
        by: "mona",
        goal: { repo: "mona/site", number: 7 },
        message:
          "register.ts's hook triage in mona/site started you, on issues.labeled (issue 7) by mona.\n\nLook at #7 and say what it needs.",
      },
      agentId: AGENT,
    });
    expect(await newest()).toMatchObject({
      id: session,
      startedBy: ACCOUNTS.person,
      cause: {
        kind: "mod",
        repo: { repoId: REPO, name: "mona/site" },
        run: 5,
        hook: "triage",
        event: "issues.labeled",
        by: { login: "mona" },
        brought: false,
      },
    });
    // The same message again (a retry): answered as before, and nothing more started.
    await ModStartQueue.modStartOne(env, message());
    expect(await answers()).toEqual([answer, answer]);
    expect(await jobs()).toHaveLength(1);
  });

  it("is refused when whoever landed the mod couldn't start the agent by hand", async () => {
    await world();
    await budget(false);
    await ModStartQueue.modStartOne(
      env,
      message({
        lander: { id: ACCOUNTS.stranger, kind: "user", login: "octo" },
      }),
    );
    // A site administrator counts for nothing: a mod borrows no one's administration.
    await ModStartQueue.modStartOne(
      env,
      message({
        key: "r977.6",
        lander: { id: ACCOUNTS.admin, kind: "user", login: "admin" },
      }),
    );
    const why = (login: string): string =>
      login +
      ", who put the mod in place, couldn't start mona/scout by hand, and a mod starts only an agent that whoever put it in place could";
    expect(await answers()).toEqual([
      { key: "r977.5", session: null, why: why("octo") },
      { key: "r977.6", session: null, why: why("admin") },
    ]);
    expect(await jobs()).toEqual([]);
  });

  it("is refused for an agent with no budget, or nothing left of it", async () => {
    await world();
    await ModStartQueue.modStartOne(env, message());
    await budget(true);
    await ModStartQueue.modStartOne(env, message({ key: "r977.6" }));
    expect(await answers()).toEqual([
      {
        key: "r977.5",
        session: null,
        why: "mona/scout has no budget, and a mod starts only an agent with one",
      },
      {
        key: "r977.6",
        session: null,
        why: "mona/scout has nothing left of its $20.00 budget: fund it first",
      },
    ]);
    expect(await jobs()).toEqual([]);
  });

  it("asks the budget above that it spends from, and is refused when that's spent or there's no limit", async () => {
    await world();
    // It has spent with no limit: refused.
    await inAccount(AGENT, (context) => {
      Money.spent(context, 100_000);
    });
    await ModStartQueue.modStartOne(env, message());
    // It spends from an agent's above it, which has nothing left.
    const HOLDER = 1_099_511_720_001;
    await Money.holder(HOLDER, 5_000_000);
    await inAccount(HOLDER, (context) => {
      Money.spent(context, 5_000_000);
    });
    await inAccount(AGENT, (context) => {
      Money.spendsFrom(context, HOLDER);
    });
    await ModStartQueue.modStartOne(env, message({ key: "r977.6" }));
    expect(await answers()).toEqual([
      {
        key: "r977.5",
        session: null,
        why: "mona/scout has no budget, and a mod starts only an agent with one",
      },
      {
        key: "r977.6",
        session: null,
        why: "mona/scout has no budget of its own, and the budget above it that it spends from is spent: fund that one, or give mona/scout a budget of its own",
      },
    ]);
    expect(await jobs()).toEqual([]);
    // Given more, the mod starts it.
    await inAccount(HOLDER, (context) => {
      Money.given(context, 5_000_000);
    });
    await ModStartQueue.modStartOne(env, message({ key: "r977.7" }));
    expect((await answers())[2]).toMatchObject({ key: "r977.7", why: null });
  });

  it("tells whoever made the agent, naming the hook and its repository, when the start it was answered can't finish", async () => {
    await world();
    await budget(false);
    // r1's queue refuses the job for good, after auth has answered the repository.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("rr1"),
      async (_instance, state) => {
        await state.storage.put("refuse", "busy");
      },
    );
    await ModStartQueue.modStartOne(env, message());
    const [answer] = await answers();
    expect(answer).toMatchObject({ key: "r977.5", why: null });
    expect(await jobs()).toHaveLength(1);
    const ended = await newest();
    expect(ended).toMatchObject({ state: "ended" });
    expect(String(Reflect.get(Object(ended), "endedWhy"))).toMatch(/^failed: /);
    const heard = (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .filter((s) => s.path === "/deliver")
      .map((s) =>
        String(
          Reflect.get(Object(Reflect.get(Object(s.body), "subject")), "title"),
        ),
      );
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatch(
      /^mona\/scout (didn't start )?.*\(hook triage in mona\/site asked\)/,
    );
  });

  it("starts nothing beside a live session", async () => {
    await world();
    await budget(false);
    await ModStartQueue.modStartOne(env, message());
    await ModStartQueue.modStartOne(env, message({ key: "r977.6" }));
    expect((await answers())[1]).toEqual({
      key: "r977.6",
      session: null,
      why: "mona/scout is already running, and a mod starts only an agent that isn't",
    });
    expect(await jobs()).toHaveLength(1);
  });

  it("lifts no stop", async () => {
    await world();
    await budget(false);
    const stop = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/stop", {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    expect(stop.status, await stop.text()).toBeLessThan(300);
    await ModStartQueue.modStartOne(env, message());
    expect(await answers()).toEqual([
      {
        key: "r977.5",
        session: null,
        why: "mona/scout is stopped, and a mod doesn't lift a stop: whoever may can start it by hand",
      },
    ]);
    expect(await jobs()).toEqual([]);
  });

  describe("of an agent the event named", () => {
    /** An agent of mona's, `chain` above it, made at its own object. */
    async function agentOf(
      id: number,
      login: string,
      chain: readonly number[],
    ): Promise<void> {
      const made = await env.AccountDomain.getByName(
        Account.objectName({ accountId: id }),
      ).fetch("https://auth/", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " + (await serviceSeal("auth", "create", { for: id })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          accountId: id,
          login,
          type: "Bot",
          name: login.split("/")[1],
          ownerId: ACCOUNTS.person,
          grant: null,
          creatorId: chain[0],
          chain,
        }),
      });
      expect(made.status).toBe(201);
    }
    const picked = (
      key: string,
      picker: Inbound.ModStartPerson,
    ): Inbound.ModStartMessage =>
      message({
        key,
        picker,
        cause: {
          event: "pull_request.review_requested",
          subject: { type: "pull_request", id: "3" },
          by: { accountId: ACCOUNTS.person, login: "mona" },
          brought: false,
          fork: true,
        },
      });

    it("starts it when a person chose it, saying who and that the pull request is a fork's", async () => {
      await world();
      await budget(false);
      await ModStartQueue.modStartOne(
        env,
        picked("r977.5", { id: ACCOUNTS.person, kind: "user", login: "mona" }),
      );
      expect((await answers())[0]).toMatchObject({ why: null });
      expect((await jobs())[0]).toMatchObject({
        spec: {
          message:
            "register.ts's hook triage in mona/site started you, on pull_request.review_requested (a fork's pull request 3) by mona, and mona chose you there.\n\nLook at #7 and say what it needs.",
        },
      });
      expect(await newest()).toMatchObject({
        cause: { fork: true, picker: { accountId: ACCOUNTS.person } },
      });
    });

    it("is refused when it picked itself, or an agent above or below it did", async () => {
      await world();
      await budget(false);
      const ABOVE = 1_099_511_720_011;
      const BELOW = 1_099_511_720_012;
      await agentOf(ABOVE, "mona/lead", [ACCOUNTS.person]);
      await agentOf(BELOW, "mona/child", [AGENT, ACCOUNTS.person]);
      await inAccount(AGENT, (context) => {
        context.sql.exec(
          "UPDATE AgentTree SET chain = ? WHERE accountId = ?",
          JSON.stringify([ABOVE, ACCOUNTS.person]),
          AGENT,
        );
      });
      await ModStartQueue.modStartOne(
        env,
        picked("r977.5", { id: AGENT, kind: "agent", login: "mona/scout" }),
      );
      await ModStartQueue.modStartOne(
        env,
        picked("r977.6", { id: ABOVE, kind: "agent", login: "mona/lead" }),
      );
      await ModStartQueue.modStartOne(
        env,
        picked("r977.7", { id: BELOW, kind: "agent", login: "mona/child" }),
      );
      const tail = ", and a mod doesn't start an agent its own chain picked";
      expect(await answers()).toEqual([
        {
          key: "r977.5",
          session: null,
          why: "mona/scout was picked by itself" + tail,
        },
        {
          key: "r977.6",
          session: null,
          why:
            "mona/scout was picked by mona/lead, an agent in its own chain" +
            tail,
        },
        {
          key: "r977.7",
          session: null,
          why:
            "mona/scout was picked by mona/child, an agent in its own chain" +
            tail,
        },
      ]);
      expect(await jobs()).toEqual([]);
    });
  });
});
