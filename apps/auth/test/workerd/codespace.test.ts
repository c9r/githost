import * as QueueSql from "@githost/lib/queue-sql";
// An agent's machine as GitHub's codespace (program#394): a container start leaves it a machine of its size,
// its owner's list keeps it (session/listed), and who reads one is who may open it: its person, never a
// stranger or the agent; one on someone else's Claude login is left out of its person's list.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import { construct, makeWorld, principalSeal, stubOf } from "./replay.ts";

/** A stand-in, never a real key. */
const KEY = "sk-ant-stand-in-a-for-tests";
const AGENT = ACCOUNTS.agent;

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
}

const seal = (as: Named): Promise<string> => principalSeal(as, "session");

async function call(
  account: Named,
  as: Named,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + (await seal(as)) },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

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

/** Start the agent in githost's own container, at `size`. */
async function startInContainer(size: string): Promise<void> {
  expect(
    (await call("person", "person", "PUT", "/claude-key", { key: KEY })).status,
  ).toBe(200);
  const started = await call("agent", "person", "POST", "/session", {
    goal: null,
    message: null,
    role: null,
    runner: null,
    fresh: false,
    resume: false,
    size,
  });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  await runDurableObjectAlarm(stubOf("agent"));
}

/** The agent tells its owner's list again, as its queue would. */
const relist = (): Promise<void> =>
  inAccount(AGENT, async (c) => {
    SessionSql.markListed(c.sql, AGENT);
    await SessionOps.tellListed(c, 0);
  });

/** Its runner tells its machine's state, as of `at`. */
const told = (
  state: "Starting" | "Available" | "Failed",
  at: number,
  idleMinutes: number | null,
): Promise<void> =>
  inAccount(AGENT, (context) => {
    context.storage.transactionSync(() => {
      SessionOps.noteMachine(context, state, at, idleMinutes);
    });
  });

/** The rows `run` reads and writes through the SQL it's given. */
function rowsOf(
  sql: SqlStorage,
  run: (sql: SqlStorage) => void,
): { readonly read: number; readonly written: number } {
  const cursors: { rowsRead: number; rowsWritten: number }[] = [];
  run(
    new Proxy(sql, {
      get(target, key, receiver) {
        if (key !== "exec")
          return Reflect.get(target, key, receiver) as unknown;
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        };
      },
    }),
  );
  return {
    read: cursors.reduce((n, c) => n + c.rowsRead, 0),
    written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
  };
}

/** Rows of a page of 10 of the person's codespaces: `team` agents, the first `machines` with one. */
async function pageRows(team: number, machines: number) {
  await world();
  return await inAccount(ACCOUNTS.person, ({ sql }) => {
    for (let i = 0; i < team; i++)
      sql.exec(
        "INSERT INTO OwnedAgent (accountId, name, nameLc, displayName, creatorId, createdAt, made, " +
          "machineSize, machineState) VALUES (?, ?, ?, '', ?, ?, 1, ?, ?)",
        9_000_000 + i,
        "a" + String(i),
        "a" + String(i),
        ACCOUNTS.person,
        i,
        i < machines ? "standard-1" : null,
        i < machines ? "Available" : null,
      );
    const q = { reader: ACCOUNTS.person, repo: null, after: 0, limit: 10 };
    return {
      page: rowsOf(sql, (s) => {
        expect(AgentsSql.pageMachines(s, q).length).toBe(11);
      }),
      count: rowsOf(sql, (s) => {
        expect(AgentsSql.countMachines(s, q)).toBe(machines);
      }),
    };
  });
}

describe("an agent's codespace (program#394)", () => {
  it("is its machine once it starts in a container, read only by whoever may open it", async () => {
    await world();
    await startInContainer("standard-3");
    expect(
      await inAccount(AGENT, (c) => SessionSql.selectMachine(c.sql, AGENT)),
    ).toMatchObject({
      size: "standard-3",
      state: "Starting",
      idleMinutes: null,
    });
    const own = await call("agent", "person", "GET", "/codespace");
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body).toMatchObject({
      agentId: AGENT,
      ownerId: ACCOUNTS.person,
      session: { state: "starting" },
      machine: {
        size: "standard-3",
        loginOf: null,
        repo: null,
        state: "Starting",
      },
    });
    expect((await call("agent", "stranger", "GET", "/codespace")).status).toBe(
      404,
    );
    expect((await call("agent", "agent", "GET", "/codespace")).status).toBe(
      404,
    );
    // Its agent is starting in it: a stop never ends an agent's work.
    const stop = await call("agent", "person", "POST", "/codespace/stop");
    expect(stop.status).toBe(409);
    expect(field(stop.body, "type")).toBe("agent-working");
  });

  it("is in its person's list, never another's, and not while it runs on someone else's Claude login", async () => {
    await world();
    await startInContainer("standard-2");
    await relist();
    const list = await call("person", "person", "GET", "/codespaces?limit=10");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body).toMatchObject({
      codespaces: [
        {
          agentId: AGENT,
          machine: { size: "standard-2", loginOf: null },
          session: { state: "starting" },
        },
      ],
      next: null,
      total: 1,
    });
    expect(
      (await call("person", "stranger", "GET", "/codespaces")).status,
    ).toBe(404);
    expect(
      (await call("person", "person", "GET", "/codespaces?limit=101")).status,
    ).toBe(422);
    // On the stranger's Claude login: only they may open it, so its person's list leaves it out.
    await inAccount(AGENT, (c) => {
      SessionSql.setRemoteControl(c.sql, AGENT, {
        by: ACCOUNTS.stranger,
        at: Date.now(),
      });
    });
    await relist();
    expect(
      (await call("person", "person", "GET", "/codespaces")).body,
    ).toMatchObject({ codespaces: [], total: 0 });
    // And the reading of it says so too.
    const one = await call("agent", "person", "GET", "/codespace");
    expect(one.status).toBe(403);
    expect(field(one.body, "type")).toBe("machine-login-person-only");
  });

  it("is what its runner last told, in its list too, and an older word changes nothing", async () => {
    await world();
    await startInContainer("standard-2");
    const at = Date.now() + 1_000;
    await told("Available", at, 10);
    const generation = (): Promise<number | undefined> =>
      inAccount(
        AGENT,
        (c) => SessionSql.selectState(c.sql, AGENT)?.listedGeneration,
      );
    const listed = await generation();
    // The same again, and an older one arriving late: nothing is written, so no list is told.
    await told("Available", at + 1, 10);
    await told("Starting", at - 500, null);
    expect(await generation()).toBe(listed);
    const machine = { state: "Available", since: at, idleMinutes: 10 };
    expect(
      (await call("agent", "person", "GET", "/codespace")).body,
    ).toMatchObject({ machine });
    await relist();
    expect(
      (await call("person", "person", "GET", "/codespaces")).body,
    ).toMatchObject({ codespaces: [{ agentId: AGENT, machine }], total: 1 });
    await told("Failed", at + 2, 10);
    expect(
      (await call("agent", "person", "GET", "/codespace")).body,
    ).toMatchObject({ machine: { state: "Failed", since: at + 2 } });
  });

  it("reads a page as long as the page, however large the team, and writes nothing", async () => {
    const small = await pageRows(50, 20);
    const large = await pageRows(1_000, 200);
    console.info("codespaces list rows", { small, large });
    expect(large.page).toEqual(small.page);
    // MECHANISMS.md §8: a list is at most 30 read and none written.
    expect(large.page.read).toBeLessThanOrEqual(30);
    expect([large.page.written, large.count.written]).toEqual([0, 0]);
    // The count reads the machines, never the rest of the team.
    expect(large.count.read).toBeLessThanOrEqual(2 * 200 + 1);
  });

  it("costs little to note a transition and tell the owner's list, and writes nothing for the same state again", async () => {
    await world();
    await startInContainer("standard-2");
    const at = Date.now() + 1_000;
    // Whole: the state, the mark that its owner's list is out of date, and the queued telling.
    const rows = await inAccount(AGENT, (context) => {
      const note = (since: number) =>
        rowsOf(context.sql, (sql) => {
          SessionOps.noteMachine({ ...context, sql }, "Available", since, 10);
        });
      const enqueue = rowsOf(context.sql, (sql) => {
        QueueSql.enqueue(sql, { type: "session/listed" }, { priority: 1 });
      });
      return { moved: note(at), same: note(at + 1), enqueue };
    });
    console.info("codespace transition rows at the Account", rows);
    expect(rows.same.written).toBe(0);
    expect(rows.moved.written).toBeLessThanOrEqual(4);
    // One over MECHANISMS.md §8's 5: the queue's own insert reads 3, and the state's read and update 3.
    expect(rows.moved.read).toBeLessThanOrEqual(6);
  });

  it("has none before a container start", async () => {
    await world();
    expect((await call("agent", "person", "GET", "/codespace")).status).toBe(
      404,
    );
    expect(
      (await call("person", "person", "GET", "/codespaces")).body,
    ).toMatchObject({ codespaces: [], total: 0 });
  });
});
