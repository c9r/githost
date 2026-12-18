// The container an account's agents run in once it keeps a Claude credential: a start's pick becoming the agent's own
// container; and the engine's claim, which opens that one agent's runner and no other's, and may call Claude while
// the agent stands.
import { importIssuerKeys, getAuthClaims } from "@githost/lib/claims";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as Money from "./money.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import {
  construct,
  keeps,
  makeWorld,
  principalSeal,
  runnerSeal,
  sentTo,
  serviceSeal,
  storeRunner,
  stubOf,
} from "./replay.ts";

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["org", "stranger"] as const) {
    const made = await construct(other);
    if (made.status !== 201) throw new Error(await made.text());
  }
}

const seal = (as: Named): Promise<string> => principalSeal(as, "session");

/** The engine's claim for one agent's container. */
const container = (agentId: number = ACCOUNTS.agent): Promise<string> =>
  serviceSeal("engine", "container", { for: agentId });

async function call(
  account: Named,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
    text,
  };
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

const spend = async (bearer: string, account: Named = "person") =>
  await call(account, bearer, "POST", "/claude/spend");

async function pick(): Promise<unknown> {
  const answer = await call(
    "person",
    await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
    "POST",
    "/runners/pick",
    { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
  );
  expect(answer.status).toBe(200);
  return answer.body;
}

describe("an instance whose operator hasn't turned containers on", () => {
  /** Run `f` with AGENT_CONTAINERS set to `to` at the person's object, and put it back. */
  async function with_(to: string, f: () => Promise<void>): Promise<void> {
    const set = (v: string) =>
      runInDurableObject(stubOf("person"), (instance) => {
        Reflect.set(
          Reflect.get(instance, "env") as object,
          "AGENT_CONTAINERS",
          v,
        );
      });
    await set(to);
    try {
      await f();
    } finally {
      await set("on");
    }
  }

  it("picks no container, and lets none call Claude, whatever the account keeps", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await storeRunner("person", false);
    const bearer = await container();
    await pick();
    expect(field((await spend(bearer)).body, "may")).toBe(true);
    for (const off of ["", "off", "true"])
      await with_(off, async () => {
        expect(await pick()).toMatchObject({ id: "r1", container: null });
        expect((await spend(bearer)).body).toMatchObject({
          may: false,
          why: "off",
        });
      });
    expect(field((await spend(bearer)).body, "may")).toBe(true);
  });
});

describe("a start's pick", () => {
  it("is the agent's own container once there's a credential, and a computer again without one", async () => {
    await world();
    await storeRunner("person", false);
    expect(await pick()).toMatchObject({ id: "r1", container: null });

    await keeps(ACCOUNTS.person);
    const first = await pick();
    expect(first).toMatchObject({
      picked: true,
      capacity: 1,
      container: { ownerType: "User", name: "githost container" },
    });
    expect(field(first, "id")).toMatch(/^[0-9a-f]{16}$/);
    expect(field(field(first, "container"), "runnerId")).toBe(
      field(first, "id"),
    );
    // The same one each time, and no computer of the person's.
    expect(field(await pick(), "id")).toBe(field(first, "id"));
    const listed = await call(
      "person",
      await seal("person"),
      "GET",
      "/runners",
    );
    expect(field(listed.body, "runners")).toMatchObject([{ id: "r1" }]);
    for (const [method, path, body] of [
      ["DELETE", "", null],
      ["PUT", "/capacity", { capacity: 2 }],
    ] as const)
      expect(
        (
          await call(
            "person",
            await seal("person"),
            method,
            "/runners/" + String(field(first, "id")) + path,
            body,
          )
        ).status,
      ).toBe(422);

    await keeps(ACCOUNTS.person, { kept: false });
    expect(await pick()).toMatchObject({ id: "r1", container: null });
  });

  it("sends the start to that container's queue, saying whose it is", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      {
        goal: null,
        message: null,
        role: null,
        runner: null,
        fresh: false,
        resume: false,
      },
    );
    expect(started.status).toBe(202);
    // Its job is queued from the agent's own queue (session/prepare).
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    // Its calls to Claude are counted at the engine's door: that's its spend.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      expect(
        state.storage.sql
          .exec(
            "SELECT id AS session FROM Session WHERE accountId = ? AND metered = 1",
            ACCOUNTS.agent,
          )
          .toArray(),
      ).toEqual([{ session: field(started.body, "id") }]);
    });
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      {
        body: {
          agentId: ACCOUNTS.agent,
          ownerId: ACCOUNTS.person,
          container: {
            runnerId,
            ownerType: "User",
            name: "githost container",
          },
        },
      },
    ]);
  });

  it("passes a size on to the container's queue, and refuses one for a computer", async () => {
    await world();
    const body = {
      goal: null,
      message: null,
      role: null,
      runner: null,
      fresh: false,
      resume: false,
      size: "standard-4",
    };
    await storeRunner("person", false);
    const onComputer = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(onComputer.status).toBe(422);
    expect(field(onComputer.body, "type")).toBe("no-size");

    const bad = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      size: "basic",
    });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain("standard-4");

    await keeps(ACCOUNTS.person);
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    // Its job is queued from the agent's own queue (session/prepare).
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      { body: { container: { runnerId, size: "standard-4" } } },
    ]);
  });

  it("passes an image on to the container's queue, and refuses one for a computer", async () => {
    await world();
    const body = {
      goal: null,
      message: null,
      role: null,
      runner: null,
      fresh: false,
      resume: false,
      image: "web",
    };
    await storeRunner("person", false);
    const onComputer = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(onComputer.status).toBe(422);
    expect(field(onComputer.body, "type")).toBe("no-image");

    const bad = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      image: "safari",
    });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain("web");

    await keeps(ACCOUNTS.person);
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    // Its job is queued from the agent's own queue (session/prepare).
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      { body: { container: { runnerId, image: "web" } } },
    ]);
  });

  it("runs an agent under Remote Control only at the word of the person whose login it is, until a person turns it off", async () => {
    await world();
    await storeRunner("person", false);
    // The administrator may start agents on the person's laptop, as the person would allow.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      RunnerSql.changeAllowed(
        state.storage.sql,
        { accountId: ACCOUNTS.person, id: "r1" },
        {
          allowedId: ACCOUNTS.admin,
          change: "added",
          changedBy: ACCOUNTS.person,
          through: "session",
          at: Date.now(),
        },
      );
    });
    const body = {
      goal: null,
      message: null,
      role: null,
      runner: null,
      fresh: false,
      resume: false,
      remoteControl: true,
    };
    // The agent answers to its owner, so the login is theirs. The administrator
    // may start it, on its runner's list, but the login isn't theirs to put on it.
    const byOwner = await call(
      "agent",
      await seal("admin"),
      "POST",
      "/session",
      body,
    );
    expect(byOwner.status).toBe(403);
    expect(field(byOwner.body, "type")).toBe(
      "remote-control-login-person-only",
    );
    const bad = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      remoteControl: "yes",
    });
    expect(bad.status).toBe(422);

    const jobs = async (): Promise<unknown[]> => {
      await runDurableObjectAlarm(stubOf("agent"));
      return (await sentTo(env.RunnerQueueDomain, "rr1")).map((s): unknown => {
        const spec: unknown = Reflect.get(
          Object(Reflect.get(Object(s), "body")),
          "spec",
        );
        return spec;
      });
    };
    const ends = async (): Promise<unknown> =>
      (
        await call(
          "agent",
          await runnerSeal("r1", "person"),
          "GET",
          "/session/ends",
        )
      ).body;
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    expect(await jobs()).toMatchObject([
      { kind: "start", agent: { login: "mona/scout", remote_control: true } },
    ]);
    // Who turned it on, for the Claude login store's check on every call.
    expect(await ends()).toMatchObject({
      remoteControl: true,
      remoteControlBy: ACCOUNTS.person,
    });
    // A renew that says nothing keeps it, whoever asks.
    const kept = await call("agent", await seal("admin"), "POST", "/session", {
      ...body,
      fresh: true,
      remoteControl: undefined,
    });
    expect(kept.status).toBe(202);
    expect((await jobs())[1]).toMatchObject({
      kind: "fresh",
      agent: { remote_control: true },
    });
    // Off spends nothing: another person who may start it turns it off.
    const off = await call("agent", await seal("admin"), "POST", "/session", {
      ...body,
      fresh: true,
      remoteControl: false,
    });
    expect(off.status).toBe(202);
    const ended = (await jobs())[2];
    expect(ended).toMatchObject({ kind: "fresh" });
    expect(
      Reflect.get(
        Object(Reflect.get(Object(ended), "agent")),
        "remote_control",
      ),
    ).toBe(undefined);
    expect(await ends()).toMatchObject({
      remoteControl: false,
      remoteControlBy: null,
    });
  });

  it("says what to do when there's neither", async () => {
    await world();
    const refused = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      {
        goal: null,
        message: null,
        role: null,
        runner: null,
        fresh: false,
        resume: false,
      },
    );
    expect(refused.status).toBe(422);
    expect(field(refused.body, "type")).toBe("no-runner");
    expect(refused.text).toContain("ANTHROPIC_API_KEY");
    expect(refused.text).toContain("githostd register");
  });
});

describe("whether an agent could run in githost's container", () => {
  it("is what a start would decide, for the account's own people and agents", async () => {
    await world();
    const read = async (query: string, as: Named = "person") =>
      await call("person", await seal(as), "GET", "/claude" + query);
    const mine = "?agent=" + String(ACCOUNTS.agent);
    for (const [kept, state] of [
      [{ kept: false }, { state: "none" }],
      [{ kept: true }, { state: "kept" }],
      [
        { kept: false, notChosen: "ANTHROPIC_API_KEY" },
        { state: "not-chosen", secret: "ANTHROPIC_API_KEY" },
      ],
    ] as const) {
      await keeps(ACCOUNTS.person, kept);
      expect((await read(mine)).body).toEqual({
        containers: true,
        credential: state,
      });
    }
    expect((await read("?agent=" + String(ACCOUNTS.org))).status).toBe(404);
    expect((await read(mine, "stranger")).status).toBe(403);
  });
});

describe("the engine's claim for a container", () => {
  it("stops calling Claude once its container is removed", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    expect((await spend(await container())).body).toMatchObject({ may: true });
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE Runner SET revokedAt = 1");
    });
    expect((await spend(await container())).body).toMatchObject({
      may: false,
      why: "agent",
    });
  });

  it("opens its own agent's runner, and no other", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    // Before its first start there is no runner to speak for.
    const early = await call(
      "person",
      await container(),
      "POST",
      "/runner/container",
    );
    expect(early.status).toBe(401);

    const id = field(await pick(), "id");
    const answer = await call(
      "person",
      await container(),
      "POST",
      "/runner/container",
    );
    expect(answer.body).toMatchObject({ runner: id, ownerId: ACCOUNTS.person });
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: {
          Authorization: "Bearer " + String(field(answer.body, "seal")),
        },
      }),
      {
        keys: await importIssuerKeys(
          env.PRINCIPAL_PUBLIC_KEYS,
          env.SERVICE_PUBLIC_KEYS,
        ),
        self: "repo",
      },
    );
    expect(opened?.claims).toEqual({
      kind: "runner",
      runner: id,
      owner: ACCOUNTS.person,
      queues: [id],
    });

    for (const [account, bearer] of [
      ["person", await container(ACCOUNTS.agent + 1)],
      ["org", await container()],
      ["stranger", await container()],
    ] as const) {
      const other = await call(account, bearer, "POST", "/runner/container");
      expect(other.status).toBe(401);
      expect((await spend(bearer, account)).body).toMatchObject({ may: false });
    }
    // Only the engine states it, and only for this.
    for (const bearer of [
      await serviceSeal("repo", "container", { for: ACCOUNTS.agent }),
      await serviceSeal("engine", "members", { for: ACCOUNTS.agent }),
      await seal("person"),
      await seal("agent"),
    ])
      for (const path of ["/runner/container", "/claude/spend"])
        expect((await call("person", bearer, "POST", path)).status).toBe(403);
  });

  it("may spend while the agent stands, asked each time", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    const may = await spend(await container());
    expect(may.body).toMatchObject({
      may: true,
      ownerId: ACCOUNTS.person,
      agentId: ACCOUNTS.agent,
    });
    // Whether its owner keeps a credential is the keys object's to say, which api asks next: this is what the agent
    // hears when there's none.
    expect(String(field(may.body, "noKey"))).toMatch(/mona.*ANTHROPIC_API_KEY/);

    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE OwnedAgent SET revokedAt = 1 WHERE accountId = ?",
        ACCOUNTS.agent,
      );
      expect(
        AgentsSql.selectOwned(state.storage.sql, ACCOUNTS.agent)?.revokedAt,
      ).toBe(1);
    });
    expect((await spend(await container())).body).toMatchObject({
      may: false,
      why: "agent",
    });
    // Its runner still answers for it, so the engine hears it's revoked and ends the container.
    expect(
      (await call("person", await container(), "POST", "/runner/container"))
        .status,
    ).toBe(200);
  });

  it("stops when the agent's budget is spent, its own or the one above it spends from", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    await Money.inAccount(ACCOUNTS.agent, (context) => {
      Money.given(context, 1_000_000);
      Money.spent(context, 500_000);
    });
    expect((await spend(await container())).body).toMatchObject({ may: true });
    await Money.inAccount(ACCOUNTS.agent, (context) => {
      Money.spent(context, 500_000);
    });
    const own = await spend(await container());
    expect(own.body).toMatchObject({ may: false, why: "budget" });
    expect(String(field(own.body, "message"))).toMatch(/budget is spent/);
    // None of its own, and the one above it that it spends from is spent.
    const HOLDER = 1_099_511_730_001;
    await Money.holder(HOLDER, 5_000_000);
    await Money.inAccount(HOLDER, (context) => {
      Money.spent(context, 5_000_000);
    });
    await Money.inAccount(ACCOUNTS.agent, (context) => {
      Money.spendsFrom(context, HOLDER);
    });
    const above = await spend(await container());
    expect(above.body).toMatchObject({ may: false, why: "budget" });
    expect(String(field(above.body, "message"))).toMatch(/budget is spent/);
    // Stopped, it's being let finish and keep its work, as the engine starts its container for that.
    const stop = await call("agent", await seal("person"), "PUT", "/stop");
    expect(stop.status).toBe(200);
    expect((await spend(await container())).body).toMatchObject({ may: true });
  });

  it("stops with the agent's own stop, at its next call, though its container may start to save its work", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    const ask = { call: "c1", model: "claude-opus-5-5", maxTokens: 1000 };
    const calls = async (): Promise<unknown> =>
      (await call("person", await container(), "POST", "/claude/spend", ask))
        .body;
    const starts = async (): Promise<unknown> =>
      (await spend(await container())).body;
    const stop = async (method: "PUT" | "DELETE"): Promise<void> => {
      const done = await call("agent", await seal("person"), method, "/stop");
      expect(done.status, done.text).toBeLessThan(300);
    };
    expect(await calls()).toMatchObject({ may: true });
    await stop("PUT");
    expect(await calls()).toMatchObject({
      may: false,
      why: "ended",
      message: expect.stringMatching(/^This agent was stopped/) as string,
    });
    expect(await starts()).toMatchObject({ may: true });
    await stop("DELETE");
    expect(await calls()).toMatchObject({ may: true });
    // A retired agent's session is being closed, its work saved by githostd: nothing more is asked.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec("UPDATE Account SET retiredAt = 1");
    });
    expect(await calls()).toMatchObject({
      may: false,
      why: "ended",
      message: expect.stringMatching(/^This agent has retired/) as string,
    });
    expect(await starts()).toMatchObject({ may: true });
  });

  it("stops with a retired owner", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE Account SET retiredAt = 1");
      expect(AccountSql.select(state.storage.sql)?.retiredAt).toBe(1);
    });
    expect((await spend(await container())).body).toMatchObject({
      why: "owner",
    });
    expect(
      (await call("person", await container(), "POST", "/runner/container"))
        .status,
    ).toBe(401);
  });
});
