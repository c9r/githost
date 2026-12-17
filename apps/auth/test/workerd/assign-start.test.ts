// Assigning an issue to an agent starts it (program#393 journey 4): auth's half. The consumer asks
// the agent's Account (POST /session/assign), which starts it as the assigner with the issue as its
// goal, leaves a running one as it is, or tells the assigner why not, once per key.
import type * as Inbound from "@githost/lib/inbound";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as ModStartQueue from "../../src/session/mod-start-queue.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import * as Money from "./money.ts";
import { makeWorld, principalSeal, sentTo, storeRunner } from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const REPO = 978;

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  for (const name of [
    "rr1",
    "i" + String(ACCOUNTS.person),
    "i" + String(ACCOUNTS.stranger),
  ])
    await runInDurableObject(
      name === "rr1"
        ? env.RunnerQueueDomain.getByName(name)
        : env.InboxDomain.getByName(name),
      async (_instance, state) => {
        await state.storage.deleteAll();
      },
    );
}

/** The agent's budget: $20, all of it spent when `spent`. */
async function budget(spent: boolean): Promise<void> {
  await Money.inAccount(AGENT, (context) => {
    Money.given(context, 20_000_000);
    if (spent) Money.spent(context, 20_000_000);
  });
}

const message = (
  over: Partial<Inbound.AssignStartMessage> = {},
): Inbound.AssignStartMessage => ({
  kind: "assign-start",
  key: "a" + String(REPO) + ".12",
  agentId: AGENT,
  repo: { repoId: REPO, tenantId: ACCOUNTS.person, name: "mona/site" },
  issue: 7,
  pull: false,
  by: { id: ACCOUNTS.person, kind: "user", login: "mona" },
  at: Date.now(),
  ...over,
});

/** The jobs r1's queue was sent, once the agent's own queue has queued what it had. */
async function jobs(): Promise<unknown[]> {
  await runDurableObjectAlarm(env.AccountDomain.getByName("a" + String(AGENT)));
  return (await sentTo(env.RunnerQueueDomain, "rr1"))
    .filter((s) => s.method === "POST" && s.path === "/jobs")
    .map((s) => s.body);
}

/** What `id` has been told: each delivery's body, whose subject has the title and link. */
async function told(id: number): Promise<unknown[]> {
  return (await sentTo(env.InboxDomain, "i" + String(id)))
    .filter((s) => s.path === "/deliver")
    .map((s) => s.body);
}

/** The reactions the issue's repository was asked to make. */
async function reacted(): Promise<unknown[]> {
  return (await sentTo(env.RepoDomain, "r" + String(REPO)))
    .filter((s) => s.method === "POST" && s.path.endsWith("/reactions"))
    .map((s) => ({ path: s.path, body: s.body }));
}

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

describe("an assignment's start", () => {
  it("starts the agent as the assigner, with the issue as its goal and the assignment as its cause; once per key", async () => {
    await world();
    await budget(false);
    await ModStartQueue.assignStartOne(env, message());
    const [job] = await jobs();
    expect(job).toMatchObject({
      spec: {
        kind: "start",
        by: "mona",
        goal: { repo: "mona/site", number: 7 },
        message:
          "mona assigned you mona/site#7, and githost started you with it as your goal. When you first push work for it, open a draft pull request that says `Fixes mona/site#7`, so it links back to the issue.",
      },
      agentId: AGENT,
    });
    expect(await newest()).toMatchObject({
      startedBy: ACCOUNTS.person,
      cause: {
        kind: "assignment",
        repo: { repoId: REPO, name: "mona/site" },
        issue: 7,
        by: { accountId: ACCOUNTS.person, login: "mona" },
      },
    });
    // 👀 on the issue, as the agent: it picked the work up.
    expect(await reacted()).toEqual([
      { path: "/issues/7/reactions", body: { content: "eyes" } },
    ]);
    // The same message again (a retry): nothing more started, and no one told anything.
    await ModStartQueue.assignStartOne(env, message());
    expect(await jobs()).toHaveLength(1);
    expect(await reacted()).toHaveLength(1);
    expect(await told(ACCOUNTS.person)).toEqual([]);
  });

  it("leaves an agent that's already running as it is: it hears the assignment, and its goal stays", async () => {
    await world();
    await budget(false);
    await ModStartQueue.assignStartOne(env, message());
    await ModStartQueue.assignStartOne(
      env,
      message({ key: "a978.13", issue: 9, pull: true }),
    );
    expect(await jobs()).toHaveLength(1);
    expect(await newest()).toMatchObject({
      goal: { repo: "mona/site", number: 7 },
    });
    expect(await told(ACCOUNTS.person)).toEqual([]);
  });

  it("tells an assigner who couldn't start it by hand why, linking the issue, and starts nothing", async () => {
    await world();
    await budget(false);
    const before = (await reacted()).length;
    await ModStartQueue.assignStartOne(
      env,
      message({ by: { id: ACCOUNTS.stranger, kind: "user", login: "octo" } }),
    );
    // A site administrator borrows no administration here either.
    await ModStartQueue.assignStartOne(
      env,
      message({
        key: "a978.13",
        pull: true,
        by: { id: ACCOUNTS.admin, kind: "user", login: "admin" },
      }),
    );
    expect(await jobs()).toEqual([]);
    expect(await reacted()).toHaveLength(before);
    expect(await told(ACCOUNTS.stranger)).toMatchObject([
      {
        subject: {
          title:
            "mona/scout wasn't started on mona/site#7: octo can't start mona/scout: only its owner, an owner of its organization, or someone in its chain can",
          url: "/mona/site/issues/7",
        },
      },
    ]);
    expect(await told(ACCOUNTS.admin)).toMatchObject([
      {
        subject: {
          title:
            "mona/scout wasn't started on mona/site#7: admin can't start mona/scout: only its owner, an owner of its organization, or someone in its chain can",
          url: "/mona/site/pull/7",
        },
      },
    ]);
  });

  it("never lifts a stop, even for the one who set it: the agent stays stopped, and they're told why", async () => {
    await world();
    await budget(false);
    const stopped = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/stop", {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    expect(stopped.status).toBe(200);
    await ModStartQueue.assignStartOne(env, message());
    expect(await jobs()).toEqual([]);
    const said = await told(ACCOUNTS.person);
    expect(said).toHaveLength(1);
    // One notice, linking the issue, in the words a stop is said in.
    expect(JSON.stringify(said)).toMatch(
      /"title":"mona\/scout wasn't started on mona\/site#7: mona\/scout was stopped by mona at [0-9T:.Z-]+; start it again first","url":"\/mona\/site\/issues\/7"/,
    );
  });

  it("tells the assigner when the agent has nothing left of its budget", async () => {
    await world();
    await budget(true);
    await ModStartQueue.assignStartOne(env, message());
    expect(await jobs()).toEqual([]);
    expect(await told(ACCOUNTS.person)).toMatchObject([
      {
        subject: {
          title:
            "mona/scout wasn't started on mona/site#7: mona/scout has nothing left of its $20.00 budget: fund it first",
          url: "/mona/site/issues/7",
        },
      },
    ]);
  });
});
