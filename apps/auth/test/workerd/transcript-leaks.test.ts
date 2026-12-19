// githost credentials in a transcript append (src/transcript/transcript-leaks.ts): redacted before
// they're stored; those of anyone outside the agent's chain ended at once; the agent's own and its
// person's left working, unless one was split across appends, whose first half is stored already.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { credentialHash } from "@githost/lib/claims-cache";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { whereFor } from "../../src/transcript/transcript-leaks.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  makeWorld,
  rawToken,
  runnerSeal,
  storeRunner,
  stubOf,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      const ref = { accountId: AGENT, id: "s1" };
      const at = Date.now();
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
      SessionSql.move(context.sql, ref, "running", at, {});
    },
  );
  const listed = await env.transcripts.list({
    prefix: "transcripts/" + String(AGENT) + "/",
  });
  if (listed.objects.length > 0)
    await env.transcripts.delete(listed.objects.map((o) => o.key));
}

async function append(start: number, text: string): Promise<void> {
  const r = await stubOf("agent").fetch(
    "https://auth/transcripts/s1?start=" + String(start),
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await runnerSeal("r1", "person")),
      },
      body: text,
    },
  );
  expect(r.status, await r.clone().text()).toBe(200);
  await r.body?.cancel();
}

/** Every byte stored for s1, in order. */
async function stored(): Promise<string> {
  const listed = await env.transcripts.list({
    prefix: "transcripts/" + String(AGENT) + "/",
  });
  const parts = await Promise.all(
    listed.objects.map(async (o) => ({
      key: o.key,
      text: (await (await env.transcripts.get(o.key))?.text()) ?? "",
    })),
  );
  // Keys hold each part's start, zero-padded: in key order is in offset order.
  return parts
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((p) => p.text)
    .join("");
}

async function verifies(as: FixtureAccount, token: string): Promise<number> {
  const r = await stubOf(as).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  await r.body?.cancel();
  return r.status;
}

const secretOf = (token: string): string => token.slice(4, 47);

describe("a transcript append holding githost credentials", () => {
  it("stores them redacted, ends a stranger's, and leaves the agent's person's working", async () => {
    await world();
    const stranger = await rawToken("admin", "personal", "admin");
    const person = await rawToken("person", "personal", "person");
    const line = `{"out":"ADMIN=${stranger} OWNER=${person}"}\n`;
    await append(0, line);
    const text = await stored();
    expect(text.length).toBe(line.length);
    expect(text).not.toContain(secretOf(stranger));
    expect(text).not.toContain(secretOf(person));
    expect(text).toContain("*".repeat(43));
    expect(await verifies("admin", stranger)).toBe(401);
    expect(await verifies("person", person)).toBe(200);
  });

  it("hides a computer's key and tells the agent's person, whose key it is, leaving it working", async () => {
    await world();
    // Another of the person's computers: `world` made r1, whose key its runner holds.
    const key = Credential.mint("n", ACCOUNTS.person);
    const hash = await credentialHash(key);
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      RunnerSql.insert(state.storage.sql, {
        accountId: ACCOUNTS.person,
        id: "r2",
        name: "desk",
        kind: "local",
        capacity: 4,
        hash,
        agentId: null,
        createdBy: ACCOUNTS.person,
      });
    });
    await append(0, `{"out":"KEY=${key}"}\n`);
    expect(await stored()).not.toContain(secretOf(key));
    const computer = await runInDurableObject(
      stubOf("person"),
      (_instance, state) => RunnerSql.selectByHash(state.storage.sql, hash),
    );
    expect(computer?.revokedAt).toBeNull();
    expect(computer?.keyFound).toMatchObject({
      where: expect.stringMatching(/^in a conversation of .+'s?$/),
      note: "It was hidden before it was kept.",
    });
  });

  it("ends the agent's own token when it's split across two appends", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    const first = `{"out":"T=${own.slice(0, 30)}`;
    const second = `${own.slice(30)}"}\n`;
    await append(0, first);
    await append(first.length, second);
    expect(await verifies("agent", own)).toBe(401);
    // What could still be redacted was: none of the second half's secret is stored.
    expect(await stored()).not.toContain(own.slice(30, 47));
  });

  it("leaves the agent's own token working when it's whole in one append", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    await append(0, `{"out":"T=${own}"}\n`);
    expect(await stored()).not.toContain(secretOf(own));
    expect(await verifies("agent", own)).toBe(200);
  });

  it("ends a stranger's credential from the queue, past an append's own calls", async () => {
    await world();
    const stranger = await rawToken("admin", "personal", "admin");
    const hash = await credentialHash(stranger);
    // What an append queues once it has made MAX_REVOKE_NOW calls, or when the account didn't answer.
    await inAgent(async (c) => {
      QueueSql.enqueue(
        c.sql,
        {
          type: "transcript/leaked",
          accountId: ACCOUNTS.admin,
          hashes: [hash],
          where: "in an agent's session transcript on githost",
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
      // A request arms the alarm on its way out; this write isn't one.
      await c.storage.setAlarm(Date.now());
    });
    expect(await verifies("admin", stranger)).toBe(200);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await verifies("admin", stranger)).toBe(401);
  });

  it("settles a queued credential naming an account this instance never made, without retrying", async () => {
    await world();
    await inAgent(async (c) => {
      QueueSql.enqueue(
        c.sql,
        {
          type: "transcript/leaked",
          // The right shape, from somewhere else: no Account here is this one.
          accountId: 987_654_321,
          hashes: ["0".repeat(64)],
          where: "in an agent's session transcript on githost",
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
      await c.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stubOf("agent"));
    const left = await inAgent(
      (c) =>
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'transcript/leaked'",
          )
          .one().n,
    );
    expect(left).toBe(0);
  });

  it("names the session only to the agent's own people", () => {
    const chain = new Set<number>([AGENT, ACCOUNTS.person]);
    expect(whereFor(chain, ACCOUNTS.person, "s-1")).toContain("s-1");
    const told = whereFor(chain, ACCOUNTS.admin, "s-1");
    expect(told).not.toContain("s-1");
    expect(told).not.toContain("your agent");
  });
});

/** Run `f` in the agent's object, with its Context. */
async function inAgent<T>(
  f: (context: NonNullable<ReturnType<AccountDomain["initContext"]>>) => T,
): Promise<T> {
  return await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return f(context);
    },
  );
}
